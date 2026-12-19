import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { intentionalLoopKey } from './content-display';
import { publishContentStats, publishProbeStats } from './content-publication';
import { contentScopes } from './content-stats';
import type { Channel } from './dispatcharr';
import { AFTER_EPG_START, ASSIGNED, DEFAULT_POLICY, Eligibility } from './eligibility';
import type { SoakResult } from './probe';
import { reorderChannelKey } from './reorder-history';
import {
  observeSoakContent,
  type SoakContentEvidence,
  type SoakContentObservation,
  summarizeSoakContent,
} from './soak-content';
import {
  CONFIRMATION_SOAK_REASON,
  EVENT_SOAK_REASON,
  RECOVERY_SOAK_REASON,
  targetedSoakPriority,
  targetedSoakReason,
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
        { contentScope: collectionScope ?? undefined },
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
        content_fault: null,
        content_observed_at_ms: null,
        content_expires_at_ms: null,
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

  it('backs off persistent matches, keeps the original expiry and prioritizes live screening', () => {
    const still = (minute: number) => sample(Array(40).fill(85), minute);
    const confirmed = record([still(2), still(8), still(14)]);
    const last = {
      streamId: 1,
      completedAt: confirmed.endedAt,
      heldMs: 40_000,
      drops: 0,
      failedDials: 0,
      unreachable: false,
      contentHealth: summarizeSoakContent(confirmed, confirmed.endedAt),
    };
    expect(targetedSoakReason(last, BASE + 19 * MINUTE, BASE, false, false)).toBeUndefined();
    const recovery = targetedSoakReason(last, BASE + 24 * MINUTE, BASE, false, false);
    expect(recovery).toBe(RECOVERY_SOAK_REASON);
    const screening = targetedSoakReason(undefined, BASE + 24 * MINUTE, BASE, false);
    expect(
      [recovery!, screening!].sort((a, b) => targetedSoakPriority(a) - targetedSoakPriority(b)),
    ).toEqual([EVENT_SOAK_REASON, RECOVERY_SOAK_REASON]);
    const stillFaulted = observeSoakContent(confirmed, still(25))!;
    expect(summarizeSoakContent(stillFaulted, BASE + 37 * MINUTE).freeze).toMatchObject({
      state: 'confirmed',
      observedAt: BASE + 25 * MINUTE,
      expiresAt: BASE + 38 * MINUTE,
    });
    expect(summarizeSoakContent(stillFaulted, BASE + 38 * MINUTE).state).toBe('unknown');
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
      targetedSoakReason(
        { ...last, observationId: 'fresh' },
        BASE + 33 * MINUTE,
        BASE,
        false,
        false,
      ),
    ).toBe(CONFIRMATION_SOAK_REASON);
    expect(
      targetedSoakReason(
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
      expect(targetedSoakReason(last(), BASE + 6 * MINUTE, undefined, true)).toBeUndefined();
      expect(targetedSoakReason(last(), BASE + 7 * MINUTE, undefined, true)).toBe(
        CONFIRMATION_SOAK_REASON,
      );
      store.close();
      store = new Store(db);
      save(freeze(8), 'old', 8);
      expect(last()?.contentHealth?.state).toBe('confirmed');
      expect(JSON.stringify(last())).not.toContain('signature');
      expect(targetedSoakReason(last(), BASE + 13 * MINUTE, BASE, false, false)).toBe(
        RECOVERY_SOAK_REASON,
      );
      expect(
        targetedSoakReason(last(), BASE + 13 * MINUTE, BASE + 9 * MINUTE, false, false),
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
