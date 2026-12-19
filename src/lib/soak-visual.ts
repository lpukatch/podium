const WIDTH = 9;
const HEIGHT = 8;
const FRAME_BYTES = WIDTH * HEIGHT;
const FREEZE_FRAMES = 13;
const MIN_PERIOD = 4;
export const SOAK_VIDEO_MAX_PERIOD_SECONDS = 60;
const MAX_SAMPLE_GAP_SECONDS = 1.5;
const MAX_PENDING_SAMPLES = 256;

// Leave room for coded-frame alignment around UHD and DCI 4K.
export const SOAK_VIDEO_MAX_PIXELS = 4096 * 2304;
export const SOAK_VISUAL_FILTER = `select=isnan(prev_selected_t)+gte(t-prev_selected_t\\,1),scale=${WIDTH}:${HEIGHT}:flags=area,format=gray`;

export type SoakVisual =
  { kind: 'freeze'; seconds: number } | { kind: 'loop'; periodSeconds: number; confidence: number };

export type SoakVideoReason =
  | 'sampler_busy'
  | 'sampler_reserved'
  | 'no_known_video'
  | 'decoder_error'
  | 'insufficient_coverage'
  | 'decode_budget'
  | 'memory_pressure';

export interface SoakVideoCoverage {
  sampledSeconds: number;
  usableFrames: number;
  longestWindowSeconds: number;
  maxTestedPeriodSeconds: number;
  reason?: SoakVideoReason;
}

export function emptySoakVideoCoverage(reason: SoakVideoReason): SoakVideoCoverage {
  return {
    sampledSeconds: 0,
    usableFrames: 0,
    longestWindowSeconds: 0,
    maxTestedPeriodSeconds: 0,
    reason,
  };
}

interface Signature {
  rows: number[];
  brightness: number;
}

function signature(frame: Uint8Array): Signature {
  const rows = new Array<number>(HEIGHT).fill(0);
  let sum = 0;
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const pixel = frame[y * WIDTH + x]!;
      sum += pixel;
      if (x < WIDTH - 1 && pixel > frame[y * WIDTH + x + 1]! + 3) rows[y]! |= 1 << x;
    }
  }
  return { rows, brightness: sum / FRAME_BYTES };
}

function similar(a: Signature, b: Signature): boolean {
  if (Math.abs(a.brightness - b.brightness) > 6) return false;
  let distance = 0;
  for (const [i, row] of a.rows.entries()) {
    for (let bits = row ^ b.rows[i]!; bits; bits &= bits - 1) distance += 1;
  }
  return distance <= 4;
}

/** Keep signatures and one partial frame. Samples never cross reconnects. */
export class SoakVisualMonitor {
  private frame = new Uint8Array(FRAME_BYTES);
  private offset = 0;
  private history: { signature: Signature; time: number }[] = [];
  private still: Signature | undefined;
  private stillSince = 0;
  private previous = NaN;
  private windowSeconds = 0;
  private coverage = emptySoakVideoCoverage('insufficient_coverage');
  private frames: Signature[] = [];
  private timestamps: number[] = [];
  private overflow = false;
  finding: SoakVisual | undefined;

  // Both pipes carry one entry per selected frame, in order. Only pairs
  // count: a kill can leave metadata that never became a complete raw frame.
  timestamp(time: number): void {
    if (this.overflow) return;
    this.timestamps.push(time);
    this.drain();
  }

  write(chunk: Uint8Array): void {
    for (let start = 0; start < chunk.length && !this.overflow; ) {
      const end = Math.min(chunk.length, start + FRAME_BYTES - this.offset);
      this.frame.set(chunk.subarray(start, end), this.offset);
      this.offset += end - start;
      start = end;
      if (this.offset !== FRAME_BYTES) continue;
      this.frames.push(signature(this.frame));
      this.drain();
      this.offset = 0;
    }
  }

  private drain(): void {
    while (this.frames.length && this.timestamps.length) {
      this.sample(this.frames.shift()!, this.timestamps.shift()!);
    }
    if (Math.max(this.frames.length, this.timestamps.length) > MAX_PENDING_SAMPLES) {
      this.overflow = true;
      this.frames = [];
      this.timestamps = [];
    }
  }

  result(): SoakVideoCoverage {
    return {
      ...this.coverage,
      reason: this.overflow
        ? 'insufficient_coverage'
        : this.coverage.maxTestedPeriodSeconds >= MIN_PERIOD
          ? undefined
          : 'insufficient_coverage',
    };
  }

  private sample(current: Signature, time: number): void {
    const gap = time - this.previous;
    if (gap > 0 && gap <= MAX_SAMPLE_GAP_SECONDS) {
      this.coverage.sampledSeconds += gap;
      this.windowSeconds += gap;
      this.coverage.longestWindowSeconds = Math.max(
        this.coverage.longestWindowSeconds,
        this.windowSeconds,
      );
    } else {
      this.history = [];
      this.still = undefined;
      this.windowSeconds = 0;
    }
    this.previous = time;
    if (!Number.isFinite(time)) return;
    this.coverage.usableFrames += 1;
    if (!this.still || !similar(this.still, current)) {
      this.still = current;
      this.stillSince = time;
    }
    if (time - this.stillSince >= FREEZE_FRAMES - 1) {
      const seconds = Math.floor(time - this.stillSince);
      if (this.finding?.kind !== 'freeze' || seconds > this.finding.seconds) {
        this.finding = { kind: 'freeze', seconds };
      }
    }
    this.history.push({ signature: current, time });
    if (this.history.length > SOAK_VIDEO_MAX_PERIOD_SECONDS * 2) this.history.shift();
    const tested = Math.floor(this.history.length / 2);
    if (tested >= MIN_PERIOD) {
      this.coverage.maxTestedPeriodSeconds = Math.max(this.coverage.maxTestedPeriodSeconds, tested);
    }
    if (this.finding?.kind === 'freeze') return;
    for (let period = MIN_PERIOD; period * 2 <= this.history.length; period += 1) {
      const first = this.history.length - period * 2;
      const anchor = this.history[first]!.signature;
      let matches = 0;
      let changes = 0;
      for (let i = 0; i < period; i += 1) {
        const older = this.history[first + i]!.signature;
        if (similar(older, this.history[first + i + period]!.signature)) matches += 1;
        if (!similar(anchor, older)) changes += 1;
      }
      if (changes < 2 || matches / period < 0.9) continue;
      const confidence = Math.round((100 * matches) / period);
      if (!this.finding || confidence > this.finding.confidence) {
        const periodSeconds = Math.round(
          this.history[first + period]!.time - this.history[first]!.time,
        );
        this.finding = { kind: 'loop', periodSeconds, confidence };
      }
      break;
    }
  }
}

export function describeSoakVideoCoverage(
  coverage: SoakVideoCoverage | undefined,
  visual?: SoakVisual,
): string {
  if (!coverage) return 'Video coverage unknown';
  const { usableFrames, sampledSeconds, longestWindowSeconds, maxTestedPeriodSeconds, reason } =
    coverage;
  const detail =
    usableFrames === 0
      ? 'no usable frames'
      : `${usableFrames} frames, ${sampledSeconds.toFixed(1)}s of media, longest continuous window ${longestWindowSeconds.toFixed(1)}s`;
  if (reason) {
    const labels: Record<SoakVideoReason, string> = {
      sampler_busy: 'video sampler busy',
      sampler_reserved: 'video sampler reserved for a targeted check',
      no_known_video: 'no known video track',
      decoder_error: 'video decoder or sampler error',
      insufficient_coverage: 'insufficient continuous video',
      decode_budget: 'video exceeds the decoder size limit',
      memory_pressure: 'not enough memory for video sampling',
    };
    return `Video check incomplete: ${labels[reason]} (${detail})`;
  }
  const range =
    maxTestedPeriodSeconds === MIN_PERIOD
      ? `${MIN_PERIOD}`
      : `${MIN_PERIOD}–${maxTestedPeriodSeconds}`;
  return `${visual ? 'Video sampled' : `No repeat observed for periods around ${range}s`} (${detail})`;
}

export function describeSoakVisual(visual: SoakVisual): string {
  return visual.kind === 'freeze'
    ? `Suspected freeze (${visual.seconds}s of matching frames)`
    : `Suspected loop (about ${visual.periodSeconds}s, ${visual.confidence}% frame match)`;
}
