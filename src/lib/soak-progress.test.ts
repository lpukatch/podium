import { describe, expect, it } from 'vitest';
import { measuredSoakStalls, mergeSoakProgress, SoakProgressMonitor } from './soak-progress';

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
    ).toEqual({ version: 2, observedMs: 11_000, stalledMs: 9_000, longestGapMs: 9_000, stalls: 1 });
  });

  it('counts separate periods of starvation', () => {
    expect(
      measure(
        [
          [0, 0],
          [1_000, 1_000],
          [6_000, 2_000],
          [7_000, 3_000],
          [13_000, 4_000],
        ],
        14_000,
      ),
    ).toEqual({ version: 2, observedMs: 13_000, stalledMs: 9_000, longestGapMs: 5_000, stalls: 2 });
  });

  it('counts two stalls separated by steady real-time playback without a catch-up burst', () => {
    expect(
      measure(
        [
          [0, 0],
          [1_000, 1_000],
          [2_000, 2_000],
          [7_000, 3_000],
          ...Array.from({ length: 10 }, (_, i) => [8_000 + i * 1_000, 4_000 + i * 1_000]),
          [22_000, 14_000],
        ],
        23_000,
      ),
    ).toMatchObject({ stalls: 2, stalledMs: 8_000, longestGapMs: 4_000 });
  });

  it('does not combine a recovered shortfall with a short gap at the deadline', () => {
    expect(
      measure(
        [
          [0, 0],
          [1_000, 1_000],
          [2_000, 2_000],
          [5_500, 2_500],
          [6_500, 3_500],
          [7_500, 4_500],
        ],
        9_500,
      ),
    ).toMatchObject({ stalls: 0, stalledMs: 0, longestGapMs: 3_000 });
  });

  it('counts steady under-delivery as one stall without counting the same shortfall twice', () => {
    expect(
      measure(
        [
          [0, 0],
          [8_000, 6_000],
          [16_000, 12_000],
          [24_000, 18_000],
          [32_000, 24_000],
          [40_000, 30_000],
          [48_000, 36_000],
          [56_000, 44_000],
        ],
        56_000,
      ),
    ).toMatchObject({ stalls: 1, stalledMs: 10_000, longestGapMs: 10_000 });
  });

  it('does not flag real-time media delivered in ten-second segments, including at the deadline', () => {
    expect(
      measure(
        [
          [0, 0],
          [10_000, 10_000],
          [20_500, 20_000],
          [30_000, 30_000],
        ],
        37_000,
      ),
    ).toMatchObject({ observedMs: 27_000, stalledMs: 0, stalls: 0 });
  });

  it('still flags a segmented feed that stops advancing beyond its usual cadence', () => {
    expect(
      measure(
        [
          [0, 0],
          [10_000, 10_000],
          [20_000, 20_000],
          [33_000, 20_000],
        ],
        36_000,
      ),
    ).toMatchObject({ stalledMs: 6_000, stalls: 1 });
  });

  it('credits media already delivered in an earlier burst', () => {
    expect(
      measure(
        [
          [0, 0],
          [1_000, 1_000],
          [2_000, 6_000],
          [3_000, 11_000],
          [12_000, 12_000],
        ],
        13_000,
      ),
    ).toMatchObject({ stalledMs: 0, stalls: 0 });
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
    ).toEqual({ version: 2, observedMs: 7_000, stalledMs: 0, longestGapMs: 0, stalls: 0 });
  });

  it('does not count missing telemetry as a stall', () => {
    expect(measure([[0, 0]], 20_000)).toBeUndefined();
  });

  it('does not use legacy report gaps as playback stall evidence', () => {
    const legacy = { observedMs: 10_000, stalledMs: 10_000, longestGapMs: 10_000, stalls: 1 };
    const current = { ...legacy, version: 2 as const };
    expect(measuredSoakStalls(legacy)).toBeUndefined();
    expect(measuredSoakStalls(mergeSoakProgress(legacy, current))).toBeUndefined();
    expect(measuredSoakStalls(mergeSoakProgress(current, current))).toBe(2);
  });
});
