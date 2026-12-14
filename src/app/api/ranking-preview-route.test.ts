import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel, Stream } from '@/lib/dispatcharr';
import { DEAD, type ProbeResult } from '@/lib/probe';
import type { RankingSimulation } from '@/lib/ranking-simulator';
import { DEFAULT_WEIGHTS } from '@/lib/scoring';
import { Store } from '@/lib/store';

let dir: string;
let store: Store;
const rules = JSON.stringify({
  schema: 2,
  channels: [],
  groups: { 42: 'assigned' },
  group_patterns: [{ pattern: 'Sports*', mode: 'assigned' }],
});

function channel(id: number, name: string, streams: number[], groupId = 42): Channel {
  return { id, name, streams, groupId, isRadio: false, tvgId: String(id) };
}

function stream(id: number): Stream {
  return {
    id,
    name: `Feed ${id}`,
    url: 'http://unused.invalid',
    streamHash: `hash-${id}`,
    providerId: id % 2 === 0 ? 2 : 1,
    currentViewers: 0,
    groupId: null,
  };
}

const probe = (height: number, bitrateKbps: number): ProbeResult => ({
  ...DEAD,
  alive: true,
  width: height === 720 ? 1280 : 1920,
  height,
  videoCodec: 'h264',
  fps: 30,
  bitrateKbps,
  elapsedMs: 1,
  error: '',
});

function request(path: string, body: Record<string, unknown>) {
  return new Request(`http://podium${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'podium-ranking-preview-'));
  vi.stubEnv('PODIUM_DATA_DIR', dir);
  vi.stubEnv('PODIUM_RULES', join(dir, 'rules.json'));
  const channels = [
    channel(1, 'Affected', [1, 2]),
    channel(2, 'Unchanged', [3, 4]),
    channel(3, 'Unmeasured', [5, 6]),
    channel(4, 'Expired', [7, 8]),
    channel(5, 'Pattern only', [9, 10], 43),
  ];
  writeFileSync(join(dir, 'rules.json'), rules);
  writeFileSync(
    join(dir, 'catalogue.json'),
    JSON.stringify({
      fetchedAt: Date.now(),
      channels,
      groups: [
        { id: 42, name: 'Sports A' },
        { id: 43, name: 'Sports B' },
      ],
      streams: channels.flatMap((row) => row.streams.map(stream)),
      providers: [
        { id: 1, name: 'One' },
        { id: 2, name: 'Two' },
      ],
    }),
  );
  const path = join(dir, 'podium.db');
  store = new Store(path);
  store.setSettings({ PODIUM_MIN_BITRATE_KBPS: '500', PODIUM_LIVE_TTL_MS: '3600000' });
  for (const id of [1, 2, 3, 4, 5, 7, 8, 9, 10]) {
    const strong = [1, 3, 5, 7, 9].includes(id);
    store.put(id, `hash-${id}`, probe(id === 1 || id === 9 ? 720 : 1080, strong ? 12000 : 1000));
  }
  const db = new Database(path);
  db.prepare('UPDATE probe_cache SET probed_at = ? WHERE stream_id = 8').run(
    Date.now() - 7_200_000,
  );
  db.close();
});

afterEach(() => {
  store.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('lineup preview routes', () => {
  it('previews retaining the current primary without advancing cached evidence', async () => {
    store.put(3, 'hash-3', probe(1080, 6000));
    store.put(4, 'hash-4', probe(1080, 7400));
    const { POST } = await import('./ordering/route');
    const response = await POST(
      request('/api/ordering', {
        mode: 'quality',
        weights: DEFAULT_WEIGHTS,
        primaryRetention: { enabled: true, improvementPercent: 4, observations: 2 },
      }),
    );
    expect(response.status).toBe(200);
    const report = (await response.json()) as RankingSimulation;
    expect(report.channels.find((channel) => channel.id === 2)).toMatchObject({
      before: { order: [4, 3] },
      after: { order: [3, 4], primary: { reason: 'awaiting-observations', count: 0, required: 2 } },
      primaryChanged: true,
    });
    expect(store.primaryState(2)).toBeNull();
    expect(readFileSync(join(dir, 'rules.json'), 'utf8')).toBe(rules);
  });

  it('reports provider diversity as a backup-only change and explains the promotion', async () => {
    writeFileSync(
      join(dir, 'catalogue.json'),
      JSON.stringify({
        fetchedAt: Date.now(),
        channels: [channel(1, 'Diverse backups', [1, 3, 2])],
        streams: [1, 3, 2].map(stream),
        groups: [{ id: 42, name: 'Sports A' }],
        providers: [
          { id: 1, name: 'One' },
          { id: 2, name: 'Two' },
        ],
      }),
    );
    store.put(1, 'hash-1', probe(1080, 6200));
    store.put(3, 'hash-3', probe(1080, 6000));
    store.put(2, 'hash-2', probe(1080, 5800));
    const { POST } = await import('./ordering/route');
    const proposed = { mode: 'quality', weights: DEFAULT_WEIGHTS, failover: { slots: 2 } };
    const response = await POST(request('/api/ordering', proposed));
    expect(response.status).toBe(200);
    const report = (await response.json()) as RankingSimulation;
    expect(report.counts).toMatchObject({ primaryChanged: 0, lostFallback: 0, otherChanges: 1 });
    expect(report.channels).toMatchObject([
      {
        before: { order: [1, 3, 2] },
        after: { order: [1, 2, 3], failover: [{ promotedId: 2, displacedId: 3, toSlot: 2 }] },
      },
    ]);

    const shared = await POST(
      request('/api/ordering', {
        ...proposed,
        failover: { slots: 2, failureDomains: { 1: 'Relay', 2: ' relay ' } },
      }),
    );
    expect(shared.status).toBe(200);
    expect(((await shared.json()) as RankingSimulation).counts).toMatchObject({
      otherChanges: 0,
      unchanged: 1,
    });
    expect(readFileSync(join(dir, 'rules.json'), 'utf8')).toBe(rules);
  });

  it('compares saved and proposed rules over a mixed group without any writes or upstream calls', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const catalogue = readFileSync(join(dir, 'catalogue.json'), 'utf8');
    const history = store.probeHistory({ limit: 10 });
    const { POST } = await import('./groups/[groupId]/route');
    const response = await POST(request('/api/groups/42', { minResolution: '1080p' }), {
      params: Promise.resolve({ groupId: '42' }),
    });
    expect(response.status).toBe(200);
    const report = (await response.json()) as RankingSimulation;
    expect(report.counts).toEqual({
      channels: 4,
      primaryChanged: 1,
      lostFallback: 1,
      insufficientEvidence: 2,
      unchanged: 1,
      otherChanges: 0,
    });
    const changed = report.channels.find(({ id }) => id === 1);
    expect(changed).toMatchObject({
      before: { order: [1, 2], eligibleFallbacks: [2] },
      after: {
        order: [2, 1],
        eligibleFallbacks: [],
        ranking: { candidates: [{ streamId: 2 }, { streamId: 1, againstFirst: 'eligibility' }] },
      },
    });
    expect(report.channels.find(({ id }) => id === 3)?.after).toMatchObject({
      order: null,
      evidence: [{ streamId: 6, reason: 'missing-verdict' }],
    });
    expect(report.channels.find(({ id }) => id === 4)?.after).toMatchObject({
      order: null,
      evidence: [{ streamId: 8, reason: 'expired' }],
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, 'rules.json'), 'utf8')).toBe(rules);
    expect(readFileSync(join(dir, 'catalogue.json'), 'utf8')).toBe(catalogue);
    expect(store.probeHistory({ limit: 10 })).toEqual(history);
  });

  it('honors an explicit group rule over a proposed name pattern', async () => {
    const { POST } = await import('./group-patterns/route');
    const response = await POST(
      request('/api/group-patterns', {
        pattern: 'Sports*',
        mode: 'assigned',
        minResolution: '1080p',
      }),
    );
    const report = (await response.json()) as RankingSimulation;
    expect(response.status).toBe(200);
    expect(report.channels.filter((channel) => channel.primaryChanged).map(({ id }) => id)).toEqual(
      [5],
    );
    expect(readFileSync(join(dir, 'rules.json'), 'utf8')).toBe(rules);
  });

  it('does not reuse video verdicts for a proposed audio-only rule', async () => {
    const { POST } = await import('./groups/[groupId]/route');
    const response = await POST(request('/api/groups/42', { audioOnly: true }), {
      params: Promise.resolve({ groupId: '42' }),
    });
    expect(response.status).toBe(200);
    const report = (await response.json()) as RankingSimulation;
    expect(report.counts).toMatchObject({
      channels: 4,
      primaryChanged: 0,
      lostFallback: 0,
      insufficientEvidence: 4,
    });
    expect(report.channels.find(({ id }) => id === 1)).toMatchObject({
      before: { order: [1, 2] },
      after: {
        order: null,
        evidence: [
          { streamId: 1, reason: 'probe-mode' },
          { streamId: 2, reason: 'probe-mode' },
        ],
      },
    });
  });

  it('uses the proposed provider order and General settings without saving either', async () => {
    const ordering = await import('./ordering/route');
    const settings = await import('./settings/ranking-preview/route');
    const response = await ordering.POST(
      request('/api/ordering', {
        mode: 'provider',
        providerPreference: ['Two', 'One'],
      }),
    );
    expect(response.status).toBe(200);
    const report = (await response.json()) as RankingSimulation;
    expect(report.channels.find(({ id }) => id === 2)).toMatchObject({
      primaryChanged: true,
      after: {
        order: [4, 3],
        ranking: { candidates: [{ streamId: 4 }, { againstFirst: 'provider-order' }] },
      },
    });
    const floor = await settings.POST(
      request('/api/settings/ranking-preview', { PODIUM_MIN_BITRATE_KBPS: '2000' }),
    );
    expect(floor.status).toBe(200);
    expect(((await floor.json()) as RankingSimulation).counts.lostFallback).toBe(3);
    expect(store.settings().PODIUM_MIN_BITRATE_KBPS).toBe('500');
    expect(readFileSync(join(dir, 'rules.json'), 'utf8')).toBe(rules);
  });

  it('ranks around streams the catalogue flags stale or no longer carries', async () => {
    // The worker skips a stale or gone stream and keeps ranking the rest of the
    // channel; the preview must not blank the whole channel over one of them.
    const channels = [
      channel(1, 'Affected', [1, 2]),
      channel(2, 'Unchanged', [3, 4]),
      channel(3, 'Unmeasured', [5, 6]),
      channel(4, 'Expired', [7, 8]),
      channel(5, 'Pattern only', [9, 10], 43),
      channel(6, 'Stale carrier', [11, 12]),
      channel(7, 'Gone carrier', [13, 14]),
    ];
    writeFileSync(
      join(dir, 'catalogue.json'),
      JSON.stringify({
        fetchedAt: Date.now(),
        channels,
        groups: [
          { id: 42, name: 'Sports A' },
          { id: 43, name: 'Sports B' },
        ],
        streams: [
          ...channels.slice(0, 5).flatMap((row) => row.streams.map(stream)),
          stream(11),
          { ...stream(12), is_stale: true },
          stream(13),
          // Stream 14 is on channel 7 but gone from the catalogue.
        ],
        providers: [
          { id: 1, name: 'One' },
          { id: 2, name: 'Two' },
        ],
      }),
    );
    for (const id of [11, 12, 13]) store.put(id, `hash-${id}`, probe(1080, 12000));
    const { POST } = await import('./groups/[groupId]/route');
    const context = { params: Promise.resolve({ groupId: '42' }) };
    const response = await POST(request('/api/groups/42', { minResolution: '1080p' }), context);
    expect(response.status).toBe(200);
    const report = (await response.json()) as RankingSimulation;
    expect(report.counts).toEqual({
      channels: 6,
      primaryChanged: 1,
      lostFallback: 1,
      insufficientEvidence: 2,
      otherChanges: 0,
      unchanged: 3,
    });
    expect(report.channels.find(({ id }) => id === 6)).toBeUndefined();
    expect(report.channels.find(({ id }) => id === 7)).toBeUndefined();
    const measure = await POST(request('/api/groups/42', { measureOnly: true }), context);
    const measured = (await measure.json()) as RankingSimulation;
    expect(measured.channels.find(({ id }) => id === 6)).toMatchObject({
      insufficientEvidence: false,
      before: { status: 'ranked', order: [11, 12], evidence: [] },
      after: { status: 'measure-only', order: [11, 12], evidence: [] },
    });
  });

  it('does not count a known dropper as an eligible fallback', async () => {
    const db = new Database(join(dir, 'podium.db'));
    const now = Date.now();
    // Two failovers in ten minutes of watching: 12 drops an hour, past a
    // proposed limit of 5. The saved rules doc has no `maxDropsPerHour`, so the
    // stream is only unstable on the proposed side.
    const leg = db.prepare(
      `INSERT INTO stream_legs
         (stream_id, channel_key, channel_id, started_at, ended_at, watched_ms, stalled_ms, stalls, ended)
       VALUES (2, 'key', 1, ?, ?, 300000, 0, 0, 'failover')`,
    );
    leg.run(now - 600_000, now - 300_000);
    leg.run(now - 300_000, now);
    db.close();
    const { POST } = await import('./ordering/route');
    const response = await POST(request('/api/ordering', { weights: { maxDropsPerHour: 5 } }));
    expect(response.status).toBe(200);
    const report = (await response.json()) as RankingSimulation;
    expect(report.channels.find(({ id }) => id === 1)).toMatchObject({
      lostFallback: true,
      before: { order: [1, 2], eligibleFallbacks: [2] },
      after: {
        order: [1, 2],
        eligibleFallbacks: [],
        ranking: { candidates: [{ streamId: 1 }, { streamId: 2, unstable: true }] },
      },
    });
  });

  it('counts every channel an unscoped preview simulated, managed or not', async () => {
    // Channel 8's group has no policy and no rule: it is unmanaged on both
    // sides, and a lineup-wide preview must still count it rather than drop it
    // from the totals.
    const channels = [
      channel(1, 'Affected', [1, 2]),
      channel(2, 'Unchanged', [3, 4]),
      channel(3, 'Unmeasured', [5, 6]),
      channel(4, 'Expired', [7, 8]),
      channel(5, 'Pattern only', [9, 10], 43),
      channel(8, 'Unmanaged', [15], 44),
    ];
    writeFileSync(
      join(dir, 'catalogue.json'),
      JSON.stringify({
        fetchedAt: Date.now(),
        channels,
        groups: [
          { id: 42, name: 'Sports A' },
          { id: 43, name: 'Sports B' },
          { id: 44, name: 'News' },
        ],
        streams: channels.flatMap((row) => row.streams.map(stream)),
        providers: [
          { id: 1, name: 'One' },
          { id: 2, name: 'Two' },
        ],
      }),
    );
    const { POST } = await import('./settings/ranking-preview/route');
    const response = await POST(
      request('/api/settings/ranking-preview', { PODIUM_MIN_BITRATE_KBPS: '2000' }),
    );
    expect(response.status).toBe(200);
    const report = (await response.json()) as RankingSimulation;
    expect(report.counts).toEqual({
      channels: 6,
      primaryChanged: 0,
      lostFallback: 3,
      insufficientEvidence: 2,
      otherChanges: 0,
      unchanged: 1,
    });
    expect(report.channels.find(({ id }) => id === 8)).toBeUndefined();
  });
});
