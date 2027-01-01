import {
  HOLDING_SAMPLE_FRAMES,
  type HoldingFrame,
  holdingFingerprint,
  holdingFrame,
} from './holding-screens';
import { SCREEN_HEIGHT, SCREEN_WIDTH, type ScreenCapture, screenPng } from './screen-capture';

const WIDTH = 9;
const HEIGHT = 8;
const FRAME_BYTES = WIDTH * HEIGHT;
const REGION_WIDTH = 3;
const REGION_HEIGHT = 2;
const REGIONS_PER_ROW = WIDTH / REGION_WIDTH;
const REGION_COUNT = REGIONS_PER_ROW * (HEIGHT / REGION_HEIGHT);
const REGION_AREA = REGION_WIDTH * REGION_HEIGHT;
const FREEZE_FRAMES = 13;
const MIN_PERIOD = 4;
export const SOAK_VIDEO_MAX_PERIOD_SECONDS = 60;
const MAX_SAMPLE_GAP_SECONDS = 1.5;
const MAX_PENDING_SAMPLES = 256;
const MAX_SPATIAL_DIFFERENCE = 3;

// Leave room for coded-frame alignment around UHD and DCI 4K.
export const SOAK_VIDEO_MAX_PIXELS = 4096 * 2304;
export function soakVisualFilter(captureScreen: boolean): string {
  const [width, height] = captureScreen ? [SCREEN_WIDTH, SCREEN_HEIGHT] : [WIDTH, HEIGHT];
  return `select=isnan(prev_selected_t)+gte(t-prev_selected_t\\,1),scale=${width}:${height}:flags=area,format=gray`;
}

export const SOAK_VISUAL_FILTER = soakVisualFilter(false);

function signaturePixels(pixels: Uint8Array): Uint8Array {
  const width = SCREEN_WIDTH / WIDTH;
  const height = SCREEN_HEIGHT / HEIGHT;
  const result = new Uint8Array(FRAME_BYTES);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      let sum = 0;
      for (let dy = 0; dy < height; dy++) {
        const start = (y * height + dy) * SCREEN_WIDTH + x * width;
        for (let dx = 0; dx < width; dx++) sum += pixels[start + dx]!;
      }
      result[y * WIDTH + x] = Math.round(sum / (width * height));
    }
  }
  return result;
}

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

export interface SoakFrameSignature {
  rows: number[];
  brightness: number;
  /** One byte per region average; absent in older evidence. */
  regions?: string;
}

export interface SoakVisualCandidates {
  freeze?: { seconds: number; signature: SoakFrameSignature; windowSeconds: number };
  loop?: {
    periodSeconds: number;
    confidence: number;
    cycle: SoakFrameSignature[];
    windowSeconds: number;
  };
}

export const SOAK_CONTENT_MIN_WINDOW_SECONDS = 24;

function signature(frame: Uint8Array): SoakFrameSignature {
  const rows = new Array<number>(HEIGHT).fill(0);
  const regionSums = new Array<number>(REGION_COUNT).fill(0);
  let sum = 0;
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const pixel = frame[y * WIDTH + x]!;
      sum += pixel;
      const region = Math.floor(y / REGION_HEIGHT) * REGIONS_PER_ROW + Math.floor(x / REGION_WIDTH);
      regionSums[region]! += pixel;
      if (x < WIDTH - 1 && pixel > frame[y * WIDTH + x + 1]! + 3) rows[y]! |= 1 << x;
    }
  }
  const regions = String.fromCharCode(
    ...regionSums.map((value) => Math.round(value / REGION_AREA)),
  );
  return { rows, brightness: sum / FRAME_BYTES, regions };
}

export function similarSoakFrames(a: SoakFrameSignature, b: SoakFrameSignature): boolean {
  const brightnessDelta = a.brightness - b.brightness;
  if (Math.abs(brightnessDelta) > 6) return false;
  let distance = 0;
  for (const [i, row] of a.rows.entries()) {
    for (let bits = row ^ b.rows[i]!; bits; bits &= bits - 1) distance += 1;
  }
  if (distance > 4) return false;
  if (a.regions?.length !== REGION_COUNT || b.regions?.length !== REGION_COUNT) return true;

  // The edge bits can stay identical while motion changes regional luminance.
  // Compare the spatial change separately from the existing brightness tolerance.
  let spatialDifference = 0;
  for (let i = 0; i < REGION_COUNT; i += 1) {
    spatialDifference += Math.abs(
      a.regions.charCodeAt(i) - b.regions.charCodeAt(i) - brightnessDelta,
    );
  }
  return spatialDifference <= MAX_SPATIAL_DIFFERENCE * REGION_COUNT;
}

export type SoakLoopCandidate = NonNullable<SoakVisualCandidates['loop']>;

export function matchingSoakLoops(a: SoakLoopCandidate, b: SoakLoopCandidate): boolean {
  if (Math.abs(a.periodSeconds - b.periodSeconds) > 1.5) return false;
  if (Math.abs(a.cycle.length - b.cycle.length) > 1) return false;

  // Each connection starts at an arbitrary phase. Compare the whole cycle
  // at each alignment, allowing a one-sample difference for fractional periods.
  return b.cycle.some((_, offset) => {
    const matches = a.cycle.filter((frame, i) => {
      const index = (offset + Math.round((i * b.cycle.length) / a.cycle.length)) % b.cycle.length;
      return similarSoakFrames(frame, b.cycle[index]!);
    }).length;
    return matches / a.cycle.length >= 0.9;
  });
}

/** Pair frames with their media timestamps. Samples never cross reconnects. */
export class SoakVisualMonitor {
  private frame: Uint8Array;
  private offset = 0;
  private history: { signature: SoakFrameSignature; time: number }[] = [];
  private still: SoakFrameSignature | undefined;
  private stillSince = 0;
  private holdingFrames: HoldingFrame[] = [];
  private previous = NaN;
  private windowSeconds = 0;
  private coverage = emptySoakVideoCoverage('insufficient_coverage');
  private frames: {
    signature: SoakFrameSignature;
    holding?: HoldingFrame;
    pixels?: Uint8Array;
  }[] = [];
  private timestamps: number[] = [];
  private overflow = false;
  private latestLoop: SoakLoopCandidate | undefined;
  private capture?: ScreenCapture;
  readonly candidates: SoakVisualCandidates = {};

  constructor(
    private readonly captureHoldingSample = false,
    private readonly captureScreen = false,
    private readonly now = Date.now,
  ) {
    this.frame = new Uint8Array(captureScreen ? SCREEN_WIDTH * SCREEN_HEIGHT : FRAME_BYTES);
  }

  get screenCapture(): ScreenCapture | undefined {
    return this.overflow ? undefined : this.capture;
  }

  get holdingSample(): HoldingFrame[] | undefined {
    return this.overflow || !this.captureHoldingSample ? undefined : this.holdingFrames;
  }

  matchKnownLoop(known: SoakLoopCandidate): SoakLoopCandidate | undefined {
    const fresh = this.latestLoop;
    if (
      fresh &&
      !this.overflow &&
      !this.candidates.freeze &&
      fresh.windowSeconds >= SOAK_CONTENT_MIN_WINDOW_SECONDS &&
      known.windowSeconds >= SOAK_CONTENT_MIN_WINDOW_SECONDS &&
      known.cycle.every((frame) => frame.regions?.length === REGION_COUNT) &&
      matchingSoakLoops(known, fresh)
    ) {
      return fresh;
    }
  }

  get finding(): SoakVisual | undefined {
    const { freeze, loop } = this.candidates;
    if (freeze) return { kind: 'freeze', seconds: freeze.seconds };
    if (loop) {
      return {
        kind: 'loop',
        periodSeconds: Math.round(loop.periodSeconds),
        confidence: loop.confidence,
      };
    }
    return undefined;
  }

  // Both pipes carry one entry per selected frame, in order. Only pairs
  // count: a kill can leave metadata that never became a complete raw frame.
  timestamp(time: number): void {
    if (this.overflow) return;
    this.timestamps.push(time);
    this.drain();
  }

  write(chunk: Uint8Array): void {
    for (let start = 0; start < chunk.length && !this.overflow; ) {
      const end = Math.min(chunk.length, start + this.frame.length - this.offset);
      this.frame.set(chunk.subarray(start, end), this.offset);
      this.offset += end - start;
      start = end;
      if (this.offset !== this.frame.length) continue;
      const small = this.captureScreen ? signaturePixels(this.frame) : this.frame;
      this.frames.push({
        signature: signature(small),
        holding:
          this.captureHoldingSample || this.captureScreen
            ? holdingFrame(small, WIDTH, HEIGHT)
            : undefined,
        pixels: this.captureScreen && !this.capture ? this.frame.slice() : undefined,
      });
      this.drain();
      this.offset = 0;
    }
  }

  private drain(): void {
    while (this.frames.length && this.timestamps.length) {
      const frame = this.frames.shift()!;
      this.sample(frame.signature, frame.holding, this.timestamps.shift()!, frame.pixels);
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

  private sample(
    current: SoakFrameSignature,
    holding: HoldingFrame | undefined,
    time: number,
    pixels?: Uint8Array,
  ): void {
    this.latestLoop = undefined;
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
      this.holdingFrames = [];
      this.still = undefined;
      this.windowSeconds = 0;
    }
    this.previous = time;
    if (!Number.isFinite(time)) return;
    if (holding) {
      this.holdingFrames.push(holding);
      if (this.holdingFrames.length > HOLDING_SAMPLE_FRAMES) this.holdingFrames.shift();
    }
    this.coverage.usableFrames += 1;
    if (!this.still || !similarSoakFrames(this.still, current)) {
      this.still = current;
      this.stillSince = time;
    }
    if (time - this.stillSince >= FREEZE_FRAMES - 1) {
      if (pixels && !this.capture) {
        const fingerprint = holdingFingerprint(this.holdingFrames);
        if (fingerprint?.kind === 'static') {
          this.capture = { capturedAt: this.now(), fingerprint, png: screenPng(pixels) };
        }
      }
      const seconds = Math.floor(time - this.stillSince);
      const previous = this.candidates.freeze;
      const adequate = this.windowSeconds >= SOAK_CONTENT_MIN_WINDOW_SECONDS;
      const previousAdequate = (previous?.windowSeconds ?? 0) >= SOAK_CONTENT_MIN_WINDOW_SECONDS;
      if (
        !previous ||
        (adequate && !previousAdequate) ||
        (adequate === previousAdequate && seconds > previous.seconds)
      ) {
        this.candidates.freeze = {
          seconds,
          signature: this.still,
          windowSeconds: this.windowSeconds,
        };
      }
    }
    this.history.push({ signature: current, time });
    if (this.history.length > SOAK_VIDEO_MAX_PERIOD_SECONDS * 2) this.history.shift();
    const tested = Math.floor(this.history.length / 2);
    if (tested >= MIN_PERIOD) {
      this.coverage.maxTestedPeriodSeconds = Math.max(this.coverage.maxTestedPeriodSeconds, tested);
    }
    if (this.stillSince <= this.history[0]!.time) return;
    for (let period = MIN_PERIOD; period * 2 <= this.history.length; period += 1) {
      const first = this.history.length - period * 2;
      const anchor = this.history[first]!.signature;
      let matches = 0;
      let changes = 0;
      for (let i = 0; i < period; i += 1) {
        const older = this.history[first + i]!.signature;
        if (similarSoakFrames(older, this.history[first + i + period]!.signature)) matches += 1;
        if (!similarSoakFrames(anchor, older)) changes += 1;
      }
      if (changes < 2 || matches / period < 0.9) continue;
      const confidence = Math.round((100 * matches) / period);
      const periodSeconds = this.history[first + period]!.time - this.history[first]!.time;
      if (periodSeconds > SOAK_VIDEO_MAX_PERIOD_SECONDS + 1) continue;
      this.latestLoop = {
        periodSeconds,
        confidence,
        cycle: this.history.slice(first, first + period).map((sample) => sample.signature),
        windowSeconds: this.windowSeconds,
      };
      const previous = this.candidates.loop;
      const adequate = this.windowSeconds >= SOAK_CONTENT_MIN_WINDOW_SECONDS;
      const previousAdequate = (previous?.windowSeconds ?? 0) >= SOAK_CONTENT_MIN_WINDOW_SECONDS;
      if (
        !previous ||
        (adequate && !previousAdequate) ||
        (adequate === previousAdequate && confidence > previous.confidence)
      ) {
        this.candidates.loop = this.latestLoop;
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
