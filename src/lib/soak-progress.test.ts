import { describe, expect, it } from 'vitest';
import { SoakProgressMonitor } from './soak-progress';

function measure(samples: number[][], end: number) {
  const monitor = new SoakProgressMonitor();
  for (const [at, media] of samples) monitor.sample(media!, at!);
  return monitor.finish(end);
}

describe('soak media progress', () => {
  it('counts a sustained stall even while repeated progress reports arrive', () => {
    expect(
      measure(
        [
          [0, 0],
          [1_000, 1_000],
          [2_000, 2_000],
          [8_000, 2_000],
        ],
        12_000,
      ),
    ).toEqual({ observedMs: 11_000, stalledMs: 10_000, longestGapMs: 10_000, stalls: 1 });
  });

  it('counts separate periods of starvation', () => {
    expect(
      measure(
        [
          [0, 0],
          [1_000, 1_000],
          [6_000, 6_000],
          [7_000, 7_000],
          [13_000, 13_000],
        ],
        14_000,
      ),
    ).toEqual({ observedMs: 13_000, stalledMs: 11_000, longestGapMs: 6_000, stalls: 2 });
  });

  it('ignores startup and timestamp resets and tolerates ordinary bursts', () => {
    expect(
      measure(
        [
          [12_000, 0],
          [15_000, 8_000],
          [18_000, 11_000],
          [19_000, 0],
          [30_000, 1_000],
          [33_000, 4_000],
        ],
        34_000,
      ),
    ).toEqual({ observedMs: 7_000, stalledMs: 0, longestGapMs: 3_000, stalls: 0 });
  });

  it('does not count missing telemetry as a stall', () => {
    expect(measure([[0, 0]], 20_000)).toBeUndefined();
  });
});
