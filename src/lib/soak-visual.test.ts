import { describe, expect, it } from 'vitest';
import { SoakVisualMonitor } from './soak-visual';

function measure(levels: number[]) {
  const monitor = new SoakVisualMonitor();
  for (const level of levels) {
    const frame = Uint8Array.from({ length: 72 }, (_, index) => level + (index % 9));
    monitor.write(frame.subarray(0, 11));
    monitor.write(frame.subarray(11));
  }
  return monitor.finding;
}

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
});
