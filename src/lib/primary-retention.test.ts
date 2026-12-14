import { describe, expect, it } from 'vitest';
import { type PrimaryState, planPrimary } from './primary-retention';
import { DEFAULT_PRIMARY_RETENTION } from './primary-retention-config';
import { DEAD, type ProbeResult } from './probe';
import { DEFAULT_STRATEGY, explainRanking, type RankEntry, type RankStrategy } from './scoring';

const strategy: RankStrategy = {
  ...DEFAULT_STRATEGY,
  weights: { ...DEFAULT_STRATEGY.weights, resolution: 0, bitrate: 1, fps: 0, codec: 0 },
  primaryRetention: { ...DEFAULT_PRIMARY_RETENTION, enabled: true },
};

function feed(
  streamId: number,
  bitrateKbps: number,
  at: number,
  fresh = true,
  result: Partial<ProbeResult> = {},
): RankEntry {
  return {
    streamId,
    providerId: streamId,
    stepOrder: 0,
    measurement: { at, fresh },
    result: {
      ...DEAD,
      alive: true,
      height: 1080,
      width: 1920,
      videoCodec: 'h264',
      bitrateKbps,
      elapsedMs: 1,
      error: '',
      ...result,
    },
  };
}

function plan(
  entries: RankEntry[],
  previous: PrimaryState | null = null,
  policyKey = 'policy',
  cfg = strategy,
) {
  const ranking = explainRanking(entries, cfg);
  const order = ranking.candidates.map((candidate) => candidate.streamId);
  return planPrimary(order, [1, 2], ranking, cfg, entries, policyKey, previous);
}

describe('primary retention', () => {
  it('retains a near-tied primary and preserves normal ranking when disabled', () => {
    const entries = [feed(1, 6000, 10), feed(2, 6180, 10), feed(3, 5050, 10)];
    expect(plan(entries)).toMatchObject({ order: [1, 2, 3], decision: { reason: 'below-margin' } });
    expect(
      plan(entries, null, 'policy', { ...strategy, primaryRetention: DEFAULT_PRIMARY_RETENTION }),
    ).toEqual({ order: [2, 1, 3], state: null });
  });

  it('counts only distinct fresh comparisons and allows an earned switch to be retried from cache', () => {
    const first = plan([feed(1, 6000, 10), feed(2, 6240, 10)]);
    expect(first).toMatchObject({
      order: [1, 2],
      decision: { reason: 'awaiting-observations', count: 1 },
    });
    expect(plan([feed(1, 6000, 10), feed(2, 6240, 10)], first.state).state?.count).toBe(1);
    expect(plan([feed(1, 6000, 10, false), feed(2, 6240, 20)], first.state).state?.count).toBe(1);
    expect(
      plan([feed(1, 6000, 20, false), feed(2, 6240, 20, false)], first.state).state?.count,
    ).toBe(1);
    const second = plan([feed(1, 6000, 21), feed(2, 6240, 20, false)], first.state);
    expect(second).toMatchObject({
      order: [2, 1],
      decision: { reason: 'sustained-improvement', count: 2 },
    });
    expect(plan([feed(1, 6000, 21, false), feed(2, 6240, 20, false)], second.state).order).toEqual([
      2, 1,
    ]);
  });

  it('resets an interrupted streak and does not treat changing the margin as an override', () => {
    const first = plan([feed(1, 6000, 10), feed(2, 6400, 10)]);
    const dip = plan([feed(1, 6000, 20), feed(2, 6050, 20)], first.state);
    expect(dip.state?.count).toBe(0);
    const again = plan([feed(1, 6000, 30), feed(2, 6400, 30)], dip.state);
    expect(again).toMatchObject({ order: [1, 2], state: { count: 1 } });
    const changed = plan(
      [feed(1, 6000, 30, false), feed(2, 6400, 30, false)],
      again.state,
      'policy',
      {
        ...strategy,
        primaryRetention: { ...DEFAULT_PRIMARY_RETENTION, enabled: true, improvementPercent: 5 },
      },
    );
    expect(changed).toMatchObject({ order: [1, 2], state: { count: 0 } });
  });

  it('immediately honors a policy edit, explicit provider order and an ineligible incumbent', () => {
    const cached = [feed(1, 6000, 10, false), feed(2, 6090, 10, false)];
    const first = plan(cached);
    expect(first.state?.count).toBe(0);
    expect(plan(cached, first.state, 'edited')).toMatchObject({
      order: [2, 1],
      decision: { reason: 'policy-changed' },
    });
    expect(
      plan(cached, null, 'policy', {
        ...strategy,
        mode: 'provider',
        providerRank: new Map([[2, 0]]),
      }),
    ).toMatchObject({ order: [2, 1], decision: { reason: 'ranking-priority' } });
    expect(plan([feed(1, 8000, 11, true, { black: true }), cached[1]!], first.state)).toMatchObject(
      { order: [2, 1], decision: { reason: 'incumbent-ineligible' } },
    );
  });
});
