const MATCH_FRAMES = 8;
export const HOLDING_SAMPLE_FRAMES = 24;
export const HOLDING_SAMPLE_TTL_MS = 30 * 60_000;
export const HOLDING_REFERENCE_LIMIT = 32;
export const HOLDING_LABEL_LIMIT = 80;

export interface HoldingFrame {
  brightness: number;
  regions: number[];
}

export interface HoldingFingerprint {
  kind: 'static' | 'animated';
  frames: HoldingFrame[];
}

export interface HoldingReference {
  id: number;
  label: string;
  kind: HoldingFingerprint['kind'];
  capturedAt: number;
  enabled: boolean;
  lastMatchedAt: number | null;
}

// Record signed contrast edges horizontally and vertically, separately in
// four parts of the picture. No luminance grid or source pixels are kept.
export function holdingFrame(frame: Uint8Array, width: number, height: number): HoldingFrame {
  const regions: number[] = [];
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 2; col++) {
      let light = 0;
      let dark = 0;
      let bit = 0;
      const x0 = col * Math.floor(width / 2);
      const y0 = row * Math.floor(height / 2);
      const x1 = col ? width : Math.floor(width / 2);
      const y1 = row ? height : Math.floor(height / 2);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = y * width + x;
          for (const neighbor of [x + 1 < x1 ? i + 1 : -1, y + 1 < y1 ? i + width : -1]) {
            if (neighbor < 0) continue;
            const delta = frame[i]! - frame[neighbor]!;
            if (delta > 12) light |= 1 << bit;
            if (delta < -12) dark |= 1 << bit;
            bit++;
          }
        }
      }
      regions.push(light, dark);
    }
  }
  const brightness = Math.round(frame.reduce((sum, value) => sum + value, 0) / frame.length);
  return { brightness, regions };
}

function bits(value: number): number {
  let count = 0;
  for (let remaining = value; remaining; remaining &= remaining - 1) count++;
  return count;
}

function informative({ brightness, regions }: HoldingFrame): boolean {
  if (brightness < 24 || brightness > 231) return false;
  let detailed = 0;
  for (let i = 0; i < regions.length; i += 2) {
    if (bits(regions[i]! | regions[i + 1]!) >= 5) detailed++;
  }
  return detailed >= 3;
}

function similar(a: HoldingFrame, b: HoldingFrame): boolean {
  if (Math.abs(a.brightness - b.brightness) > 22) return false;
  for (let i = 0; i < a.regions.length; i += 2) {
    const addedOrRemoved =
      (a.regions[i]! ^ b.regions[i]!) | (a.regions[i + 1]! ^ b.regions[i + 1]!);
    const shared = (a.regions[i]! & b.regions[i]!) | (a.regions[i + 1]! & b.regions[i + 1]!);
    if (bits(addedOrRemoved) > Math.max(2, Math.floor(bits(shared) / 4))) return false;
  }
  return true;
}

export function matchingStaticHoldingScreens(
  a: HoldingFingerprint,
  b: HoldingFingerprint,
): boolean {
  return a.kind === 'static' && b.kind === 'static' && similar(a.frames[0]!, b.frames[0]!);
}

export function holdingFingerprint(frames: HoldingFrame[]): HoldingFingerprint | undefined {
  const tail = frames.slice(-MATCH_FRAMES);
  if (tail.length < MATCH_FRAMES || !tail.every(informative)) return undefined;
  if (tail.every((frame) => similar(tail[0]!, frame)))
    return { kind: 'static', frames: [tail[0]!] };
  return { kind: 'animated', frames: frames.slice(-HOLDING_SAMPLE_FRAMES) };
}

export function matchesHoldingScreen(
  reference: HoldingFingerprint,
  sample: HoldingFrame[],
): boolean {
  const tail = sample.slice(-MATCH_FRAMES);
  const candidate = holdingFingerprint(tail);
  if (!candidate || candidate.kind !== reference.kind) return false;
  if (reference.kind === 'static')
    return tail.every((frame) => similar(reference.frames[0]!, frame));
  // The two connections can start at different phases. Require eight ordered
  // frames from one contiguous part of the saved animation.
  return reference.frames.some(
    (_, offset) =>
      offset + MATCH_FRAMES <= reference.frames.length &&
      tail.every((frame, index) => similar(reference.frames[offset + index]!, frame)),
  );
}
