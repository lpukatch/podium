/**
 * The soak phase, end to end through a real pass.
 *
 * Every bug the soak has shipped so far lived here, in the wiring between the
 * queue, the lanes and the ledger, where the pure helpers could not see it.
 * This drives `Runner.runOnce` against a stubbed Dispatcharr and a scripted
 * `soakStream`, so what is asserted is what a pass actually does: how many
 * soaks it runs at once, how long it rests between them, and what it writes
 * when an account starts closing connections as fast as it opens them.
 */

import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config';
import { type ProbeResult, parsePayload, type SoakResult } from './probe';
import { RulesSource } from './rules-source';
import { Runner } from './runner';
import { Store } from './store';

type SoakOptions = {
  audioTrack?: number;
  seconds?: number;
  minGapMs?: number;
  onConnect?: (at: number) => void;
  stop?: () => boolean;
};

/** What the scripted soak does, set per test. */
const script = vi.hoisted(() => ({
  run: async (_url: string, _options: SoakOptions): Promise<SoakResult> => ({
    legs: [],
    heldMs: 0,
    drops: 0,
    failedDials: 0,
    unreachable: false,
    stopped: false,
  }),
}));

vi.mock('./probe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./probe')>();
  return {
    ...actual,
    probe: async (): Promise<ProbeResult> => ({
      alive: true,
      width: 1920,
      height: 1080,
      fps: 30,
      bitrateKbps: 5000,
      videoCodec: 'h264',
      audioCodec: 'aac',
      pixelFormat: 'yuv420p',
      audioChannels: 2,
      channelLayout: 'stereo',
      audioBitrateKbps: 128,
      audioSampleRate: 48_000,
      elapsedMs: 100,
      error: '',
    }),
    soakStream: (url: string, options: SoakOptions) => script.run(url, options),
  };
});

const ACCOUNT = 7;
const STREAMS = [101, 102, 103, 104, 105, 106];

describe('the soak phase', () => {
  let dir: string;
  let store: Store;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-soak-phase-'));
    store = new Store(join(dir, 'podium.db'));
    const tmp = join(dir, 'rules.json.tmp');
    writeFileSync(tmp, JSON.stringify({ schema: 2, defaults: {}, channels: [] }), 'utf8');
    renameSync(tmp, join(dir, 'rules.json'));

    // One account selling five connections, nobody watching, six streams.
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const body = url.includes('/accounts/token/')
        ? { access: 'a', refresh: 'r' }
        : url.includes('/proxy/stats/')
          ? {
              live: { channels: [] },
              vod: { vod_connections: [] },
              catchup: { timeshift_sessions: [] },
            }
          : url.includes('/m3u/accounts/')
            ? {
                count: 1,
                next: null,
                results: [
                  {
                    id: ACCOUNT,
                    name: 'Provider B',
                    max_streams: 5,
                    profiles: [{ id: 70, name: 'Default', is_default: true, is_active: true }],
                  },
                ],
              }
            : url.includes('/channels/streams/')
              ? {
                  count: STREAMS.length,
                  next: null,
                  results: STREAMS.map((id) => ({
                    id,
                    name: `Stream ${id}`,
                    url: `http://provider.example/live/${id}.ts`,
                    m3u_account: ACCOUNT,
                    stream_hash: `h${id}`,
                  })),
                }
              : { count: 0, next: null, results: [] };
      return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      } as Response;
    }) as unknown as typeof fetch;

    store.queueSoaks(STREAMS.map((streamId) => ({ streamId })));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const runner = (env: Record<string, string>, log: (m: string) => void = () => {}) =>
    new Runner({
      log,
      config: () =>
        loadConfig({
          PODIUM_DATA_DIR: dir,
          DISPATCHARR_API_KEY: 'k',
          PODIUM_SOAK_SECONDS: '10',
          PODIUM_MIN_FREE_SLOTS: '0',
          ...env,
        }),
      store,
      rules: new RulesSource(join(dir, 'rules.json')),
    });

  const clean = (heldMs = 10_000): SoakResult => ({
    legs: [{ startedAt: Date.now(), heldMs, dropped: false, failedDial: false, error: '' }],
    heldMs,
    drops: 0,
    failedDials: 0,
    unreachable: false,
    stopped: false,
  });

  function windowAroundNow(): string {
    const hour = (offset: number) => {
      const date = new Date(Date.now() + offset * 60_000);
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    };
    return `${hour(-30)}-${hour(30)}`;
  }

  it('soaks a promoted primary first and screens backups for drops', async () => {
    store.clearSoaks();
    store.rememberReorder(1, 'channel-1', 'worker', [102, 101, 104], [101, 102, 104]);
    writeFileSync(
      join(dir, 'rules.json'),
      JSON.stringify({
        schema: 2,
        channels: [],
        groups: { 1: { mode: 'assigned', measure_only: true } },
      }),
    );
    const originalStub = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const results = url.includes('/channels/channels/')
        ? [
            { id: 1, name: 'Main', channel_group_id: 1, streams: [101, 102, 104] },
            { id: 2, name: 'Single', channel_group_id: 1, streams: [103] },
          ]
        : url.includes('/channels/groups/')
          ? [{ id: 1, name: 'Regular' }]
          : null;
      if (!results) return originalStub(input);
      return Response.json({ count: results.length, next: null, results });
    }) as typeof fetch;

    const sampled = new Map<number, number | undefined>();
    script.run = async (url, options) => {
      const id = Number(url.match(/\/(\d+)\.ts$/)?.[1]);
      sampled.set(id, options.seconds);
      if (id === 104) {
        const result = clean(10_000);
        return { ...result, drops: 1, legs: [{ ...result.legs[0]!, dropped: true }] };
      }
      return clean((options.seconds ?? 0) * 1_000);
    };
    await runner({
      PODIUM_SOAK_WINDOW: windowAroundNow(),
      PODIUM_SOAK_SECONDS: '60',
      PODIUM_SOAK_COOLDOWN_MS: '0',
      PODIUM_MAX_CONCURRENT_PROBES: '1',
    }).runOnce();

    expect([...sampled].filter(([id]) => id !== 104)).toEqual([
      [101, 60],
      [103, 60],
      [102, 45],
    ]);
    expect(sampled.get(104)).toBe(45);
    const results = store.soakResults([101, 102, 103, 104]);
    expect(results.get(101)?.diagnostics?.selection).toEqual({
      reason: 'Recently promoted primary',
      scheduledSeconds: 60,
    });
    expect(results.get(102)?.diagnostics?.selection).toEqual({
      reason: 'First backup',
      scheduledSeconds: 45,
    });
    expect(store.stabilityLegs(101)).toMatchObject([{ ended: 'gone', watchedMs: 60_000 }]);
    expect(store.stabilityLegs(102)).toEqual([]);
    expect(store.stabilityLegs(104)).toMatchObject([{ ended: 'dropped', watchedMs: 10_000 }]);
  });

  it('leaves a playback report queued when the provider is busy', async () => {
    store.clearSoaks();
    store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'buffering' });
    const originalStub = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      if (!String(input).includes('/proxy/stats/')) return originalStub(input);
      return Response.json({
        live: {
          count: 1,
          channels: [{ channel_id: 1, stream_id: 102, m3u_profile_id: 70, client_count: 1 }],
        },
      });
    }) as typeof fetch;
    const sample = vi.fn(async () => clean());
    script.run = sample;
    await runner({
      PODIUM_PAUSE_WHEN_WATCHING: 'false',
      PODIUM_PROBE_IDLE_PROVIDERS: 'false',
      PODIUM_MIN_FREE_SLOTS: '5',
      PODIUM_SOAK_COOLDOWN_MS: '0',
    }).runOnce();
    expect(sample).not.toHaveBeenCalled();
    expect(store.pendingSoaks()).toMatchObject([{ streamId: 101, source: 'diagnostic' }]);
    expect(store.playbackReports(1)).toMatchObject([{ status: 'queued' }]);
  });

  it('runs a report as a targeted diagnostic without writing ranking evidence', async () => {
    store.clearSoaks();
    store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'buffering' });
    script.run = async (_url, options) => {
      expect(options.seconds).toBe(240);
      expect(store.playbackReports(1)[0]?.status).toBe('running');
      return clean(42_000);
    };
    await runner({ PODIUM_SOAK_COOLDOWN_MS: '0' }).runOnce();
    expect(store.playbackReports(1)[0]).toMatchObject({
      status: 'complete',
      result: {
        heldMs: 42_000,
        diagnostics: { selection: { reason: 'Playback problem report', scheduledSeconds: 240 } },
      },
    });
    expect(store.stabilityLegs(101)).toEqual([]);
    expect(store.pendingSoaks()).toEqual([]);
    store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'buffering' });
    expect(store.playbackReports(1)).toMatchObject([{ status: 'complete', occurrences: 2 }]);
    expect(store.pendingSoaks()).toEqual([]);
  });

  it('samples the cached surround track when the stereo track has the same language', async () => {
    store.clearSoaks();
    store.queueSoaks([{ streamId: 101 }]);
    store.put(101, 'h101', {
      ...parsePayload({
        streams: [
          { codec_type: 'video', width: 1920, height: 1080 },
          { codec_type: 'audio', channels: 2, tags: { language: 'eng' } },
          { codec_type: 'audio', channels: 6, tags: { language: 'eng' } },
        ],
      }),
      elapsedMs: 100,
      error: '',
    });
    const sampled: Array<number | undefined> = [];
    script.run = async (_url, options) => {
      sampled.push(options.audioTrack);
      return clean();
    };
    await runner({ PODIUM_SOAK_COOLDOWN_MS: '0' }).runOnce();
    expect(sampled).toEqual([1]);
  });

  it('leaves a connection spare on the account', async () => {
    // Five connections, so four soaks at once. The account used to be run at
    // exactly its limit, which is where a provider's lingering count tips over.
    let running = 0;
    let peak = 0;
    script.run = async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 30));
      running--;
      return clean();
    };
    await runner({ PODIUM_SOAK_COOLDOWN_MS: '0' }).runOnce();
    expect(peak).toBe(4);
  });

  it('runs at the full limit when told to leave nothing spare', async () => {
    let running = 0;
    let peak = 0;
    script.run = async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 30));
      running--;
      return clean();
    };
    await runner({ PODIUM_SOAK_COOLDOWN_MS: '0', PODIUM_SOAK_SPARE_SLOTS: '0' }).runOnce();
    expect(peak).toBe(5);
  });

  it('rests before connecting, and hands the soak its cooldown', async () => {
    // Resting before rather than after also covers the first soak of a phase,
    // whose slot the probe lanes were using a moment earlier.
    const startedAt = Date.now();
    const gaps: number[] = [];
    const firstAt: number[] = [];
    script.run = async (_url, options) => {
      firstAt.push(Date.now() - startedAt);
      gaps.push(options.minGapMs ?? -1);
      return clean();
    };
    await runner({ PODIUM_SOAK_COOLDOWN_MS: '200' }).runOnce();
    expect(Math.min(...firstAt)).toBeGreaterThanOrEqual(200);
    expect(gaps.every((gap) => gap === 200)).toBe(true);
  });

  it('records genuine drops and spends the requests', async () => {
    // One soak at a time on this account, so no drop can coincide with another
    // soak connecting.
    script.run = async (_url, options) => {
      const at = Date.now();
      options.onConnect?.(at);
      return {
        legs: [{ startedAt: at, heldMs: 5_000, dropped: true, failedDial: false, error: 'eof' }],
        heldMs: 5_000,
        drops: 1,
        failedDials: 0,
        unreachable: false,
        stopped: false,
      };
    };
    await runner({ PODIUM_SOAK_COOLDOWN_MS: '0', PODIUM_SOAK_SPARE_SLOTS: '4' }).runOnce();
    const records = store.stabilityRecords();
    expect([...records.values()].reduce((sum, r) => sum + r.breaks, 0)).toBeGreaterThan(0);
    expect(store.pendingSoakCount().total).toBeLessThan(STREAMS.length);
    expect(store.soakResults(STREAMS).get(STREAMS[0]!)).toMatchObject({
      heldMs: 5_000,
      drops: 1,
      failedDials: 0,
      unreachable: false,
    });
  });

  it('keeps a soak queued when even one of its drops was the account making room', async () => {
    // Two soaks at once; only the second is cut off, just after the first
    // connects. Not enough to trip the account -- but that soak still was not
    // a measurement of its stream, so it must not be spent.
    let calls = 0;
    script.run = async (_url, options) => {
      const mine = ++calls;
      const at = Date.now();
      options.onConnect?.(at);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const dropped = mine === 2;
      return {
        legs: [{ startedAt: at, heldMs: Date.now() - at, dropped, failedDial: false, error: '' }],
        heldMs: Date.now() - at,
        drops: dropped ? 1 : 0,
        failedDials: 0,
        unreachable: false,
        stopped: false,
      };
    };
    await runner({ PODIUM_SOAK_COOLDOWN_MS: '0', PODIUM_SOAK_SPARE_SLOTS: '3' }).runOnce();
    // The cut-off soak's stream is still waiting; nothing was charged to it.
    expect(store.pendingSoaks().map((row) => row.streamId)).toContain(STREAMS[1]);
    expect([...store.stabilityRecords().values()].every((r) => r.breaks === 0)).toBe(true);
  });

  it('stops soaking an account that closes soaks as fast as they open', async () => {
    // The Provider B signature: each soak is dropped moments after another
    // soak on the same account connects. None of it is evidence about the
    // streams, so nothing is written, the requests stay queued, and the
    // operator is told.
    const lines: string[] = [];
    script.run = async (_url, options) => {
      const at = Date.now();
      options.onConnect?.(at);
      // Long enough for the other soaks in flight to have connected too.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return {
        legs: [
          { startedAt: at, heldMs: Date.now() - at, dropped: true, failedDial: false, error: '' },
        ],
        heldMs: Date.now() - at,
        drops: 1,
        failedDials: 0,
        unreachable: false,
        stopped: options.stop?.() ?? false,
      };
    };
    await runner({ PODIUM_SOAK_COOLDOWN_MS: '0' }, (m) => lines.push(m)).runOnce();

    expect(store.stabilityLegs()).toEqual([]);
    expect(store.pendingSoakCount().total).toBe(STREAMS.length);
    expect(store.soakResults(STREAMS)).toEqual(new Map());
    expect(lines.join('\n')).toContain('soaks are being closed as fast as new ones open');
  });

  it('holds event streams out of automatic and requested soaks until their live kickoff', async () => {
    store.clearSoaks(STREAMS);
    store.queueSoaks([{ streamId: 103, channelId: 2 }]);
    writeFileSync(
      join(dir, 'rules.json'),
      JSON.stringify({
        schema: 2,
        defaults: {},
        channels: [],
        groups: { 1: { mode: 'assigned' } },
        group_patterns: [{ pattern: 'MLB | Auto', mode: 'after_epg_start', measure_only: true }],
      }),
    );
    const originalStub = globalThis.fetch;
    let live = false;
    let kickoffMinutesAgo = 0;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const page = (results: unknown[]) => ({ count: results.length, next: null, results });
      let body: unknown;
      if (url.includes('/channels/channels/')) {
        body = page([
          { id: 1, name: 'Regular', channel_group_id: 1, streams: [101] },
          {
            id: 2,
            name: 'MLB | Red Sox @ Yankees',
            channel_group_id: 2,
            tvg_id: 'game',
            streams: [102, 103],
          },
        ]);
      } else if (url.includes('/channels/groups/')) {
        body = page([
          { id: 1, name: 'Regular' },
          { id: 2, name: 'MLB | Auto' },
        ]);
      } else if (url.includes('/epg/grid/')) {
        const now = Date.now();
        body = {
          data: [
            {
              id: 1,
              tvg_id: 'game',
              start_time: new Date(now - (live ? kickoffMinutesAgo : 10) * 60_000).toISOString(),
              end_time: new Date(now + 60 * 60_000).toISOString(),
              title: live ? 'Game' : 'Coming up: Game',
              is_live: live,
            },
          ],
        };
      } else {
        return originalStub(input);
      }
      return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      } as Response;
    }) as typeof fetch;

    const env = {
      PODIUM_SOAK_WINDOW: windowAroundNow(),
      PODIUM_SOAK_COOLDOWN_MS: '0',
    };
    const soaked: number[] = [];
    script.run = async (url) => {
      soaked.push(Number(url.match(/\/(\d+)\.ts$/)?.[1]));
      return clean();
    };

    const firstSummary = await runner(env).runOnce();
    expect(soaked).toEqual([101]);
    expect(store.pendingSoaks().map((row) => row.streamId)).toEqual([103]);
    expect(store.soakResults([102, 103]).size).toBe(0);
    // Stream 103 is held back by after_epg_start, so it cannot be started until
    // kickoff and must not count toward soakBacklog.
    expect(firstSummary.soakBacklog).toBe(0);

    live = true;
    const secondSummary = await runner(env).runOnce();
    expect(soaked).toEqual([101]);
    expect(store.pendingSoaks().map((row) => row.streamId)).toEqual([103]);
    expect(secondSummary.soakBacklog).toBe(0);

    kickoffMinutesAgo = 10;
    await runner(env).runOnce();
    expect(soaked).toEqual(expect.arrayContaining([101, 102, 103]));
    expect(store.pendingSoaks()).toEqual([]);
    expect(store.soakResults([102, 103]).size).toBe(2);
  });

  it('clears soak progress fields at the start of a subsequent run', async () => {
    script.run = async (_url, options) => {
      const at = Date.now();
      options.onConnect?.(at);
      return {
        legs: [{ startedAt: at, heldMs: 5_000, dropped: true, failedDial: false, error: 'eof' }],
        heldMs: 5_000,
        drops: 1,
        failedDials: 0,
        unreachable: false,
        stopped: false,
      };
    };
    const instance = runner({ PODIUM_SOAK_COOLDOWN_MS: '0' });
    await instance.runOnce();
    const { soaked, soakVideo } = store.getProgress();
    expect(soaked).toBeGreaterThan(0);
    expect(soakVideo).toEqual({ incomplete: soaked, checked: 0, suspected: 0 });

    // Once the queue is empty, the next pass does not enter the soak phase and
    // must not carry the previous pass's soak counters in progress.
    store.clearSoaks();
    await instance.runOnce();
    const after = store.getProgress();
    expect(after.soaked).toBeUndefined();
    expect(after.soakTotal).toBeUndefined();
    expect(after.soakDrops).toBeUndefined();
    expect(after.soakVideo).toBeUndefined();
  });
});
