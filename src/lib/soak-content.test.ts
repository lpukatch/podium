import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config';
import { intentionalLoopKey } from './content-display';
import { contentOrderPolicy } from './content-order';
import { publishContentStats, publishProbeStats } from './content-publication';
import { contentScopes, contentStats, UNKNOWN_CONTENT } from './content-stats';
import type { Channel, DispatcharrClient, Stream } from './dispatcharr';
import { AFTER_EPG_START, ALWAYS, ASSIGNED, DEFAULT_POLICY, Eligibility } from './eligibility';
import type { ProbeResult, SoakResult } from './probe';
import { simulateRanking } from './ranking-simulator';
import { reorderChannelKey } from './reorder-history';
import { RulesSource } from './rules-source';
import { Runner } from './runner';
import { DEFAULT_STRATEGY, explainRanking, type RankEntry, type RankStrategy } from './scoring';
import { SOAK_BASELINE_HOUR_MS, SoakBaseline } from './soak-baseline';
import {
  observeSoakContent,
  type SoakContentEvidence,
  type SoakContentObservation,
  summarizeSoakContent,
} from './soak-content';
import { followUpCycle } from './soak-follow-ups';
import { LOOP_HISTORY_LIMIT, LOOP_HISTORY_TTL_MS } from './soak-loop-history';
import {
  CONFIRMATION_SOAK_REASON,
  EVENT_SOAK_REASON,
  RECOVERY_SOAK_REASON,
  targetedSoakCheck,
  targetedSoakPriority,
} from './soak-plan';
import { SoakVisualMonitor } from './soak-visual';
import { Store } from './store';

const MINUTE = 60_000;
const BASE = Date.UTC(2026, 11, 19);
const ANIMATION = [20, 65, 110, 160, 210];
let seed = 342;
const MOVING = Array.from({ length: 125 }, () => {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return seed % 233;
});

function repeat(cycle: number[], count: number) {
  return Array.from({ length: count }, () => cycle).flat();
}

function sample(levels: number[], minute: number, step = 1): SoakContentObservation {
  const monitor = new SoakVisualMonitor();
  for (const [index, level] of levels.entries()) {
    monitor.timestamp(index * step);
    monitor.write(Uint8Array.from({ length: 72 }, (_, pixel) => level + (pixel % 9)));
  }
  const endedAt = BASE + minute * MINUTE;
  return {
    id: `observation-${minute}`,
    startedAt: endedAt - levels.length * step * 1000,
    endedAt,
    coverage: monitor.result(),
    candidates: monitor.candidates,
    reconnected: false,
  };
}

function record(observations: SoakContentObservation[]) {
  return observations.reduce<SoakContentEvidence | undefined>(observeSoakContent, undefined)!;
}

it('keeps a matching USA repeat across expiry and restart without confirming it from history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-loop-history-'));
  const file = join(dir, 'test.db');
  let store = new Store(file);
  const source = reorderChannelKey('http://dispatcharr:9191', undefined);
  const streamId = 217330;
  const save = (observation: SoakContentObservation, programme: string | null = null) => {
    store.finishSoak(
      streamId,
      {
        heldMs: 40_000,
        drops: 0,
        failedDials: 0,
        unreachable: false,
        stopped: false,
        legs: [],
        diagnostics: { contentContext: programme, videoCoverage: observation.coverage },
        contentObservation: observation,
      },
      undefined,
      'usa',
      { contentSource: source },
    );
  };
  const history = (minute: number) =>
    store.soakLoopHistory(source, streamId, 'usa', null, BASE + minute * MINUTE);
  try {
    save(sample(repeat(ANIMATION, 8), 2));
    save(sample(repeat(ANIMATION, 8), 8));
    expect(history(8)).toMatchObject({ streak: 2, recurrences: 0 });
    store.close();
    store = new Store(file);

    const differentClip = [38, 83, 128, 178, 228];
    save(sample(repeat(differentClip, 8), 40));
    expect(history(40)?.recurrences).toBe(0);
    const shifted = [110, 160, 210, 20, 65];
    const repeatAfterExpiry = sample(repeat(shifted, 8), 46);
    save(repeatAfterExpiry);
    save(repeatAfterExpiry);
    save(sample(repeat(shifted, 8), 48));
    expect(history(48)).toMatchObject({
      observationId: repeatAfterExpiry.id,
      recurrences: 1,
      streak: 1,
      nextDueAt: BASE + 51 * MINUTE,
    });
    expect(
      store.soakResults([streamId], undefined, { now: BASE + 48 * MINUTE }).get(streamId)
        ?.contentHealth?.state,
    ).toBe('suspected');

    save(sample(MOVING, 54));
    save(sample(MOVING, 60));
    expect(history(60)).toMatchObject({ cleanChecks: 2, streak: 0, nextDueAt: null });
    expect(
      store.soakLoopHistory(source, streamId, 'replacement', null, BASE + 60 * MINUTE),
    ).toBeUndefined();
    expect(
      store.soakLoopHistory(source, streamId, 'usa', 'kickoff', BASE + 60 * MINUTE),
    ).toBeUndefined();
    expect(
      store.soakLoopHistory(
        source,
        streamId,
        'usa',
        null,
        BASE + 60 * MINUTE + LOOP_HISTORY_TTL_MS,
      ),
    ).toBeUndefined();
    save(sample(MOVING, 66), 'kickoff');
    expect(history(66)).toBeUndefined();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('evicts the oldest loop history across sources at the size limit', () => {
  const store = new Store(':memory:');
  const first = sample(repeat(ANIMATION, 8), 2);
  const second = sample(repeat(ANIMATION, 8), 8);
  try {
    for (let streamId = 1; streamId <= LOOP_HISTORY_LIMIT + 1; streamId += 1) {
      for (const observation of [first, second]) {
        store.finishSoak(
          streamId,
          {
            heldMs: 40_000,
            drops: 0,
            failedDials: 0,
            unreachable: false,
            stopped: false,
            legs: [],
            contentObservation: observation,
          },
          undefined,
          'stream-hash',
          { contentSource: streamId === 1 ? 'old-source' : 'current-source' },
        );
      }
    }
    expect(
      store.soakLoopHistory('old-source', 1, 'stream-hash', null, second.endedAt),
    ).toBeUndefined();
    expect(
      store.soakLoopHistory('current-source', 2, 'stream-hash', null, second.endedAt),
    ).toMatchObject({ streak: 2 });
  } finally {
    store.close();
  }
});

it('reports pending recovery separately from confirmed faults and verified clear samples', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-soak-coverage-'));
  const file = join(dir, 'test.db');
  const store = new Store(file);
  const reportAt = Date.now();
  const offset = reportAt - BASE - 30 * MINUTE;
  const now = vi.spyOn(Date, 'now');
  const recordSample = (streamId: number, levels: number[], minute: number) => {
    const observation = sample(levels, minute);
    observation.startedAt += offset;
    observation.endedAt += offset;
    now.mockReturnValue(observation.endedAt);
    store.recordSoakResult(
      streamId,
      {
        heldMs: observation.endedAt - observation.startedAt,
        drops: 0,
        failedDials: 0,
        unreachable: false,
        stopped: false,
        legs: [],
        contentObservation: observation,
      },
      `stream-${streamId}`,
    );
  };
  try {
    for (const minute of [2, 8]) {
      recordSample(1, repeat(ANIMATION, 8), minute);
      recordSample(2, Array<number>(40).fill(85), minute);
      recordSample(3, Array<number>(40).fill(85), minute);
    }
    recordSample(1, MOVING, 14);
    recordSample(2, MOVING, 14);
    recordSample(3, MOVING, 14);
    recordSample(3, MOVING, 20);
    recordSample(4, Array<number>(40).fill(85), 20);
    recordSample(5, Array<number>(40).fill(85), 2);
    recordSample(5, Array<number>(40).fill(85), 8);

    const script = fileURLToPath(
      new URL('../../.ci/scripts/report-soak-coverage.mjs', import.meta.url),
    );
    const report = () =>
      JSON.parse(execFileSync(process.execPath, [script, file, '2'], { encoding: 'utf8' }));
    const oldBaseline = new SoakBaseline();
    oldBaseline.programme('past programme', 'adequate');
    oldBaseline.add('routine', 'connection_ms', 5000);
    store.recordSoakBaseline(reportAt - 2 * SOAK_BASELINE_HOUR_MS, oldBaseline, 'source');

    const baseline = new SoakBaseline();
    baseline.programme('current programme', 'attempted');
    for (const delay of [5000, 60_000, 60_000, 60_000, 3_700_000]) baseline.delay('routine', delay);
    baseline.add('routine', 'connection_ms', 5000);
    baseline.add('routine', 'passes', 2);
    baseline.add('routine', 'available_memory_bytes', 3000);
    store.recordSoakBaseline(reportAt, baseline, 'source');

    const output = report();
    expect(output.retainedContentEvidence).toEqual([
      { state: 'clear', results: 1 },
      { state: 'confirmed', results: 1 },
      { state: 'recovering', results: 2 },
      { state: 'suspected', results: 1 },
    ]);
    const through = Date.parse(output.through);
    expect(output.baselineWindow).toEqual({
      from: new Date(
        (Math.floor(through / SOAK_BASELINE_HOUR_MS) - 1) * SOAK_BASELINE_HOUR_MS,
      ).toISOString(),
      through: output.through,
    });
    expect(output.baseline.routine).toEqual({
      delay_le_5: 1,
      delay_le_60: 3,
      delay_overflow: 1,
      connection_ms: 5000,
      passes: 2,
      mean_available_memory_bytes: 1500,
      queueDelayMedianUpperSeconds: 60,
      queueDelayP95UpperSeconds: '>3600',
      connectionSeconds: 5,
    });
    expect(output.baseline.event).toMatchObject({
      eligible_programmes: 1,
      attempted_programmes: 1,
      adequate_programmes: 0,
      queueDelayP95UpperSeconds: null,
    });

    const db = new DatabaseSync(file);
    try {
      db.exec('DROP TABLE soak_baseline; DROP TABLE soak_baseline_programmes');
    } finally {
      db.close();
    }
    expect(report()).toMatchObject({ baseline: null, baselineWindow: null });
  } finally {
    now.mockRestore();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('reports one due cycle across a restart, retry and exact-expiry recovery verdict', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-soak-verdicts-'));
  const file = join(dir, 'test.db');
  let store = new Store(file);
  const origin =
    Math.floor(Date.now() / SOAK_BASELINE_HOUR_MS) * SOAK_BASELINE_HOUR_MS - 15 * MINUTE;
  const clock = vi.spyOn(Date, 'now');
  const due = origin + 10 * MINUTE;
  const expiry = origin + 20 * MINUTE;
  const cycle = followUpCycle('recovery', [1], ['initial'], due, origin + 16 * MINUTE);
  const blocked = followUpCycle('confirmation', [2], ['initial'], due, expiry);
  const replaced = followUpCycle('confirmation', [3], ['old-identity'], due, expiry);
  const replacement = followUpCycle('confirmation', [3], ['new-identity'], due + MINUTE, expiry);
  const save = (levels: number[], minute: number, followUp?: typeof cycle) => {
    const observation = sample(levels, minute);
    observation.startedAt += origin - BASE;
    observation.endedAt += origin - BASE;
    clock.mockReturnValue(observation.endedAt);
    store.finishSoak(
      1,
      {
        legs: [],
        heldMs: 1,
        drops: 0,
        failedDials: 0,
        unreachable: false,
        stopped: false,
        diagnostics: { contentContext: null, videoCoverage: observation.coverage },
        contentObservation: observation,
      },
      undefined,
      'stream-1',
      { followUp },
    );
  };
  const report = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL('../../.ci/scripts/report-soak-coverage.mjs', import.meta.url)),
          file,
          '3',
        ],
        { encoding: 'utf8' },
      ),
    ).followUps;
  try {
    save(repeat(ANIMATION, 8), 2);
    save(repeat(ANIMATION, 8), 8);
    store.recordSoakFollowUps([cycle, blocked, replaced], due);
    store.recordSoakFollowUps([{ ...cycle, dueAt: due + MINUTE }, replacement], due + MINUTE);
    store.startSoakFollowUp(cycle.key, origin + 12 * MINUTE);
    save(MOVING, 14, cycle);
    expect(report().outcomes).toContainEqual(
      expect.objectContaining({
        work: 'recovery',
        verdict: null,
        cycles: 1,
        started: 1,
      }),
    );
    store.close();
    store = new Store(file);
    store.recordSoakFollowUps([{ ...cycle, expiresAt: expiry }], origin + 15 * MINUTE);
    store.startSoakFollowUp(cycle.key, origin + 18 * MINUTE);
    save(MOVING, 20, cycle);
    expect(report()).toMatchObject({
      firstRetainedDueAt: due,
      outcomes: expect.arrayContaining([
        expect.objectContaining({
          work: 'recovery',
          outcome: 'late_verdict',
          verdict: 'verified_recovery',
          cycles: 1,
          started: 1,
        }),
        expect.objectContaining({
          work: 'confirmation',
          outcome: 'superseded',
          cycles: 1,
          started: 0,
        }),
      ]),
      dueToFinish: [{ work: 'recovery', delay: 'le_600s', cycles: 1, withVerdict: 1 }],
    });
  } finally {
    clock.mockRestore();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('global content stats', () => {
  const source = 'http://dispatcharr.test';
  const stream = { id: 4, streamHash: 'original' };
  const channel: Channel = {
    id: 10,
    uuid: 'linear',
    tvgId: 'test.tv',
    name: 'Test',
    streams: [4],
    groupId: 1,
    isRadio: false,
  };
  const event = { ...channel, id: 20, uuid: 'event', groupId: 2 };
  const eligibility = new Eligibility(
    new Map([
      [1, { ...DEFAULT_POLICY, mode: ASSIGNED }],
      [2, { ...DEFAULT_POLICY, mode: AFTER_EPG_START }],
    ]),
  );
  const scope = contentScopes(source, [channel], new Map(), eligibility, new Map())(stream)!;

  it('excludes holds, event groups, audio and shared streams even when hidden', () => {
    const getScope = (channels: Channel[], holds = new Map<string, unknown>()) =>
      contentScopes(source, channels, new Map(), eligibility, holds)(stream);
    const key = reorderChannelKey(source, channel.uuid);
    expect(scope).toBeTruthy();
    expect(getScope([event])).toBeUndefined();
    expect(getScope([channel, { ...event, hidden_from_output: true }])).toBeUndefined();
    expect(getScope([{ ...channel, isRadio: true }])).toBeUndefined();
    expect(
      getScope([channel], new Map([[`${key}:${intentionalLoopKey(stream)}`, {}]])),
    ).toBeUndefined();
    expect(getScope([channel], new Map([[`${key}:freeze`, {}]]))).toBeUndefined();
  });

  it('publishes and withdraws evidence across confirmation, recovery, outage and restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-content-stats-'));
    const file = join(dir, 'test.db');
    let store = new Store(file);
    const now = vi.spyOn(Date, 'now');
    let channels = [channel];
    let hash = stream.streamHash;
    const technical = {
      alive: true,
      blank_detected: false,
      stability_score: 1,
      quality_score: 0.9,
    };
    let stats: Record<string, unknown> = technical;
    const log = vi.fn();
    const client = {
      channels: vi.fn(async () => channels),
      groups: vi.fn(async () => []),
      epgWindow: vi.fn(async () => []),
      streamStats: vi.fn(async () => ({ streamHash: hash, stats })),
      setStreamStats: vi.fn(async (_id: number, next: Record<string, unknown>) => {
        stats = next;
      }),
    };
    const sync = (enabled = true, canWrite = () => true) =>
      publishContentStats(async () => client, store, source, eligibility, enabled, canWrite, log);
    const soak = (minute: number, levels: number[], collectionScope: string | null = scope) => {
      now.mockReturnValue(BASE + minute * MINUTE);
      store.finishSoak(
        stream.id,
        {
          heldMs: 40_000,
          drops: 0,
          failedDials: 0,
          unreachable: false,
          stopped: false,
          legs: [],
          contentObservation: sample(levels, minute),
        },
        undefined,
        stream.streamHash,
        {
          contentScope: collectionScope ?? undefined,
          contentSource: reorderChannelKey(source, undefined),
        },
      );
    };
    const still = Array<number>(40).fill(85);
    try {
      soak(2, still, null); // Old/unscoped evidence cannot corroborate the global claim.
      soak(8, still);
      await sync();
      expect(stats).toBe(technical);
      soak(14, still);
      await sync();
      expect(stats).toEqual({
        ...technical,
        content_evidence_version: 1,
        content_stream_hash: stream.streamHash,
        content_fault: 1,
        content_observed_at_ms: BASE + 14 * MINUTE,
        content_expires_at_ms: BASE + 44 * MINUTE,
      });

      now.mockReturnValue(BASE + 14.5 * MINUTE);
      client.channels.mockClear();
      client.groups.mockClear();
      // An ordinary probe replaced stream_stats; the next beat restores evidence.
      stats = technical;
      await sync();
      expect(stats.content_fault).toBe(1);
      expect(client.channels).not.toHaveBeenCalled();
      expect(client.groups).not.toHaveBeenCalled();

      // Pause the publisher after reading the old row. A manual check using
      // another SQLite connection must wait instead of writing into that gap.
      const read = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      stats = technical;
      client.streamStats.mockImplementationOnce(async () => {
        const row = { streamHash: hash, stats };
        read.resolve();
        await resume.promise;
        return row;
      });
      const publication = sync();
      await read.promise;
      const probeStore = new Store(file);
      const fresh = { ...technical, alive: false, quality_score: 0.2 };
      const probe = publishProbeStats(client, probeStore, source, stream.id, hash, fresh);
      expect(stats).toBe(technical);
      resume.resolve();
      try {
        await Promise.all([publication, probe]);
      } finally {
        probeStore.close();
      }
      expect(stats).toMatchObject({ ...fresh, content_fault: 1 });

      soak(20, MOVING);
      stats = { ...stats, ...technical };
      await sync();
      expect(stats.content_fault).toBeNull();
      expect(client.channels).toHaveBeenCalledTimes(1);
      expect(client.groups).toHaveBeenCalledTimes(1);
      soak(26, MOVING);
      await sync();
      expect(stats.content_fault).toBe(0);

      soak(32, still);
      soak(38, still);
      await sync();
      expect(stats.content_fault).toBe(1);
      channels = [channel, event];
      now.mockReturnValue(BASE + 39 * MINUTE);
      await sync();
      expect(stats.content_fault).toBeNull();
      channels = [channel];
      soak(44, still);
      await sync();
      expect(stats.content_fault).toBeNull();
      soak(50, still);
      await sync();
      expect(stats.content_fault).toBe(1);
      hash = 'replacement';
      await sync();
      expect(stats.content_fault).toBeNull();
      hash = stream.streamHash;
      soak(56, still);
      await sync();
      expect(stats.content_fault).toBeNull();
      soak(62, still);
      await sync();
      expect(stats.content_fault).toBe(1);

      now.mockReturnValue(BASE + 92 * MINUTE);
      client.setStreamStats.mockRejectedValueOnce(new Error('offline'));
      expect(await sync()).toBe(1);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/stream 4: .*offline/));
      expect(stats.content_fault).toBe(1); // A cached numeric threshold would still match.
      store.close();
      store = new Store(file);
      await sync();
      expect(stats).toEqual({
        ...technical,
        ...UNKNOWN_CONTENT,
      });

      soak(98, MOVING);
      await sync();
      expect(stats.content_fault).toBe(0);
      client.setStreamStats.mockClear();
      await sync(false, () => false);
      expect(client.setStreamStats).not.toHaveBeenCalled();
      expect(stats.content_fault).toBe(0);
      await sync(false);
      expect(stats.content_fault).toBeNull();
      await sync();
      expect(stats.content_fault).toBe(0);
      now.mockReturnValue(BASE + 128 * MINUTE);
      await publishProbeStats(client, store, source, stream.id, hash, technical);
      expect(stats).toEqual({ ...technical, ...UNKNOWN_CONTENT });
    } finally {
      now.mockRestore();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the current Dispatcharr join prebuffer without retaining unrelated probe fields', async () => {
    const store = new Store(':memory:');
    const client = {
      streamStats: vi.fn(async () => ({
        streamHash: 'current',
        stats: { join_prebuffer_seconds: 3.25, quality_score: 0.9 },
      })),
      setStreamStats: vi.fn(),
    };
    try {
      await publishProbeStats(client, store, source, 4, 'current', { alive: true });
      expect(client.setStreamStats).toHaveBeenCalledWith(4, {
        alive: true,
        join_prebuffer_seconds: 3.25,
      });
      client.setStreamStats.mockClear();

      await publishProbeStats(client, store, source, 4, 'replaced', { alive: true });
      client.streamStats.mockResolvedValueOnce({
        streamHash: '', // Dispatcharr marks a stale row as having no usable identity.
        stats: { join_prebuffer_seconds: 3.25, quality_score: 0.9 },
      });
      await publishProbeStats(client, store, source, 4, 'current', { alive: true });
      expect(client.setStreamStats).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it('publishes only fresh evidence with a matching identity envelope', () => {
    const evidence = record([sample(Array(40).fill(85), 2), sample(Array(40).fill(85), 8)]);
    const at = BASE + 8 * MINUTE;
    const summary = summarizeSoakContent(evidence, at);
    expect(contentStats(summary, at, 'current')).toMatchObject({
      content_evidence_version: 1,
      content_stream_hash: 'current',
      content_fault: 1,
    });
    expect(contentStats(summary, at, '')).toEqual(UNKNOWN_CONTENT);
    expect(contentStats(summary, at - 1, 'current')).toEqual(UNKNOWN_CONTENT);
    expect(contentStats(summary, at + 30 * MINUTE, 'current')).toEqual(UNKNOWN_CONTENT);
    expect(contentStats(summary, at, 'current').content_observed_at_ms).toBe(at);
  });

  it('publishes programme-scoped evidence for a live programme on an always-on channel', async () => {
    const store = new Store(':memory:');
    const now = vi.spyOn(Date, 'now').mockReturnValue(BASE + 8 * MINUTE);
    const channelPolicy = new Eligibility(
      new Map([[1, { ...DEFAULT_POLICY, mode: ALWAYS, measureOnly: true }]]),
    );
    const sourceKey = reorderChannelKey(source, undefined);
    const otherSource = reorderChannelKey('http://different.test', undefined);
    const context = JSON.stringify([channel.tvgId, BASE]);
    const scope = contentScopes(
      source,
      [channel],
      new Map(),
      channelPolicy,
      new Map(),
    )(stream, context)!;
    const sampleScope = (minute: number, contentSource: string, contentScope: string) => {
      store.finishSoak(
        stream.id,
        {
          heldMs: 40_000,
          drops: 0,
          failedDials: 0,
          unreachable: false,
          stopped: false,
          legs: [],
          contentObservation: sample(Array(40).fill(85), minute),
        },
        undefined,
        stream.streamHash,
        { contentSource, contentScope },
      );
    };
    const client = {
      channels: async () => [channel],
      groups: async () => [],
      epgWindow: async () => [
        {
          tvg_id: channel.tvgId,
          is_live: true,
          start_time: new Date(BASE).toISOString(),
          end_time: new Date(BASE + 20 * MINUTE).toISOString(),
        },
      ],
      streamStats: vi.fn(async () => ({ streamHash: stream.streamHash, stats: {} })),
      setStreamStats: vi.fn(async () => {}),
    };
    try {
      sampleScope(8, otherSource, 'other-scope');
      expect(store.contentPublicationIds(sourceKey, BASE, 0, 64)).toEqual([]);
      expect(store.contentPublicationIds(otherSource, BASE, 0, 64)).toEqual([stream.id]);
      sampleScope(2, sourceKey, scope);
      sampleScope(8, sourceKey, 'previous-programme');
      sampleScope(8, sourceKey, scope);
      expect(
        store.scopedContent(
          sourceKey,
          stream.id,
          stream.streamHash,
          'previous-programme',
          Date.now(),
        ),
      ).toBeUndefined();
      expect(
        store.scopedContent(sourceKey, stream.id, stream.streamHash, scope, Date.now())?.state,
      ).toBe('suspected');
      // A new independent sample in the same programme makes the evidence publishable.
      now.mockReturnValue(BASE + 14 * MINUTE);
      sampleScope(14, sourceKey, scope);
      await publishContentStats(
        async () => client,
        store,
        source,
        channelPolicy,
        true,
        () => true,
        vi.fn(),
      );
      expect(client.setStreamStats).toHaveBeenCalledWith(
        stream.id,
        expect.objectContaining({ content_fault: 1 }),
      );
      expect(store.contentPublicationIds(otherSource, BASE, 0, 64)).toEqual([stream.id]);
    } finally {
      now.mockRestore();
      store.close();
    }
  });

  it('fills a short tail page from the start without rechecking the same id in a heartbeat', async () => {
    const store = new Store(':memory:');
    const sourceKey = reorderChannelKey(source, undefined);
    const streamStats = vi.fn(async (_id: number) => {
      throw new Error('offline');
    });
    const client = {
      channels: async () => [],
      groups: async () => [],
      epgWindow: async () => [],
      streamStats,
      setStreamStats: vi.fn(),
    };
    try {
      for (let id = 1; id <= 65; id++) store.trackContentPublication(sourceKey, id, true);
      const sync = () =>
        publishContentStats(
          async () => client,
          store,
          source,
          eligibility,
          false,
          () => true,
          vi.fn(),
        );
      await sync();
      expect(streamStats).toHaveBeenCalledTimes(64);
      streamStats.mockClear();
      await sync();
      expect(streamStats.mock.calls.map(([id]) => id)).toEqual([
        65,
        ...Array.from({ length: 63 }, (_, i) => i + 1),
      ]);
    } finally {
      store.close();
    }
  });
});

describe('local content ordering', () => {
  it('scopes confirmed faults and uses the same decision in a dry run and a worker write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-local-content-'));
    const config = loadConfig({
      PODIUM_DATA_DIR: dir,
      DISPATCHARR_URL: 'http://dispatcharr.test',
      PODIUM_DEMOTE_CONTENT_FAULTS: 'true',
    });
    const source = config.DISPATCHARR_URL;
    const file = join(dir, 'test.db');
    let store = new Store(file);
    const now = vi.spyOn(Date, 'now');
    const channel: Channel = {
      id: 10,
      uuid: 'linear',
      name: 'Test',
      tvgId: 'linear.tv',
      streams: [4, 5],
      groupId: 1,
      isRadio: false,
    };
    const streams = new Map<number, Stream>(
      [4, 5].map((id) => [
        id,
        {
          id,
          streamHash: `stream-${id}`,
          name: `Stream ${id}`,
          url: '',
          providerId: id,
          currentViewers: 0,
          groupId: null,
        },
      ]),
    );
    const streamHash = (id: number) => streams.get(id)!.streamHash;
    const entries: RankEntry[] = [4, 5].map((streamId) => ({
      streamId,
      providerId: streamId,
      stepOrder: 0,
      result: {
        alive: true,
        black: false,
        width: 1920,
        height: 1080,
        fps: 50,
        bitrateKbps: streamId === 4 ? 8000 : 4000,
      } as ProbeResult,
    }));
    const strategy: RankStrategy = {
      ...DEFAULT_STRATEGY,
      primaryRetention: { enabled: true, improvementPercent: 40, observations: 3 },
    };
    const ranking = explainRanking(entries, strategy);
    const eligibility = new Eligibility(
      new Map([
        [1, { ...DEFAULT_POLICY, mode: ASSIGNED }],
        [2, { ...DEFAULT_POLICY, mode: AFTER_EPG_START }],
      ]),
    );
    const event = { ...channel, id: 20, uuid: 'event', tvgId: 'event.tv', groupId: 2 };
    const guide = [
      {
        tvg_id: event.tvgId,
        title: 'Live event',
        start_time: new Date(BASE).toISOString(),
        end_time: new Date(BASE + 60 * MINUTE).toISOString(),
        is_live: true,
      },
    ];
    const inspect = (context = channel, identities = streams) =>
      contentOrderPolicy({
        source,
        channel: context,
        eligibility,
        identities,
        store,
        guide,
        enabled: true,
        now: Date.now(),
      }).apply([4, 5], ranking);
    const recordSoak = (minute: number, id = 4, frames = Array<number>(40).fill(85)) => {
      now.mockReturnValue(BASE + minute * MINUTE);
      store.finishSoak(
        id,
        {
          heldMs: 40_000,
          drops: 0,
          failedDials: 0,
          unreachable: false,
          stopped: false,
          legs: [],
          contentObservation: sample(frames, minute),
        },
        undefined,
        streamHash(id),
      );
    };
    const rulesPath = join(dir, 'rules.json');
    writeFileSync(rulesPath, JSON.stringify({ groups: { 1: ASSIGNED } }));
    const rules = new RulesSource(rulesPath);
    let live = channel;
    const write = vi.fn(async (_: number, streams: number[]) => {
      live = { ...live, streams };
    });
    const readStats = vi.fn(async (id: number) => ({ streamHash: streamHash(id), stats: {} }));
    const client = {
      channel: async () => live,
      epgWindow: async () => guide,
      streamStats: readStats,
      setStreamOrder: write,
    } as unknown as DispatcharrClient;
    const run = async (dryRun: boolean, enabled = true) => {
      const runner = new Runner({
        config: () => ({
          ...config,
          PODIUM_DRY_RUN: dryRun,
          PODIUM_DEMOTE_CONTENT_FAULTS: enabled,
        }),
        store,
        rules,
      });
      const log = vi.fn();
      const counters = {
        reordered: 0,
        unchanged: 0,
        assigned: 0,
        removed: 0,
        nextEligibleAt: null as number | null,
      };
      // biome-ignore lint/complexity/useLiteralKeys: Exercise the private final worker stage.
      await runner['reorder'](client, channel.id, entries, counters, log, live.streams, strategy, {
        channel: live,
        channelName: channel.name,
        byId: streams,
        providerNames: new Map(),
      });
      expect(log.mock.calls.flat()).not.toEqual(
        expect.arrayContaining([expect.stringContaining('reorder failed')]),
      );
      return { log, nextEligibleAt: counters.nextEligibleAt };
    };
    try {
      recordSoak(2);
      expect(inspect().decision).toBeUndefined();
      recordSoak(8);
      expect(inspect()).toMatchObject({ order: [5, 4], decision: { kind: 'freeze' } });
      expect(inspect(event).decision).toBeUndefined();
      expect(inspect({ ...channel, isRadio: true }).decision).toBeUndefined();
      expect(inspect(channel, new Map([[5, streams.get(5)!]])).decision).toBeUndefined();
      const channelKey = reorderChannelKey(source, channel.uuid);
      store.updateAttentionHold(channelKey, 'freeze', null);
      expect(inspect().decision).toBeUndefined();
      store.updateAttentionHold(channelKey, 'freeze', undefined);
      for (const { streamId, result } of entries) store.put(streamId, streamHash(streamId), result);
      const preview = simulateRanking(
        {
          channels: [channel, event],
          streams: [...streams.values()],
          providers: [],
          groups: [],
          fetchedAt: Date.now(),
        },
        store,
        { ...config, PODIUM_DEMOTE_CONTENT_FAULTS: false },
        { groups: { 1: ASSIGNED, 2: AFTER_EPG_START } },
        { groups: { 1: ASSIGNED, 2: AFTER_EPG_START } },
        { proposedConfig: config, guide },
      );
      expect(preview.channels).toMatchObject([
        {
          id: channel.id,
          before: { order: [4, 5] },
          after: { order: [5, 4], content: inspect().decision },
        },
      ]);
      const dryRun = await run(true);
      expect(dryRun.log).toHaveBeenCalledWith(
        expect.stringMatching(/dry-run.*5,4.*confirmed a video freeze/),
      );
      expect(dryRun.nextEligibleAt).toBe(BASE + 38 * MINUTE);
      expect(write).not.toHaveBeenCalled();
      const lock = store.tryChannelOrderLock(channel.id)!;
      try {
        await run(false);
        expect(write).not.toHaveBeenCalled();
      } finally {
        lock.release();
      }
      await run(false);
      expect(write).toHaveBeenLastCalledWith(channel.id, [5, 4]);
      expect(store.reorderHistory(channel.id)[0]?.cause?.kind).toBe('content');

      // One clean sample does not undo a verified fault. A second does, even
      // after restart and with primary retention enabled.
      recordSoak(14, 4, MOVING);
      store.clearPrimaryStates();
      await run(false);
      expect(write).toHaveBeenCalledTimes(1);
      expect(store.primaryState(channel.id)?.incumbent).toBe(4);
      expect(store.reorderHistory(channel.id)[0]?.cause).toMatchObject({ kind: 'content' });
      expect(store.reorderHistory(channel.id)[0]?.cause).not.toHaveProperty('resolved');
      store.close();
      store = new Store(file);
      recordSoak(20, 4, MOVING);
      await run(false);
      expect(write).toHaveBeenLastCalledWith(channel.id, [4, 5]);

      recordSoak(26);
      recordSoak(32);
      await run(false);
      expect(write).toHaveBeenLastCalledWith(channel.id, [5, 4]);
      await run(false, false);
      expect(write).toHaveBeenLastCalledWith(channel.id, [4, 5]);

      write.mockClear();
      readStats.mockImplementationOnce(async () => ({ streamHash: 'reused', stats: {} }));
      await run(false);
      expect(write).not.toHaveBeenCalled();
      readStats.mockImplementationOnce(async (id) => {
        now.mockReturnValue(BASE + 62 * MINUTE);
        return { streamHash: streamHash(id), stats: {} };
      });
      await run(false);
      expect(write).not.toHaveBeenCalled();

      recordSoak(68);
      recordSoak(69, 5);
      recordSoak(74);
      recordSoak(75, 5);
      expect(inspect()).toEqual({ order: [4, 5], decision: undefined });
      await run(false);
      expect(write).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('demotes on a ladder hold past thirty minutes and extends the stored hold when the order stands', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-local-content-'));
    const config = loadConfig({
      PODIUM_DATA_DIR: dir,
      DISPATCHARR_URL: 'http://dispatcharr.test',
      PODIUM_DEMOTE_CONTENT_FAULTS: 'true',
      PODIUM_DRY_RUN: 'false',
    });
    const source = config.DISPATCHARR_URL;
    const file = join(dir, 'test.db');
    const store = new Store(file);
    const now = vi.spyOn(Date, 'now');
    const channel: Channel = {
      id: 11,
      uuid: 'linear-ladder',
      name: 'Ladder',
      tvgId: 'ladder.tv',
      streams: [4, 5],
      groupId: 1,
      isRadio: false,
    };
    const streams = new Map<number, Stream>(
      [4, 5].map((id) => [
        id,
        {
          id,
          streamHash: `stream-${id}`,
          name: `Stream ${id}`,
          url: '',
          providerId: id,
          currentViewers: 0,
          groupId: null,
        },
      ]),
    );
    const streamHash = (id: number) => streams.get(id)!.streamHash;
    const entries: RankEntry[] = [4, 5].map((streamId) => ({
      streamId,
      providerId: streamId,
      stepOrder: 0,
      result: {
        alive: true,
        black: false,
        width: 1920,
        height: 1080,
        fps: 50,
        bitrateKbps: streamId === 4 ? 8000 : 4000,
      } as ProbeResult,
    }));
    const ranking = explainRanking(entries, { ...DEFAULT_STRATEGY });
    const eligibility = new Eligibility(new Map([[1, { ...DEFAULT_POLICY, mode: ASSIGNED }]]));
    const inspect = (minute: number) => {
      now.mockReturnValue(BASE + minute * MINUTE);
      return contentOrderPolicy({
        source,
        channel,
        eligibility,
        identities: streams,
        store,
        guide: [],
        enabled: true,
        now: Date.now(),
      }).apply([4, 5], ranking);
    };
    const recordSoak = (minute: number, frames: number[] = Array<number>(40).fill(85)) => {
      now.mockReturnValue(BASE + minute * MINUTE);
      store.finishSoak(
        4,
        {
          heldMs: 40_000,
          drops: 0,
          failedDials: 0,
          unreachable: false,
          stopped: false,
          legs: [],
          contentObservation: sample(frames, minute),
        },
        undefined,
        streamHash(4),
      );
    };
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ groups: { 1: ASSIGNED } }));
    const rules = new RulesSource(join(dir, 'rules.json'));
    let live = channel;
    const write = vi.fn(async (_: number, order: number[]) => {
      live = { ...live, streams: order };
    });
    const readStats = vi.fn(async (id: number) => ({ streamHash: streamHash(id), stats: {} }));
    const client = {
      channel: async () => live,
      epgWindow: async () => [],
      streamStats: readStats,
      setStreamOrder: write,
    } as unknown as DispatcharrClient;
    const run = async () => {
      const runner = new Runner({
        config: () => config,
        store,
        rules,
      });
      const counters = {
        reordered: 0,
        unchanged: 0,
        assigned: 0,
        removed: 0,
        nextEligibleAt: null as number | null,
      };
      // biome-ignore lint/complexity/useLiteralKeys: Exercise the private final worker stage.
      await runner['reorder'](
        client,
        channel.id,
        entries,
        counters,
        vi.fn(),
        live.streams,
        {
          ...DEFAULT_STRATEGY,
        },
        {
          channel: live,
          channelName: channel.name,
          byId: streams,
          providerNames: new Map(),
        },
      );
    };
    try {
      // Two independent positives confirm at 8m on the first rung; the first
      // demotion writes the hold at its then-current bound (38m).
      recordSoak(2);
      recordSoak(8);
      await run();
      expect(write).toHaveBeenLastCalledWith(channel.id, [5, 4]);
      expect(store.reorderHistory(channel.id)[0]?.cause).toMatchObject({
        kind: 'content',
        decision: { demotedId: 4, expiresAt: BASE + 38 * MINUTE },
      });

      // The 14m repeat is a third independent positive: it advances to the
      // second rung, holding until 74m.
      recordSoak(14);
      const health = store.soakResults([4], streams, { now: BASE + 14 * MINUTE }).get(4)
        ?.contentHealth?.freeze;
      expect(health).toMatchObject({ state: 'confirmed', tiers: 2, expiresAt: BASE + 74 * MINUTE });

      // Still demoted at 45m -- past the first rung -- the pass re-derives the
      // same decision from the second-rung evidence and extends the stored
      // hold instead of letting it lapse while the fault is live.
      expect(inspect(45)).toMatchObject({
        order: [5, 4],
        decision: { kind: 'freeze', expiresAt: BASE + 74 * MINUTE },
      });
      await run();
      expect(write).toHaveBeenCalledTimes(1);
      expect(store.reorderHistory(channel.id)[0]?.cause).toMatchObject({
        kind: 'content',
        decision: { demotedId: 4, expiresAt: BASE + 74 * MINUTE },
      });
      // And the recovery planner now reads the extended hold.
      expect(
        store.latestReorderForChannel(channel.id, reorderChannelKey(source, channel.uuid))?.cause,
      ).toMatchObject({ decision: { expiresAt: BASE + 74 * MINUTE } });

      // The freeze evidence expires at 74m; a loop confirmed on the same
      // stream at 82m re-derives a demotion of the same stream for a
      // different fault. The standing order must not stretch the stored
      // freeze hold to the loop's expiry -- the history would then present a
      // freeze hold running until a time the freeze never earned.
      recordSoak(76, repeat(ANIMATION, 8));
      recordSoak(82, repeat(ANIMATION, 8));
      expect(inspect(82)).toMatchObject({
        order: [5, 4],
        decision: { kind: 'loop', demotedId: 4, expiresAt: BASE + 112 * MINUTE },
      });
      await run();
      expect(write).toHaveBeenCalledTimes(1);
      expect(store.reorderHistory(channel.id)[0]?.cause).toMatchObject({
        kind: 'content',
        decision: { kind: 'freeze', demotedId: 4, expiresAt: BASE + 74 * MINUTE },
      });
    } finally {
      now.mockRestore();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('independent soak content observations', () => {
  it('keeps a static holding screen separate from a later animated repeat', () => {
    const both = sample([...Array(32).fill(85), ...repeat(ANIMATION, 8)], 2);
    expect(record([both])).toMatchObject({
      freeze: { confirmed: false },
      loop: { confirmed: false },
    });
    const animation = sample(repeat(ANIMATION, 8), 8);
    expect(record([both, animation])).toMatchObject({ loop: { confirmed: true } });
    expect(record([both, animation]).freeze).toBeUndefined();
    const still = sample(Array(32).fill(86), 8);
    expect(record([both, still])).toMatchObject({ freeze: { confirmed: true } });
    expect(record([both, still]).loop).toBeUndefined();
  });

  it('requires compatible periods and matching content across phase shifts and fractional periods', () => {
    const first = sample(repeat(ANIMATION, 8), 2, 1.04);
    const shifted = sample(repeat([110, 160, 210, 20, 65], 8), 8, 1.03);
    expect(record([first, shifted]).loop).toMatchObject({
      confirmed: true,
      candidate: { periodSeconds: expect.closeTo(5.15) },
    });
    const other = sample(repeat([38, 82, 127, 181, 228], 8), 8);
    const slower = sample(repeat([...ANIMATION, 200, 35, 128], 6), 8);
    for (const candidate of [other, slower]) {
      expect(record([first, candidate]).loop?.confirmed).toBe(false);
    }
  });

  it.each(['repeated advert', 'goal replay'])('leaves a brief %s unconfirmed', () => {
    const clip = repeat(ANIMATION, 2);
    const first = sample([...clip, ...MOVING], 2);
    const adjacent = sample([...clip, ...MOVING], 5);
    expect(record([first, adjacent]).loop?.confirmed).toBe(false);
    const live = sample(MOVING, 8);
    expect(summarizeSoakContent(record([first, adjacent, live]), live.endedAt).state).toBe('clear');
  });

  it('does not confirm different halftime and countdown screens or motion', () => {
    const halftime = sample(Array(40).fill(70), 2);
    const differentSlate = sample(Array(40).fill(130), 8);
    expect(record([halftime, differentSlate]).freeze?.confirmed).toBe(false);
    const countdown = sample(
      Array.from({ length: 40 }, (_, i) => i * 6),
      14,
    );
    expect(record([halftime, differentSlate, countdown]).freeze).toBeUndefined();
    expect(record([countdown]).loop).toBeUndefined();
  });

  it('ignores duplicate and overlapping windows and requires enough media in both checks', () => {
    const short = sample(repeat(ANIMATION, 2), 2);
    const long = sample(repeat(ANIMATION, 9), 8);
    const before = record([short, long]);
    expect(before.loop?.confirmed).toBe(false);
    expect(observeSoakContent(before, long)).toBe(before);
    expect(observeSoakContent(before, { ...long, id: 'overlap', endedAt: long.endedAt + 1 })).toBe(
      before,
    );
    expect(record([short, long, sample(repeat(ANIMATION, 9), 14)]).loop?.confirmed).toBe(true);
  });

  it('does not count an early repeat as recovery evidence for a freeze', () => {
    const freeze = record([sample(Array(40).fill(90), 2), sample(Array(40).fill(90), 8)]);
    const repeatObservation = sample(repeat(ANIMATION, 8), 14);
    const next = observeSoakContent(freeze, { ...repeatObservation, loopOnly: true });
    expect(next?.loop?.candidate.kind).toBe('loop');
    expect(next?.freeze).toMatchObject({ confirmed: true, cleanChecks: 0 });
    expect(next?.clear).toBeUndefined();
  });

  it('requires two adequate clean checks and expires during an outage', () => {
    const cycle = MOVING.slice(0, 40);
    const first = sample(repeat(cycle, 3), 2);
    const confirmed = sample(repeat(cycle, 3), 8);
    const short = sample(MOVING.slice(0, 46), 14);
    const busy = sample([], 16);
    const reconnect = { ...sample(MOVING, 18), reconnected: true };
    const clean = sample(MOVING, 24);
    const prefix = [first, confirmed, short, busy, reconnect, clean];
    expect(record(prefix.slice(0, -1)).loop).toMatchObject({ confirmed: true, cleanChecks: 0 });
    const recovering = record(prefix);
    expect(summarizeSoakContent(recovering, clean.endedAt).state).toBe('recovering');
    expect(observeSoakContent(recovering, clean)).toBe(recovering);
    expect(summarizeSoakContent(recovering, BASE + 38 * MINUTE).state).toBe('unknown');
    const live = sample(MOVING, 30);
    expect(summarizeSoakContent(record([...prefix, live]), live.endedAt).state).toBe('clear');
  });

  it('resets recovery when the same fault returns', () => {
    const still = (minute: number) => sample(Array(40).fill(85), minute);
    const observations = [still(2), still(8), sample(MOVING, 14), still(20)];
    expect(summarizeSoakContent(record(observations), BASE + 20 * MINUTE).state).toBe('confirmed');
  });

  it('advances a bounded hold and backs off rechecks as independent matches confirm', () => {
    const still = (minute: number) => sample(Array(40).fill(85), minute);
    // The 14m repeat is spaced past the first confirmation, so it is a second
    // independent positive: the hold re-anchors from it on the next rung.
    const confirmed = record([still(2), still(8), still(14)]);
    expect(summarizeSoakContent(confirmed, BASE + 14 * MINUTE).freeze).toMatchObject({
      state: 'confirmed',
      observedAt: BASE + 14 * MINUTE,
      expiresAt: BASE + 74 * MINUTE,
      tiers: 2,
    });
    const last = {
      streamId: 1,
      completedAt: confirmed.endedAt,
      heldMs: 40_000,
      drops: 0,
      failedDials: 0,
      unreachable: false,
      contentHealth: summarizeSoakContent(confirmed, confirmed.endedAt),
    };
    // The second rung backs the recheck off to ten minutes.
    expect(targetedSoakCheck(last, BASE + 19 * MINUTE, BASE, false, false)).toBeUndefined();
    const recovery = targetedSoakCheck(last, BASE + 24 * MINUTE, BASE, false, false)?.reason;
    expect(recovery).toBe(RECOVERY_SOAK_REASON);
    const screening = targetedSoakCheck(undefined, BASE + 24 * MINUTE, BASE, false)?.reason;
    expect(
      [recovery!, screening!].sort((a, b) => targetedSoakPriority(a) - targetedSoakPriority(b)),
    ).toEqual([EVENT_SOAK_REASON, RECOVERY_SOAK_REASON]);
    const stillFaulted = observeSoakContent(confirmed, still(25))!;
    expect(summarizeSoakContent(stillFaulted, BASE + 37 * MINUTE).freeze).toMatchObject({
      state: 'confirmed',
      observedAt: BASE + 25 * MINUTE,
      tiers: 3,
      expiresAt: BASE + 145 * MINUTE,
    });
    // Thirty minutes past the latest positive the fault is still held, where
    // the single-rung model had already expired back to unknown.
    expect(summarizeSoakContent(stillFaulted, BASE + 38 * MINUTE).state).toBe('confirmed');
  });

  it('does not advance the hold on adjacent views of the same fault', () => {
    const still = (minute: number) => sample(Array(40).fill(85), minute);
    // The 11m view lands only three minutes after the confirmation: it is the
    // same fault still on screen, not a new independent positive, so the hold
    // stays anchored to the 8m confirmation on the first rung.
    const confirmed = record([still(2), still(8), still(11)]);
    expect(summarizeSoakContent(confirmed, BASE + 11 * MINUTE).freeze).toMatchObject({
      state: 'confirmed',
      observedAt: BASE + 8 * MINUTE,
      tiers: 1,
      expiresAt: BASE + 38 * MINUTE,
    });
  });

  it('does not advance the hold on a weak sample while confirmed', () => {
    const still = (minute: number) => sample(Array(40).fill(85), minute);
    const weak = sample(Array(20).fill(85), 20);
    const next = observeSoakContent(record([still(2), still(8)]), weak)!;
    expect(summarizeSoakContent(next, BASE + 20 * MINUTE).freeze).toMatchObject({
      state: 'confirmed',
      observedAt: BASE + 8 * MINUTE,
      tiers: 1,
    });
  });

  it('caps the hold at twelve hours past the latest verified positive', () => {
    const still = (minute: number) => sample(Array(40).fill(85), minute);
    let evidence = record([still(2), still(8)]);
    for (let minute = 20; minute <= 320; minute += 20) {
      evidence = observeSoakContent(evidence, still(minute))!;
    }
    const health = summarizeSoakContent(evidence!, BASE + 320 * MINUTE).freeze!;
    expect(health.tiers).toBe(6);
    expect(health.expiresAt).toBe(BASE + 320 * MINUTE + 12 * 60 * MINUTE);
    // The top rung also spaces rechecks at two hours.
    expect(health.retryAt).toBe(BASE + 320 * MINUTE + 2 * 60 * MINUTE);
    // One clean check makes the fault recovering: the confirmation recheck
    // stays prompt at five minutes even at the top rung.
    const recovering = observeSoakContent(evidence!, sample(MOVING.slice(0, 40), 340))!;
    const recoveringHealth = summarizeSoakContent(recovering, BASE + 340 * MINUTE).freeze!;
    expect(recoveringHealth.state).toBe('recovering');
    expect(recoveringHealth.retryAt).toBe(BASE + 340 * MINUTE + 5 * MINUTE);
  });

  it('reads evidence stored before the ladder as a single confirmation', () => {
    const still = (minute: number) => sample(Array(40).fill(85), minute);
    const legacy = JSON.parse(JSON.stringify(record([still(2), still(8)]))) as SoakContentEvidence;
    delete legacy.freeze!.tiers;
    expect(summarizeSoakContent(legacy, BASE + 37 * MINUTE).freeze).toMatchObject({
      state: 'confirmed',
      tiers: 1,
      expiresAt: BASE + 38 * MINUTE,
    });
    expect(summarizeSoakContent(legacy, BASE + 39 * MINUTE).state).toBe('unknown');
  });

  it('extends a stored content hold forward only while it is still live', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-hold-refresh-'));
    const store = new Store(join(dir, 'test.db'));
    try {
      store.rememberReorder(
        7,
        reorderChannelKey('http://dispatcharr.test', 'ch'),
        'worker',
        [2, 3],
        [3, 2],
        {
          kind: 'content',
          decision: { kind: 'loop', demotedId: 2, preferredId: 3, expiresAt: 1_000 },
        },
      );
      const entry = store.latestReorderForChannel(
        7,
        reorderChannelKey('http://dispatcharr.test', 'ch'),
      )!;
      expect(store.refreshContentHold(7, entry.id, 2_000)).toBe(true);
      expect(
        store.latestReorderForChannel(7, reorderChannelKey('http://dispatcharr.test', 'ch'))?.cause,
      ).toMatchObject({ decision: { expiresAt: 2_000 } });
      // Never shortens a hold.
      expect(store.refreshContentHold(7, entry.id, 1_500)).toBe(false);
      expect(
        store.latestReorderForChannel(7, reorderChannelKey('http://dispatcharr.test', 'ch'))?.cause,
      ).toMatchObject({ decision: { expiresAt: 2_000 } });
      // A resolved entry no longer counts as live.
      store.resolveContentReorder(7, entry.id);
      expect(store.refreshContentHold(7, entry.id, 3_000)).toBe(false);
      // Nor one for another channel.
      expect(store.refreshContentHold(8, entry.id, 3_000)).toBe(false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts a new suspicion when a confirmed freeze changes to a different picture', () => {
    const original = Array(40).fill(85);
    const evidence = record([
      sample(original, 2),
      sample(original, 8),
      sample(MOVING, 14),
      sample(Array(49).fill(175), 20),
    ]);
    expect(summarizeSoakContent(evidence, evidence.endedAt).freeze).toMatchObject({
      state: 'suspected',
      observedAt: BASE + 20 * MINUTE,
      seconds: 48,
    });
  });

  it('rechecks a fresh raw candidate after old evidence without reusing a folded observation', () => {
    const observation = sample(Array(40).fill(85), 2);
    const last = {
      streamId: 1,
      completedAt: BASE + 30 * MINUTE,
      heldMs: 40_000,
      drops: 1,
      failedDials: 0,
      unreachable: false,
      diagnostics: {
        videoCoverage: observation.coverage,
        visual: { kind: 'freeze', seconds: 39 } as const,
      },
      contentHealth: summarizeSoakContent(record([observation]), BASE + 33 * MINUTE),
    };
    expect(
      targetedSoakCheck({ ...last, observationId: 'fresh' }, BASE + 33 * MINUTE, BASE, false, false)
        ?.reason,
    ).toBe(CONFIRMATION_SOAK_REASON);
    expect(
      targetedSoakCheck(
        { ...last, observationId: observation.id },
        BASE + 33 * MINUTE,
        BASE,
        false,
        false,
      ),
    ).toBeUndefined();
  });

  it('persists across restart, schedules independent rechecks and resets on identity change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-content-'));
    const db = join(dir, 'state.sqlite');
    let store = new Store(db);
    const identity = new Map([[1, { streamHash: 'old' }]]);
    const save = (
      observation: SoakContentObservation | undefined,
      hash: string,
      minute: number,
      contentContext?: string,
    ) => {
      vi.setSystemTime(BASE + minute * MINUTE);
      const result: SoakResult = {
        legs: [],
        heldMs: 40_000,
        drops: 0,
        failedDials: 0,
        unreachable: false,
        stopped: false,
        diagnostics: { videoCoverage: observation?.coverage, contentContext },
        contentObservation: observation,
      };
      store.finishSoak(1, result, undefined, hash);
    };
    const last = () => store.soakResults([1], identity).get(1);
    try {
      const freeze = (minute: number) => sample(Array(40).fill(81), minute);
      save(freeze(2), 'old', 2);
      expect(targetedSoakCheck(last(), BASE + 6 * MINUTE, undefined, true)).toBeUndefined();
      expect(targetedSoakCheck(last(), BASE + 7 * MINUTE, undefined, true)?.reason).toBe(
        CONFIRMATION_SOAK_REASON,
      );
      store.close();
      store = new Store(db);
      save(freeze(8), 'old', 8);
      expect(last()?.contentHealth?.state).toBe('confirmed');
      expect(JSON.stringify(last())).not.toContain('signature');
      expect(targetedSoakCheck(last(), BASE + 13 * MINUTE, BASE, false, false)?.reason).toBe(
        RECOVERY_SOAK_REASON,
      );
      expect(
        targetedSoakCheck(last(), BASE + 13 * MINUTE, BASE + 9 * MINUTE, false, false),
      ).toBeUndefined();
      identity.set(1, { streamHash: 'new' });
      expect(last()).toBeUndefined();
      save(undefined, 'new', 10);
      save(freeze(16), 'new', 16);
      expect(last()?.contentHealth?.state).toBe('suspected');
      // Fresh observations for one stream cannot confirm a fault across
      // fixtures, even if the pattern and physical stream did not change.
      save(freeze(22), 'new', 22, 'fixture-a');
      expect(last()?.contentHealth?.state).toBe('suspected');
      save(freeze(28), 'new', 28, 'fixture-b');
      expect(last()?.contentHealth?.state).toBe('suspected');
      save(freeze(34), 'new', 34, 'fixture-b');
      expect(last()?.contentHealth?.state).toBe('confirmed');
      vi.setSystemTime(BASE + 65 * MINUTE);
      expect(last()?.contentHealth?.state).toBe('unknown');
    } finally {
      store.close();
      vi.useRealTimers();
      rmSync(dir, { recursive: true });
    }
  });
});
