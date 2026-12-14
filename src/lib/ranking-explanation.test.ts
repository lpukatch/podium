import { describe, expect, it } from 'vitest';
import { DEAD, type ProbeResult } from './probe';
import {
  DEFAULT_STRATEGY,
  explainRanking,
  type RankEntry,
  type RankStrategy,
  rank,
} from './scoring';
import type { StabilityRecord } from './stability';

function feed(streamId: number, result: Partial<ProbeResult> = {}): RankEntry {
  return {
    streamId,
    providerId: streamId,
    stepOrder: streamId - 1,
    result: {
      ...DEAD,
      alive: true,
      width: 1920,
      height: 1080,
      fps: 30,
      videoCodec: 'h264',
      bitrateKbps: 5000,
      elapsedMs: 10,
      error: '',
      ...result,
    },
  };
}

function watched(streamId: number, breaks = 0): StabilityRecord {
  return {
    streamId,
    legs: 3,
    breaks,
    stalls: 0,
    watchedMs: 3_600_000,
    stalledMs: 0,
    lastSeenAt: 0,
  };
}

describe('ranking decisions', () => {
  it('reports the decisive reason against both the previous stream and the first', () => {
    const entries = [
      feed(3, { width: 3840, height: 2160, bitrateKbps: 12000 }),
      feed(2, { bitrateKbps: 5500 }),
      feed(1, { bitrateKbps: 0 }),
      feed(4, { width: 0, height: 0 }),
      feed(5, { alive: false }),
    ];
    const strategy: RankStrategy = {
      ...DEFAULT_STRATEGY,
      mode: 'provider',
      providerRank: new Map([
        [2, 0],
        [1, 0],
        [3, 1],
      ]),
      weights: { ...DEFAULT_STRATEGY.weights, minResolution: '1080p', maxResolution: '1080p' },
    };
    const decision = explainRanking(entries, strategy);
    const { candidates } = decision;
    expect(candidates.map((row) => row.streamId)).toEqual([2, 1, 3, 4, 5]);
    expect(candidates.map((row) => row.streamId)).toEqual(rank(entries, strategy));
    expect(candidates.map((row) => row.againstPrevious)).toEqual([
      null,
      'measured-bitrate',
      'eligibility',
      'provider-order',
      'playback',
    ]);
    expect(candidates.map((row) => row.againstFirst)).toEqual([
      null,
      'measured-bitrate',
      'eligibility',
      'eligibility',
      'eligibility',
    ]);
    expect(candidates[1]).toMatchObject({ bitrateKbps: null });
    expect(candidates[2]).toMatchObject({ overResolution: true, usable: false });
    expect(candidates[2]!.qualityScore).toBeGreaterThan(candidates[0]!.qualityScore);
    expect(candidates[3]).toMatchObject({ belowResolution: true, width: 0, height: 0 });
    expect(candidates[4]).toMatchObject({ playbackProblem: 'dead' });
  });

  it('reports the drop-rate override before provider preference, then missing playback evidence', () => {
    const entries = [
      { ...feed(1), stability: watched(1, 4) },
      feed(2, { bitrateKbps: 8500 }),
      { ...feed(3), stability: watched(3) },
    ];
    const decision = explainRanking(entries, {
      ...DEFAULT_STRATEGY,
      mode: 'provider',
      providerRank: new Map([[1, 0]]),
      weights: { ...DEFAULT_STRATEGY.weights, maxDropsPerHour: 2, stability: 0.15 },
    });
    expect(decision.candidates).toMatchObject([
      { streamId: 3, dropsPerHour: 0 },
      { streamId: 2, againstFirst: 'observed-playback', dropsPerHour: null },
      { streamId: 1, againstFirst: 'drop-rate', dropsPerHour: 4, unstable: true },
    ]);
    expect(decision.policy).toMatchObject({ maxDropsPerHour: 2, stabilityWeight: 0.15 });
  });

  it('explains language only when it decides, and retains policy and ID tie-breaks', () => {
    const entries = [feed(2, { audioLanguage: 'es' }), feed(1, { bitrateKbps: 5100 })];
    const strategy = { ...DEFAULT_STRATEGY, preferredAudioLanguage: 'es' };
    expect(explainRanking(entries, strategy).candidates).toMatchObject([
      { streamId: 2, languageBonus: 0.05, languageEvidence: { status: 'match' } },
      { streamId: 1, againstFirst: 'preferred-language', languageBonus: 0 },
    ]);
    expect(explainRanking(entries, { ...strategy, mode: 'alias' }).candidates[1]).toMatchObject({
      streamId: 2,
      againstFirst: 'alias-order',
    });
    expect(
      explainRanking(entries, {
        ...strategy,
        mode: 'provider',
        providerRank: new Map([[1, 0]]),
      }).candidates[1],
    ).toMatchObject({ streamId: 2, againstFirst: 'provider-order' });
    expect(explainRanking(entries).candidates[1]).toMatchObject({
      streamId: 2,
      againstFirst: 'quality-score',
    });
    expect(explainRanking([feed(2), feed(1)]).candidates[1]).toMatchObject({
      streamId: 2,
      againstFirst: 'stream-id',
    });
  });
});
