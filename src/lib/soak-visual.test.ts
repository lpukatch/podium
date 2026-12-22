import { describe, expect, it } from 'vitest';
import { describeSoakVideoCoverage, matchingSoakLoops, SoakVisualMonitor } from './soak-visual';

function sampleFrames(frames: Uint8Array[], timeFor = (index: number) => index) {
  const monitor = new SoakVisualMonitor();
  for (const [index, frame] of frames.entries()) {
    monitor.write(frame.subarray(0, 11));
    monitor.timestamp(timeFor(index));
    monitor.write(frame.subarray(11));
  }
  return monitor;
}

function sample(levels: number[], timeFor?: (index: number) => number) {
  return sampleFrames(
    levels.map((level) => Uint8Array.from({ length: 72 }, (_, index) => level + (index % 9))),
    timeFor,
  );
}

const measure = (levels: number[]) => sample(levels).finding;

describe('soak visual evidence', () => {
  it('recognizes a sustained freeze, not a short static shot', () => {
    expect(measure(Array(12).fill(90))).toBeUndefined();
    expect(measure(Array(16).fill(90))).toEqual({ kind: 'freeze', seconds: 15 });
  });

  it('requires two cycles with changing frames to report a loop', () => {
    expect(measure([30, 90, 60, 150, 30, 90, 60])).toBeUndefined();
    expect(measure([30, 90, 60, 150, 30, 90, 60, 150])).toEqual({
      kind: 'loop',
      periodSeconds: 4,
      confidence: 100,
    });
  });

  it('detects low-motion repeats with identical brightness and horizontal edge bits', () => {
    const cycle = Array.from({ length: 15 }, (_, phase) =>
      Uint8Array.from({ length: 72 }, (_, cell) => {
        const row = Math.floor(cell / 9);
        const column = cell % 9;
        const region = (Math.floor(row / 2) % 2) * 3 + Math.floor(column / 3);
        const bit = (phase >> (region % 4)) & 1;
        return 12 + column * 25 + (row < 4 ? bit : 1 - bit) * 20;
      }),
    );
    const monitor = sampleFrames([...cycle, ...cycle]);
    expect(monitor.finding).toEqual({ kind: 'loop', periodSeconds: 15, confidence: 100 });
    expect(monitor.candidates.freeze).toBeUndefined();
  });

  it('leaves changing content alone', () => {
    expect(measure([20, 40, 60, 80, 100, 120, 140, 160, 180, 200])).toBeUndefined();
  });

  it('still finds long loops with the full observation budget', () => {
    const cycle = Array.from({ length: 41 }, (_, i) => (i * i * 73) % 239);
    expect(measure([...cycle, ...cycle.slice(0, 10)])).toBeUndefined();
    expect(measure([...cycle, ...cycle])).toMatchObject({ kind: 'loop', periodSeconds: 41 });
  });

  it('does not use a loop candidate from before a coverage gap for early exit', () => {
    const cycle = Array.from({ length: 15 }, (_, i) => 30 + i * 14);
    const monitor = sample([...cycle, ...cycle]);
    const known = monitor.candidates.loop!;
    expect(monitor.matchKnownLoop(known)).toBeDefined();
    const legacy = {
      ...known,
      cycle: known.cycle.map(({ rows, brightness }) => ({ rows, brightness })),
    };
    expect(matchingSoakLoops(legacy, known)).toBe(true);
    expect(monitor.matchKnownLoop(legacy)).toBeUndefined();
    monitor.timestamp(45);
    monitor.write(new Uint8Array(72).fill(100));
    expect(monitor.candidates.loop).toBe(known);
    expect(monitor.matchKnownLoop(known)).toBeUndefined();
  });

  it('counts only complete frames with timestamps and breaks coverage at gaps and resets', () => {
    const monitor = sample(
      Array(15).fill(80),
      (index) => [0, 20, 0][Math.floor(index / 5)]! + (index % 5),
    );
    monitor.timestamp(5);
    monitor.write(new Uint8Array(71));
    expect(monitor.finding).toBeUndefined();
    expect(monitor.result()).toEqual({
      usableFrames: 15,
      sampledSeconds: 12,
      longestWindowSeconds: 4,
      maxTestedPeriodSeconds: 0,
      reason: 'insufficient_coverage',
    });
  });

  it('reports the tested range without counting a 60s period in 45s of media', () => {
    const coverage = sample(Array.from({ length: 46 }, (_, i) => (i * 31) % 230)).result();
    expect(coverage).toMatchObject({
      usableFrames: 46,
      sampledSeconds: 45,
      longestWindowSeconds: 45,
      maxTestedPeriodSeconds: 23,
    });
    expect(describeSoakVideoCoverage(coverage)).toContain(
      'No repeat observed for periods around 4–23s',
    );
    expect(describeSoakVideoCoverage(undefined)).toBe('Video coverage unknown');
  });

  it('omits durations when there were no usable frames', () => {
    expect(describeSoakVideoCoverage(new SoakVisualMonitor().result())).toBe(
      'Video check incomplete: insufficient continuous video (no usable frames)',
    );
  });
});
