const WIDTH = 9;
const HEIGHT = 8;
const FRAME_BYTES = WIDTH * HEIGHT;
const FREEZE_FRAMES = 13;
const MIN_PERIOD = 4;
const MAX_PERIOD = 60;

export const SOAK_VISUAL_FILTER = `select=isnan(prev_selected_t)+gte(t-prev_selected_t\\,1),scale=${WIDTH}:${HEIGHT}:flags=area,format=gray`;

export type SoakVisual =
  { kind: 'freeze'; seconds: number } | { kind: 'loop'; periodSeconds: number; confidence: number };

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
  private history: Signature[] = [];
  private still: Signature | undefined;
  private stillFrames = 0;
  finding: SoakVisual | undefined;

  write(chunk: Uint8Array): void {
    for (let start = 0; start < chunk.length; ) {
      const end = Math.min(chunk.length, start + FRAME_BYTES - this.offset);
      this.frame.set(chunk.subarray(start, end), this.offset);
      this.offset += end - start;
      start = end;
      if (this.offset !== FRAME_BYTES) continue;
      this.sample(signature(this.frame));
      this.offset = 0;
    }
  }

  private sample(current: Signature): void {
    if (this.still && similar(this.still, current)) this.stillFrames += 1;
    else {
      this.still = current;
      this.stillFrames = 1;
    }
    if (this.stillFrames >= FREEZE_FRAMES) {
      const seconds = this.stillFrames - 1;
      if (this.finding?.kind !== 'freeze' || seconds > this.finding.seconds) {
        this.finding = { kind: 'freeze', seconds };
      }
    }
    this.history.push(current);
    if (this.history.length > MAX_PERIOD * 2) this.history.shift();
    if (this.finding?.kind === 'freeze') return;
    for (let period = MIN_PERIOD; period * 2 <= this.history.length; period += 1) {
      const first = this.history.length - period * 2;
      const anchor = this.history[first]!;
      let matches = 0;
      let changes = 0;
      for (let i = 0; i < period; i += 1) {
        const older = this.history[first + i]!;
        if (similar(older, this.history[first + i + period]!)) matches += 1;
        if (!similar(anchor, older)) changes += 1;
      }
      if (changes < 2 || matches / period < 0.9) continue;
      const confidence = Math.round((100 * matches) / period);
      if (!this.finding || confidence > this.finding.confidence) {
        this.finding = { kind: 'loop', periodSeconds: period, confidence };
      }
      break;
    }
  }
}

export function describeSoakVisual(visual: SoakVisual): string {
  return visual.kind === 'freeze'
    ? `Suspected freeze (${visual.seconds}s of matching frames)`
    : `Suspected loop (about ${visual.periodSeconds}s, ${visual.confidence}% frame match)`;
}
