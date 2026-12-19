import { describe, expect, it } from 'vitest';
import { describeSoakVideoCoverage, SoakVisualMonitor } from './soak-visual';

function sample(levels: number[], timeFor = (index: number) => index) {
  const monitor = new SoakVisualMonitor();
  for (const [index, level] of levels.entries()) {
    const frame = Uint8Array.from({ length: 72 }, (_, index) => level + (index % 9));
    monitor.write(frame.subarray(0, 11));
    monitor.timestamp(timeFor(index));
    monitor.write(frame.subarray(11));
  }
  return monitor;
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

  it('leaves changing content alone', () => {
    expect(measure([20, 40, 60, 80, 100, 120, 140, 160, 180, 200])).toBeUndefined();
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
