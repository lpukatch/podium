import { describe, expect, it } from 'vitest';
import { DEAD, type ProbeResult } from './probe';
import { DEFAULT_FAILOVER, diversifyBackups } from './provider-failover';
import { DEFAULT_STRATEGY, explainRanking, type RankEntry, type RankStrategy } from './scoring';

function feed(
  streamId: number,
  providerId: number,
  bitrateKbps: number,
  result: Partial<ProbeResult> = {},
): RankEntry {
  return {
    streamId,
    providerId,
    stepOrder: 0,
    result: {
      ...DEAD,
      alive: true,
      width: 1920,
      height: 1080,
      videoCodec: 'h264',
      bitrateKbps,
      elapsedMs: 1,
      error: '',
      ...result,
    },
  };
}

const strategy: RankStrategy = {
  ...DEFAULT_STRATEGY,
  weights: { ...DEFAULT_STRATEGY.weights, resolution: 0, bitrate: 1, fps: 0, codec: 0 },
  failover: { ...DEFAULT_FAILOVER, slots: 2 },
};

function plan(entries: RankEntry[], policy = strategy, assigned?: number[]) {
  const ranking = explainRanking(entries, policy);
  const allowed = assigned ? new Set(assigned) : null;
  const order = ranking.candidates
    .filter((candidate) => !allowed || allowed.has(candidate.streamId))
    .map((candidate) => candidate.streamId);
  return diversifyBackups(order, ranking, policy);
}

describe('provider-diverse failover', () => {
  it('keeps the primary and chooses the best independent backups without disturbing the tail', () => {
    const feeds = [
      feed(1, 1, 6000),
      feed(2, 1, 6000),
      feed(5, 3, 6000),
      feed(4, 2, 6000),
      feed(3, 1, 6000),
    ];
    expect(plan(feeds).order).toEqual([1, 4, 2, 3, 5]);
    expect(plan(feeds, { ...strategy, failover: { ...DEFAULT_FAILOVER, slots: 3 } })).toEqual({
      order: [1, 4, 5, 2, 3],
      moves: [
        {
          promotedId: 4,
          displacedId: 2,
          fromSlot: 4,
          toSlot: 2,
          promotedScore: 0.5,
          displacedScore: 0.5,
          tolerancePercent: 5,
        },
        {
          promotedId: 5,
          displacedId: 2,
          fromSlot: 5,
          toSlot: 3,
          promotedScore: 0.5,
          displacedScore: 0.5,
          tolerancePercent: 5,
        },
      ],
    });
  });

  it('does nothing with one provider, with failover off, or when the independent stream is not in the lineup', () => {
    const feeds = [feed(1, 1, 6200), feed(2, 1, 6000), feed(3, 1, 5900), feed(4, 2, 5700)];
    expect(plan(feeds.slice(0, 3))).toEqual({ order: [1, 2, 3], moves: [] });
    expect(plan(feeds, { ...strategy, failover: DEFAULT_FAILOVER })).toEqual({
      order: [1, 2, 3, 4],
      moves: [],
    });
    expect(plan(feeds, strategy, [1, 2, 3])).toEqual({ order: [1, 2, 3], moves: [] });
  });

  it('accepts an exact relative score limit and rejects the next lower score', () => {
    const primary = feed(1, 1, 8000);
    const backup = feed(2, 1, 6000);
    expect(plan([primary, backup, feed(3, 2, 5700)]).order).toEqual([1, 3, 2]);
    expect(plan([primary, backup, feed(3, 2, 5698)]).moves).toEqual([]);
  });

  it('counts accounts with a shared upstream only once', () => {
    const feeds = [feed(1, 1, 6200), feed(2, 2, 6000), feed(3, 2, 5900), feed(4, 3, 5800)];
    const grouped = {
      ...strategy,
      failover: {
        ...DEFAULT_FAILOVER,
        slots: 3 as const,
        failureDomains: { 1: 'Main feed', 2: 'main feed' },
      },
    };
    expect(plan(feeds, grouped).order).toEqual([1, 4, 2, 3]);
  });

  it('does not promote a feed with repeated drops, a missing bitrate, or a resolution failure', () => {
    const primary = feed(1, 1, 6200);
    const backup = feed(2, 1, 6000);
    const flapping = {
      ...feed(3, 2, 5990),
      stability: {
        streamId: 3,
        legs: 3,
        watchedMs: 3_600_000,
        breaks: 3,
        stalls: 0,
        stalledMs: 0,
        lastSeenAt: 0,
      },
    };
    const unmeasured = feed(4, 3, 0);
    const lowResolution = feed(5, 4, 5999, { width: 1280, height: 720 });
    const bounded = {
      ...strategy,
      weights: { ...strategy.weights, minResolution: '1080p' as const },
    };
    expect(plan([primary, backup, flapping, unmeasured, lowResolution], bounded).moves).toEqual([]);
    expect(
      plan([primary, backup, flapping, unmeasured, lowResolution, feed(6, 5, 5900)], bounded).order,
    ).toEqual([1, 6, 2, 3, 4, 5]);
  });

  it('honors provider order, alias step order, and preferred audio language', () => {
    const primary = feed(1, 1, 6200);
    const backup = feed(2, 1, 6000);
    const alternative = feed(3, 2, 5990);
    expect(
      plan([primary, backup, alternative], {
        ...strategy,
        mode: 'provider',
        providerRank: new Map([
          [1, 0],
          [2, 1],
        ]),
      }).moves,
    ).toEqual([]);
    expect(
      plan([primary, backup, { ...alternative, stepOrder: 1 }], { ...strategy, mode: 'alias' })
        .moves,
    ).toEqual([]);
    expect(plan([primary, backup, alternative], { ...strategy, mode: 'alias' }).order).toEqual([
      1, 3, 2,
    ]);
    const preferred = { ...backup, result: { ...backup.result, audioLanguage: 'spa' } };
    expect(
      plan([feed(1, 1, 7500), preferred, alternative], {
        ...strategy,
        preferredAudioLanguage: 'es',
      }).moves,
    ).toEqual([]);
  });
});
