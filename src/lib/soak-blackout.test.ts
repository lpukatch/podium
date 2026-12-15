import { describe, expect, it } from 'vitest';
import { describeSoakBlackout, SoakBlackoutMonitor } from './soak-blackout';

function measure(samples: Array<number | null>) {
  const monitor = new SoakBlackoutMonitor();
  samples.forEach((darkness, i) => {
    if (darkness === null) return;
    monitor.line(`frame:${i} pts:${i * 10} pts_time:${i}`);
    monitor.line(`lavfi.blackframe.pblack=${darkness}`);
  });
  return monitor.finish();
}

describe('soak blackouts', () => {
  it('distinguishes a fade from intermittent blackouts', () => {
    expect(measure([0, 80, 100, 80, 0, 100, 100, 100, 100, 0, 100, 100, 100, 0])).toEqual({
      observedSeconds: 13,
      blackSeconds: 7,
      longestSeconds: 4,
      intervals: 2,
      transitions: 1,
    });
  });

  it('counts continuous black but never fills gaps in sampling', () => {
    const black = measure([100, 100, 100, 100, 100, 100]);
    expect(black).toMatchObject({ intervals: 1, observedSeconds: 5, blackSeconds: 5 });
    expect(describeSoakBlackout(black, 6000)).toContain('100% black');
    const gaps = measure([100, 100, null, null, 100, 100]);
    expect(gaps).toMatchObject({ intervals: 0, observedSeconds: 2, transitions: 2 });
    expect(describeSoakBlackout(gaps, 6000)).toContain('incomplete sampling');
  });
});
