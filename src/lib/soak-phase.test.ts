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

import Database from 'better-sqlite3';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config';
import { type ProbeResult, parsePayload, type SoakResult, type soakStream } from './probe';
import { INCIDENT_WINDOW_MS } from './provider-incidents';
import { reorderChannelKey } from './reorder-history';
import { RulesSource } from './rules-source';
import { Runner } from './runner';
import { SOAK_BASELINE_HOUR_MS, SOAK_BASELINE_HOURS, SoakBaseline } from './soak-baseline';
import { CONFIRMATION_SOAK_REASON, RECOVERY_SOAK_REASON } from './soak-plan';
import { emptySoakVideoCoverage, type SoakVideoCoverage } from './soak-visual';
import { Store } from './store';

type SoakOptions = NonNullable<Parameters<typeof soakStream>[1]>;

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

  it('defers regular probes on a rate-limited route, then resumes one job at a time', async () => {
    store.clearSoaks();
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ groups: { 1: 'assigned' } }));
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (new URL(String(input)).pathname !== '/api/channels/channels/') return fetch(input, init);
      return Response.json({
        count: 1,
        next: null,
        results: [{ id: 1, name: 'Linear', channel_group_id: 1, streams: STREAMS, uuid: 'linear' }],
      });
    };
    const started = Date.now();
    const minute = 60_000;
    const source = reorderChannelKey('http://dispatcharr:9191', undefined);
    for (const streamId of STREAMS) {
      const route = {
        providerId: ACCOUNT,
        profileId: 0,
        route: 'direct_probe',
        streamId,
        channelId: streamId,
      } as const;
      store.recordProviderObservation(source, {
        ...route,
        at: started - 2 * INCIDENT_WINDOW_MS,
        outcome: 'playable',
      });
      store.recordProviderObservation(source, {
        ...route,
        at: started,
        outcome: 'rate_limited',
      });
    }

    const clock = vi.spyOn(Date, 'now').mockReturnValue(started + minute);
    try {
      const worker = runner({ PODIUM_DRY_RUN: 'true' });
      expect(await worker.runOnce()).toMatchObject({
        backlog: STREAMS.length,
        probed: 0,
        deferred: STREAMS.length,
        nextEligibleAt: started + 5 * minute,
      });
      clock.mockReturnValue(started + 5 * minute);
      expect(await worker.runOnce()).toMatchObject({
        probed: 1,
        deferred: STREAMS.length - 1,
      });
      clock.mockReturnValue(started + 6 * minute);
      // The recovery probe re-rate-limited the route, so nothing else may run
      // until the new retry. That pass used to re-fetch the whole stream
      // catalogue to learn the same deferral again; it now reads the retry
      // back from the stored incidents, pauses, and carries the wake forward.
      expect(await worker.runOnce()).toMatchObject({
        paused: true,
        probed: 1,
        deferred: STREAMS.length - 1,
        nextEligibleAt: started + 10 * minute,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('pauses an idle pass between rate-limited retries instead of crawling', async () => {
    // The deferral above is the scheduling half. This is its cost: between
    // retries there is no work a pass could run, and with nobody watching --
    // which is when the overnight sweep meets the rate limit -- every lane is
    // free, so the deferral is the incident pacing and nothing else. The pass
    // must then hold the stream catalogue it already has until
    // `nextEligibleAt` rather than re-fetching streams, EPG and groups every
    // tick to defer the same streams again. The channel listing still runs --
    // that is the read that notices deletions -- and the activity read stays,
    // so a viewer arriving still replans within one tick.
    store.clearSoaks();
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ groups: { 1: 'assigned' } }));
    const fetch = globalThis.fetch;
    const crawls: string[] = [];
    const listings: string[] = [];
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/channels/channels/') {
        listings.push(path);
        return Response.json({
          count: 1,
          next: null,
          results: [
            { id: 1, name: 'Linear', channel_group_id: 1, streams: STREAMS, uuid: 'linear' },
          ],
        });
      }
      if (path === '/api/channels/streams/') crawls.push(path);
      return fetch(input, init);
    };
    const started = Date.now();
    const minute = 60_000;
    const source = reorderChannelKey('http://dispatcharr:9191', undefined);
    for (const streamId of STREAMS) {
      const route = {
        providerId: ACCOUNT,
        profileId: 0,
        route: 'direct_probe',
        streamId,
        channelId: streamId,
      } as const;
      store.recordProviderObservation(source, {
        ...route,
        at: started - 2 * INCIDENT_WINDOW_MS,
        outcome: 'playable',
      });
      store.recordProviderObservation(source, {
        ...route,
        at: started,
        outcome: 'rate_limited',
      });
    }

    const clock = vi.spyOn(Date, 'now').mockReturnValue(started + minute);
    try {
      const worker = runner({ PODIUM_DRY_RUN: 'true' });
      const first = await worker.runOnce();
      expect(first.paused).toBe(false);
      expect(first).toMatchObject({
        probed: 0,
        deferred: STREAMS.length,
        nextEligibleAt: started + 5 * minute,
      });
      const streamsBefore = crawls.length;
      const runsBefore = store.recentRuns().length;

      // Still idle, still before the retry: the pause holds, the stream
      // catalogue is not re-fetched, no run row is written, and the deferred
      // count and retry time stand.
      const second = await worker.runOnce();
      expect(second.paused).toBe(true);
      expect(second.deferred).toBe(STREAMS.length);
      expect(second.nextEligibleAt).toBe(started + 5 * minute);
      expect(crawls).toHaveLength(streamsBefore);
      expect(listings).toHaveLength(2);
      expect(store.recentRuns()).toHaveLength(runsBefore);

      // The retry time ends the pause on schedule: the recovery probe runs,
      // and that pass pays the catalogue it needed.
      clock.mockReturnValue(started + 5 * minute);
      const third = await worker.runOnce();
      expect(third.paused).toBe(false);
      expect(third.probed).toBe(1);
      expect(crawls.length).toBeGreaterThan(streamsBefore);
    } finally {
      clock.mockRestore();
      globalThis.fetch = fetch;
    }
  });

  it('runs a past-due recovery probe instead of pausing on the expired retry', async () => {
    // Carrying the earliest incident retry into the pause only works while it
    // is still ahead of the clock. Once the loop has missed past it, the retry
    // is not a wake, it is work due now: pausing on it recorded an eligible
    // time in the past, idled a tick, and only then ran the recovery slot
    // planning would have spent immediately.
    store.clearSoaks();
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ groups: { 1: 'assigned' } }));
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (new URL(String(input)).pathname !== '/api/channels/channels/') return fetch(input, init);
      return Response.json({
        count: 1,
        next: null,
        results: [{ id: 1, name: 'Linear', channel_group_id: 1, streams: STREAMS, uuid: 'linear' }],
      });
    };
    const started = Date.now();
    const minute = 60_000;
    const source = reorderChannelKey('http://dispatcharr:9191', undefined);
    for (const streamId of STREAMS) {
      const route = {
        providerId: ACCOUNT,
        profileId: 0,
        route: 'direct_probe',
        streamId,
        channelId: streamId,
      } as const;
      store.recordProviderObservation(source, {
        ...route,
        at: started - 2 * INCIDENT_WINDOW_MS,
        outcome: 'playable',
      });
      store.recordProviderObservation(source, {
        ...route,
        at: started,
        outcome: 'rate_limited',
      });
    }

    const clock = vi.spyOn(Date, 'now').mockReturnValue(started + minute);
    try {
      const worker = runner({ PODIUM_DRY_RUN: 'true' });
      expect(await worker.runOnce()).toMatchObject({
        probed: 0,
        deferred: STREAMS.length,
        nextEligibleAt: started + 5 * minute,
      });

      // The retry time ends the first pause: the recovery slot is spent here.
      clock.mockReturnValue(started + 5 * minute);
      expect(await worker.runOnce()).toMatchObject({
        probed: 1,
        deferred: STREAMS.length - 1,
      });

      // Now the loop skips the whole recovery window. The stored incident's
      // retry sits behind the clock, so the pass must run and probe -- not
      // pause on the expired time.
      clock.mockReturnValue(started + 11 * minute);
      const late = await worker.runOnce();
      expect(late.paused).toBe(false);
      expect(late.probed).toBe(1);
    } finally {
      clock.mockRestore();
      globalThis.fetch = fetch;
    }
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

  it('counts distinct event coverage across passes and expires old hours', () => {
    const now = Date.now();
    const first = new SoakBaseline();
    first.programme('programme-a', 'attempted');
    first.programme('programme-b', 'eligible');
    first.add('event', 'attempted');
    first.add('routine', 'passes', 2);
    first.add('routine', 'available_memory_bytes', 3000);
    store.recordSoakBaseline(now, first, 'source');

    const later = now + SOAK_BASELINE_HOUR_MS;
    const second = new SoakBaseline();
    second.programme('programme-a', 'eligible');
    second.programme('programme-b', 'adequate');
    second.add('event', 'attempted');
    second.add('routine', 'passes');
    second.add('routine', 'available_memory_bytes', 3000);
    store.recordSoakBaseline(later, second, 'source');
    expect(store.soakBaseline(later)).toEqual(
      expect.arrayContaining([
        { measure: 'event:eligible_programmes', value: 2 },
        { measure: 'event:attempted_programmes', value: 2 },
        { measure: 'event:adequate_programmes', value: 1 },
        { measure: 'event:attempted', value: 2 },
        { measure: 'routine:mean_available_memory_bytes', value: 2000 },
      ]),
    );
    expect(store.soakBaseline(later + SOAK_BASELINE_HOURS * SOAK_BASELINE_HOUR_MS)).toEqual([
      { measure: 'event:eligible_programmes', value: 0 },
      { measure: 'event:attempted_programmes', value: 0 },
      { measure: 'event:adequate_programmes', value: 0 },
    ]);
  });

  it('retains bulk work on a partial listing and retires removed work without dialing it', async () => {
    store.clearSoaks();
    store.queueSoaks([{ streamId: 150, streamHash: 'old' }], 'now');
    store.queueSoaks([{ streamId: STREAMS[0]! }]);
    const snapshot = globalThis.fetch;
    let complete = false;
    globalThis.fetch = async (input, init) => {
      const response = await snapshot(input, init);
      if (complete || !String(input).includes('/channels/streams/')) return response;
      const body = await response.json();
      return Response.json({ ...body, count: body.count + 1 });
    };
    const dial = vi.fn(async () => clean());
    script.run = dial;
    const worker = runner({ PODIUM_SOAK_COOLDOWN_MS: '0' });
    await worker.runOnce();
    expect(dial).toHaveBeenCalledTimes(1);
    expect(store.pendingSoaks().map((row) => row.streamId)).toEqual([150]);
    expect(store.getProgress().soakHolds).toMatchObject({ runnable: 0, total: 1, retired: 0 });

    complete = true;
    await worker.runOnce();
    expect(dial).toHaveBeenCalledTimes(1);
    expect(store.pendingSoakCount().total).toBe(0);
    expect(store.getProgress().soakHolds).toMatchObject({ runnable: 0, total: 0, retired: 1 });
    expect(store.soakResults([150]).size).toBe(0);
  });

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
        const start = Date.now();
        options.onConnect?.(start);
        options.onDisconnect?.(10_000);
        options.onConnect?.(start + 20_000, 'drop');
        options.onDisconnect?.(25_000);
        const result = clean(10_000);
        return {
          ...result,
          drops: 1,
          failedDials: 1,
          unreachable: true,
          diagnostics: { accessDeniedStatus: 403 },
          legs: [
            { ...result.legs[0]!, dropped: true },
            {
              startedAt: start + 20_000,
              heldMs: 25_000,
              dropped: false,
              failedDial: true,
              error: '',
            },
          ],
        };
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
    expect(store.soakBaseline(Date.now())).toEqual(
      expect.arrayContaining([
        { measure: 'routine:attempted', value: 1 },
        { measure: 'routine:opens', value: 2 },
        { measure: 'routine:reopens', value: 1 },
        { measure: 'routine:reopens_after_drop', value: 1 },
        { measure: 'routine:failed_dials', value: 1 },
        { measure: 'routine:access_denied', value: 1 },
        { measure: 'routine:drops', value: 1 },
        { measure: 'routine:connection_ms', value: 35_000 },
      ]),
    );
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

  it('reports that a channel pause left a diagnostic queued', async () => {
    store.clearSoaks();
    store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'buffering' });
    store.setChannelPause(1, Date.now() + 60_000);
    const sample = vi.fn(async () => clean());
    script.run = sample;
    const log = vi.fn();
    await runner({ PODIUM_SOAK_COOLDOWN_MS: '0' }, log).runOnce();

    expect(sample).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('Soak checks deferred for paused channel #1.');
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
    expect(store.stabilityLegs(STREAMS[1]!)).toEqual([]);
    // The suspect drop stays out of the baseline aggregate: the finished soak
    // records zero drops, and the cut-off soak adds nothing at all.
    const baseline = store.soakBaseline(Date.now());
    expect(baseline).toEqual(expect.arrayContaining([{ measure: 'routine:drops', value: 0 }]));
    expect(baseline.some(({ measure, value }) => measure === 'routine:drops' && value > 0)).toBe(
      false,
    );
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

  it('checks shared streams in eligible contexts and reports the gate on other requests', async () => {
    store.clearSoaks();
    writeFileSync(
      join(dir, 'rules.json'),
      JSON.stringify({
        schema: 2,
        channels: [],
        groups: {
          1: { mode: 'assigned' },
          2: { mode: 'after_epg_start', grace_minutes: 0, window_minutes: 30, measure_only: true },
        },
      }),
    );
    const now = Date.now();
    const channels = [
      { id: 1, channel_group_id: 1, streams: [101] },
      { id: 2, channel_group_id: 2, tvg_id: 'live', streams: [102, 101] },
      { id: 3, channel_group_id: 2, tvg_id: 'future', streams: [101, 102, 103] },
      { id: 4, channel_group_id: 2, tvg_id: 'missing', streams: [104] },
      { id: 5, channel_group_id: 2, tvg_id: 'expired', streams: [105] },
    ].map((channel) => ({ ...channel, name: `Channel ${channel.id}` }));
    const epg = (tvgId: string, offset: number) => ({
      tvg_id: tvgId,
      start_time: new Date(now + offset * 60_000).toISOString(),
      end_time: new Date(now + (offset + 120) * 60_000).toISOString(),
      is_live: true,
    });
    const originalStub = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/channels/channels/'))
        return Response.json({ count: channels.length, next: null, results: channels });
      if (url.includes('/epg/grid/'))
        return Response.json({ data: [epg('live', -5), epg('future', 20), epg('expired', -60)] });
      return originalStub(input);
    }) as typeof fetch;
    store.queueSoaks([
      { streamId: 101, channelId: 1, seconds: 135 },
      { streamId: 103 },
      { streamId: 104 },
      { streamId: 105 },
    ]);
    store.reportPlayback({ channelId: 3, streamId: 102, symptom: 'buffering' });
    store.reportPlayback({ channelId: 2, streamId: 102, symptom: 'looping' });
    const sample = vi.fn(async (_url: string, _options: SoakOptions) => clean());
    script.run = sample;
    const env = { PODIUM_SOAK_COOLDOWN_MS: '0', PODIUM_LANE_STAGGER_MS: '0' };

    const summary = await runner(env).runOnce();
    expect(sample).toHaveBeenCalledTimes(2);
    expect(sample).toHaveBeenCalledWith(
      expect.stringMatching(/\/101\.ts$/),
      expect.objectContaining({ seconds: 135 }),
    );
    expect(sample).toHaveBeenCalledWith(
      expect.stringMatching(/\/102\.ts$/),
      expect.objectContaining({ seconds: 240 }),
    );
    expect(store.playbackReports(2)[0]?.status).toBe('complete');
    expect(store.playbackReports(3)[0]?.status).toBe('queued');
    expect(summary.soakBacklog).toBe(0);
    expect(store.getProgress().soakHolds).toMatchObject({
      total: 4,
      requests: expect.arrayContaining([
        { streamId: 102, reason: 'no EPG data', retryAt: now + 20 * 60_000 },
        { streamId: 103, reason: 'no EPG data', retryAt: now + 20 * 60_000 },
        expect.objectContaining({
          streamId: 104,
          reason: 'no EPG data',
          retryAt: expect.any(Number),
        }),
        expect.objectContaining({ streamId: 105, reason: 'event window passed' }),
      ]),
    });

    // A night sweep may use the live attachment, but must not plan work from
    // the future row or schedule another check for that identity in this pass.
    store.clearSoaks();
    sample.mockClear();
    await runner({
      ...env,
      PODIUM_SOAK_WINDOW: windowAroundNow(),
      PODIUM_SOAK_MAX_AGE_MS: '0',
    }).runOnce();
    const dialed = sample.mock.calls.map(([url]) => url);
    expect(dialed.sort()).toEqual([
      'http://provider.example/live/101.ts',
      'http://provider.example/live/102.ts',
    ]);
  });

  it('checks one actual live primary outside soak hours only when enabled, even when shared', async () => {
    store.clearSoaks();
    writeFileSync(
      join(dir, 'rules.json'),
      JSON.stringify({
        schema: 2,
        channels: [],
        groups: { 1: { mode: 'assigned', measure_only: true } },
      }),
    );
    const originalStub = globalThis.fetch;
    const kickoff = Date.now() - 7 * 60_000;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/channels/channels/')) {
        return Response.json({
          count: 2,
          next: null,
          results: [
            { id: 1, name: 'Main', channel_group_id: 1, tvg_id: 'game', streams: [102, 101] },
            { id: 2, name: 'Shared', channel_group_id: 1, tvg_id: 'game', streams: [102, 103] },
          ],
        });
      }
      if (url.includes('/epg/grid/')) {
        return Response.json({
          data: [
            {
              tvg_id: 'game',
              start_time: new Date(kickoff).toISOString(),
              end_time: new Date(kickoff + 90 * 60_000).toISOString(),
              is_live: true,
            },
          ],
        });
      }
      return originalStub(input);
    }) as typeof fetch;

    const coverage: SoakVideoCoverage = {
      sampledSeconds: 126,
      usableFrames: 127,
      longestWindowSeconds: 126,
      maxTestedPeriodSeconds: 60,
    };
    // A recent screening check before kickoff says nothing about the live event.
    vi.setSystemTime(kickoff - 60_000);
    store.recordSoakResult(
      102,
      {
        ...clean(45_000),
        diagnostics: {
          videoCoverage: { ...coverage, maxTestedPeriodSeconds: 22 },
        },
      },
      'h102',
    );
    vi.setSystemTime(kickoff + 7 * 60_000);
    try {
      const sample = vi.fn(async (_url: string, options: SoakOptions) => ({
        ...clean((options.seconds ?? 0) * 1000),
        diagnostics: { videoCoverage: coverage },
      }));
      script.run = sample;
      const env = { PODIUM_SOAK_COOLDOWN_MS: '0' };
      await runner(env).runOnce();
      expect(sample).not.toHaveBeenCalled();
      expect(store.getProgress().soakDeferred).toContain('outside the soak window');

      const enabled = { ...env, PODIUM_SOAK_EVENT_CHECKS: 'true' };
      script.run = async () => ({ ...clean(1_000), stopped: true });
      await runner(enabled).runOnce();
      expect(store.soakResults([102]).get(102)?.completedAt).toBeLessThan(kickoff);

      store.queueSoaks([{ streamId: 101 }]);
      const manualStarted = Promise.withResolvers<void>();
      script.run = async (url, options) => {
        if (url.endsWith('/101.ts')) manualStarted.resolve();
        if (url.endsWith('/102.ts')) await manualStarted.promise;
        return sample(url, options);
      };
      await runner({ ...enabled, PODIUM_LANE_STAGGER_MS: '0' }).runOnce();
      expect(sample).toHaveBeenCalledWith(
        expect.stringMatching(/\/102\.ts$/),
        expect.objectContaining({
          seconds: 240,
          sampleVideo: expect.objectContaining({ height: 1080 }),
        }),
      );
      expect(sample).toHaveBeenCalledWith(
        expect.stringMatching(/\/101\.ts$/),
        expect.objectContaining({ sampleVideo: false, audioTrack: undefined }),
      );
      expect(store.soakResults([101]).get(101)?.diagnostics?.videoCoverage?.reason).toBe(
        'sampler_reserved',
      );
      expect(store.soakResults([102]).get(102)).toMatchObject({
        heldMs: 240_000,
        diagnostics: { selection: { reason: 'Live event video check', scheduledSeconds: 240 } },
      });
      for (const minute of [9, 15]) {
        const end = kickoff + minute * 60_000;
        vi.setSystemTime(end);
        store.recordSoakResult(
          102,
          {
            ...clean(240_000),
            diagnostics: { videoCoverage: coverage, visual: { kind: 'freeze', seconds: 39 } },
            contentObservation: {
              id: `freeze-${minute}`,
              startedAt: end - 240_000,
              endedAt: end,
              coverage,
              reconnected: false,
              candidates: {
                freeze: {
                  seconds: 39,
                  windowSeconds: 126,
                  signature: { rows: Array(8).fill(0), brightness: 85 },
                },
              },
            },
          },
          'h102',
        );
      }
      vi.setSystemTime(kickoff + 20 * 60_000);
      expect(store.soakResults([102]).get(102)?.contentHealth?.state).toBe('confirmed');
      script.run = sample;
      await runner(enabled).runOnce();
      expect(sample).toHaveBeenCalledTimes(3);
      expect(sample.mock.calls[2]?.[0]).toMatch(/\/103\.ts$/);

      // After screening ends, only the pending fault can pull the worker's wake forward.
      vi.setSystemTime(kickoff + 31 * 60_000);
      const followUp = await runner(enabled).runOnce();
      expect(followUp.nextEligibleAt).toBe(kickoff + 31 * 60_000);
      expect(sample.mock.calls[3]?.[0]).toMatch(/\/102\.ts$/);
      vi.setSystemTime(kickoff + 46 * 60_000);
      const expired = await runner(enabled).runOnce();
      expect(expired.nextEligibleAt).toBeNull();
      expect(sample).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('requeues a promoted check that ran while the sampler was reserved', async () => {
    store.clearSoaks();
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
      if (url.includes('/channels/channels/')) {
        return Response.json({
          count: 1,
          next: null,
          results: [{ id: 1, name: 'Main', channel_group_id: 1, streams: [101, 102] }],
        });
      }
      return originalStub(input);
    }) as typeof fetch;
    try {
      // A recent verdict is what tells the pass these streams have video worth
      // sampling; without it nothing is reserved and nothing is denied.
      const probed = {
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
      } as ProbeResult;
      store.put(101, 'h101', probed);
      store.put(102, 'h102', probed);
      // 102's reported loop holds the serial lane, and the sampler with it.
      store.reportPlayback({ channelId: 1, streamId: 102, symptom: 'looping' });
      // 101 was pressed now first, and the viewer's looping report arrived
      // after: the diagnostic merges into the pressed row, which keeps its
      // 'now' source -- no reported-loop flag, no serial lane -- while the
      // report rides on it.
      store.queueSoaks([{ streamId: 101, streamHash: 'h101' }], 'now');
      store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'looping' });
      const promoted = store.pendingSoaks().find(({ streamId }) => streamId === 101);
      expect(promoted).toMatchObject({ streamId: 101, source: 'now', pendingReport: true });
      expect(promoted?.reportedLoop).toBeUndefined();

      const dial = vi.fn(async (_url: string, options: SoakOptions) => {
        options.onConnect?.(Date.now());
        options.onDisconnect?.((options.seconds ?? 0) * 1000);
        return clean((options.seconds ?? 0) * 1000);
      });
      script.run = dial;
      await runner({ PODIUM_SOAK_COOLDOWN_MS: '0', PODIUM_LANE_STAGGER_MS: '0' }).runOnce();

      // Both ran, but the promoted row ran alongside the serial lane with no
      // video sampled -- so it stays queued and the report stays open rather
      // than being closed by a soak that never watched.
      expect(dial.mock.calls.map(([url]) => url).sort()).toEqual([
        'http://provider.example/live/101.ts',
        'http://provider.example/live/102.ts',
      ]);
      expect(store.soakResults([101]).get(101)?.diagnostics?.videoCoverage?.reason).toBe(
        'sampler_reserved',
      );
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 102)).toMatchObject({
        status: 'complete',
      });
      const held = store.playbackReports(1).find(({ streamId }) => streamId === 101);
      expect(held?.result).toBeUndefined();
      expect(store.pendingSoaks().map(({ streamId, source }) => ({ streamId, source }))).toEqual([
        { streamId: 101, source: 'now' },
      ]);

      // The next pass has the sampler to itself: the row spends, and the
      // report resolves from a soak that sampled video.
      await runner({ PODIUM_SOAK_COOLDOWN_MS: '0', PODIUM_LANE_STAGGER_MS: '0' }).runOnce();
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 101)).toMatchObject({
        status: 'complete',
      });
      expect(store.pendingSoaks()).toEqual([]);
    } finally {
      globalThis.fetch = originalStub;
    }
  });

  it('holds a reported check that lost the sampler to a concurrent soak', async () => {
    store.clearSoaks();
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
      if (url.includes('/channels/channels/')) {
        return Response.json({
          count: 1,
          next: null,
          results: [{ id: 1, name: 'Main', channel_group_id: 1, streams: [101, 102] }],
        });
      }
      return originalStub(input);
    }) as typeof fetch;
    try {
      const probed = {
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
      } as ProbeResult;
      store.put(101, 'h101', probed);
      store.put(102, 'h102', probed);
      // No serial lane here: two ordinary urgent rows, and the viewer's
      // looping report arrives after the press, riding on 101's row. On a
      // baseline run only the first soak to its leg gets the sampler; the
      // rest come back sampler_busy for the whole leg.
      store.queueSoaks(
        [
          { streamId: 101, streamHash: 'h101' },
          { streamId: 102, streamHash: 'h102' },
        ],
        'now',
      );
      store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'looping' });
      const reported = store.pendingSoaks().find(({ streamId }) => streamId === 101);
      expect(reported).toMatchObject({ streamId: 101, source: 'now', pendingReport: true });

      let busy = true;
      const dial = vi.fn(async (url: string, options: SoakOptions) => {
        options.onConnect?.(Date.now());
        options.onDisconnect?.((options.seconds ?? 0) * 1000);
        const result = clean((options.seconds ?? 0) * 1000);
        if (busy && url.endsWith('/101.ts')) {
          return {
            ...result,
            diagnostics: { videoCoverage: emptySoakVideoCoverage('sampler_busy') },
          };
        }
        return result;
      });
      script.run = dial;
      await runner({ PODIUM_SOAK_COOLDOWN_MS: '0', PODIUM_LANE_STAGGER_MS: '0' }).runOnce();

      // 102 spent; 101 ran with no video sampled, so it stays queued and the
      // report stays open.
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 101)).toMatchObject({
        result: undefined,
      });
      expect(store.pendingSoaks().map(({ streamId, source }) => ({ streamId, source }))).toEqual([
        { streamId: 101, source: 'now' },
      ]);

      busy = false;
      await runner({ PODIUM_SOAK_COOLDOWN_MS: '0', PODIUM_LANE_STAGGER_MS: '0' }).runOnce();
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 101)).toMatchObject({
        status: 'complete',
      });
      expect(store.pendingSoaks()).toEqual([]);
    } finally {
      globalThis.fetch = originalStub;
    }
  });

  it('holds a reported check whose stream had no known video but still served media', async () => {
    store.clearSoaks();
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
      if (url.includes('/channels/channels/')) {
        return Response.json({
          count: 1,
          next: null,
          results: [{ id: 1, name: 'Main', channel_group_id: 1, streams: [101, 102] }],
        });
      }
      return originalStub(input);
    }) as typeof fetch;
    try {
      const probed = {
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
      } as ProbeResult;
      // Both streams carry a dead verdict: the cache is what the drain trusts,
      // so neither diagnostic can configure the video sampler. A stale dead
      // verdict over a stream that actually plays is the gap a probe backlog
      // or an expired cache leaves while a viewer's report is still pending.
      const dead = { ...probed, alive: false, error: 'connection refused' } as ProbeResult;
      store.put(101, 'h101', dead);
      store.put(102, 'h102', dead);
      store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'looping' });
      expect(store.pendingSoaks()).toMatchObject([
        { streamId: 101, source: 'diagnostic', reportedLoop: true },
      ]);

      const dial = vi.fn(async (url: string, options: SoakOptions) => {
        if (url.endsWith('/102.ts')) {
          // The dead verdict is right this time: the dial never connects.
          return {
            legs: [
              {
                startedAt: Date.now(),
                heldMs: 0,
                dropped: false,
                failedDial: true,
                error: 'refused',
              },
            ],
            heldMs: 0,
            drops: 0,
            failedDials: 1,
            unreachable: true,
            stopped: false,
          } satisfies SoakResult;
        }
        // The stream is alive after all: audio serves for the whole soak, but
        // nothing could sample its video.
        return {
          ...clean((options.seconds ?? 0) * 1000),
          diagnostics: {
            audio: { kind: 'audible', track: 0, observedSeconds: 30, longestQuietSeconds: 0 },
          },
        } satisfies SoakResult;
      });
      script.run = dial;
      await runner({
        PODIUM_SOAK_COOLDOWN_MS: '0',
        PODIUM_LANE_STAGGER_MS: '0',
        PODIUM_DEAD_TTL_MS: String(365 * 24 * 3_600_000),
      }).runOnce();

      // The soak served media without ever sampling a frame of video, so the
      // row stays queued and the report stays open rather than being dismissed
      // on audio alone.
      expect(dial).toHaveBeenCalledWith(
        'http://provider.example/live/101.ts',
        expect.objectContaining({ sampleVideo: false }),
      );
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 101)).toMatchObject({
        result: undefined,
      });
      expect(store.pendingSoaks().map(({ streamId, source }) => ({ streamId, source }))).toEqual([
        { streamId: 101, source: 'diagnostic' },
      ]);

      // Once a verdict establishes video, the held diagnostic answers for
      // real: it samples, it spends, and the report resolves.
      store.put(101, 'h101', probed);
      await runner({
        PODIUM_SOAK_COOLDOWN_MS: '0',
        PODIUM_LANE_STAGGER_MS: '0',
        PODIUM_DEAD_TTL_MS: String(365 * 24 * 3_600_000),
      }).runOnce();
      expect(dial).toHaveBeenLastCalledWith(
        'http://provider.example/live/101.ts',
        expect.objectContaining({ sampleVideo: probed }),
      );
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 101)).toMatchObject({
        status: 'complete',
      });
      expect(store.pendingSoaks()).toEqual([]);

      // The dead verdict being right is different: a stream that serves
      // nothing has said what it had to say, so that row spends and the
      // viewer hears that the stream is unreachable.
      store.reportPlayback({ channelId: 1, streamId: 102, symptom: 'looping' });
      dial.mockClear();
      await runner({
        PODIUM_SOAK_COOLDOWN_MS: '0',
        PODIUM_LANE_STAGGER_MS: '0',
        PODIUM_DEAD_TTL_MS: String(365 * 24 * 3_600_000),
      }).runOnce();
      expect(dial).toHaveBeenCalledWith(
        'http://provider.example/live/102.ts',
        expect.objectContaining({ sampleVideo: false }),
      );
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 102)).toMatchObject({
        status: 'complete',
      });
      expect(store.pendingSoaks()).toEqual([]);
    } finally {
      globalThis.fetch = originalStub;
    }
  });

  it('spends a reported check on an audio-only stream, whose verdict already answered the video question', async () => {
    store.clearSoaks();
    writeFileSync(
      join(dir, 'rules.json'),
      JSON.stringify({
        schema: 2,
        channels: [],
        groups: { 1: { mode: 'assigned', measure_only: true, audio_only: true } },
      }),
    );
    const originalStub = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/channels/channels/')) {
        return Response.json({
          count: 1,
          next: null,
          results: [{ id: 1, name: 'Main', channel_group_id: 1, streams: [101] }],
        });
      }
      return originalStub(input);
    }) as typeof fetch;
    try {
      // A radio feed: the cached verdict is alive under an audio-only
      // assumption, so the sampler can never be configured -- not because the
      // cache has not caught up, but because there is no video to sample. The
      // hold must not apply here, or the row would re-soak every pass
      // forever on the serial lane. The group is audio-only, so a pass probe
      // re-writes the verdict under the same assumption.
      const audioOnly = {
        alive: true,
        width: 0,
        height: 0,
        fps: 0,
        bitrateKbps: 128,
        videoCodec: '',
        audioCodec: 'aac',
        pixelFormat: '',
        audioChannels: 2,
        channelLayout: 'stereo',
        audioBitrateKbps: 128,
        audioSampleRate: 48_000,
        elapsedMs: 100,
        error: '',
      } as ProbeResult;
      store.put(101, 'h101', audioOnly, 0, true);
      store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'looping' });
      expect(store.pendingSoaks()).toMatchObject([
        { streamId: 101, source: 'diagnostic', reportedLoop: true },
      ]);

      const dial = vi.fn(
        async (_url: string, options: SoakOptions) =>
          ({
            ...clean((options.seconds ?? 0) * 1000),
            diagnostics: {
              audio: {
                kind: 'audible',
                track: 0,
                observedSeconds: options.seconds ?? 0,
                longestQuietSeconds: 0,
              },
            },
          }) satisfies SoakResult,
      );
      script.run = dial;
      await runner({
        PODIUM_SOAK_COOLDOWN_MS: '0',
        PODIUM_LANE_STAGGER_MS: '0',
        PODIUM_DEAD_TTL_MS: String(365 * 24 * 3_600_000),
      }).runOnce();

      // Audio was served and observed, but the verdict already says the
      // stream has no video: the audio soak is the complete evidence, so the
      // row spends and the report closes instead of looping on the queue.
      expect(dial).toHaveBeenCalledWith(
        'http://provider.example/live/101.ts',
        expect.objectContaining({ sampleVideo: false }),
      );
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 101)).toMatchObject({
        status: 'complete',
      });
      expect(store.pendingSoaks()).toEqual([]);
    } finally {
      globalThis.fetch = originalStub;
    }
  });

  it('spends a reported check whose video-strict probe already parsed the stream as video-less', async () => {
    store.clearSoaks();
    writeFileSync(
      join(dir, 'rules.json'),
      JSON.stringify({
        schema: 2,
        channels: [],
        // No audio_only toggle: the group is unclassified, so no probe here
        // can ever write an audio-only verdict. A video-strict probe of a
        // video-less stream instead parses dead -- ffprobe ran to completion,
        // looked for video, and found none -- and that parse is the cache's
        // only "no video here" answer on such a channel.
        groups: { 1: { mode: 'assigned', measure_only: true } },
      }),
    );
    const originalStub = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/channels/channels/')) {
        return Response.json({
          count: 1,
          next: null,
          results: [{ id: 1, name: 'Main', channel_group_id: 1, streams: [101] }],
        });
      }
      return originalStub(input);
    }) as typeof fetch;
    try {
      // The video-strict parse of a video-less payload short-circuits to
      // DEAD: alive false, every field zeroed, error left empty because
      // ffprobe exited cleanly. That empty error is the whole distinction --
      // a probe that crashed writes the same dead shape with an error -- and
      // it is what the keep-condition reads to tell a completed "no video
      // here" parse from a probe that never spoke.
      const parsedVideoLess = {
        alive: false,
        width: 0,
        height: 0,
        fps: 0,
        bitrateKbps: 0,
        videoCodec: '',
        audioCodec: '',
        pixelFormat: '',
        audioChannels: 0,
        channelLayout: '',
        audioBitrateKbps: 0,
        audioSampleRate: 0,
        elapsedMs: 100,
        error: '',
      } as ProbeResult;
      store.put(101, 'h101', parsedVideoLess);
      store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'looping' });
      expect(store.pendingSoaks()).toMatchObject([
        { streamId: 101, source: 'diagnostic', reportedLoop: true },
      ]);

      const dial = vi.fn(
        async (_url: string, options: SoakOptions) =>
          ({
            ...clean((options.seconds ?? 0) * 1000),
            diagnostics: {
              audio: {
                kind: 'audible',
                track: 0,
                observedSeconds: options.seconds ?? 0,
                longestQuietSeconds: 0,
              },
            },
          }) satisfies SoakResult,
      );
      script.run = dial;
      await runner({
        PODIUM_SOAK_COOLDOWN_MS: '0',
        PODIUM_LANE_STAGGER_MS: '0',
        PODIUM_DEAD_TTL_MS: String(365 * 24 * 3_600_000),
      }).runOnce();

      // The probe has already said the stream has no video, so the audio
      // soak is the complete evidence here too: the row spends and the
      // report closes rather than re-soaking every pass on the serial lane.
      expect(dial).toHaveBeenCalledWith(
        'http://provider.example/live/101.ts',
        expect.objectContaining({ sampleVideo: false }),
      );
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 101)).toMatchObject({
        status: 'complete',
      });
      expect(store.pendingSoaks()).toEqual([]);
    } finally {
      globalThis.fetch = originalStub;
    }
  });

  it('caps the no-video hold at one backed-off dead TTL, so a timeout that never reopens cannot hold a report forever', async () => {
    store.clearSoaks();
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
      if (url.includes('/channels/channels/')) {
        return Response.json({
          count: 1,
          next: null,
          results: [{ id: 1, name: 'Main', channel_group_id: 1, streams: [101] }],
        });
      }
      return originalStub(input);
    }) as typeof fetch;
    try {
      // A slow-start stream: first media arrives after the probe's ceiling
      // but inside the soak's budget, so every probe times out while every
      // diagnostic serves audio. The cached verdict stays dead with an
      // error -- no audio-only flag, no completed no-video parse -- so none
      // of the earlier answers ends the hold. What ends it is age: past one
      // backed-off dead TTL the probe has had every chance to rewrite the
      // verdict, and holding past that would re-soak the row every pass
      // forever on the serial lane while the viewer's report never closes.
      const timedOut = {
        alive: false,
        width: 0,
        height: 0,
        fps: 0,
        bitrateKbps: 0,
        videoCodec: '',
        audioCodec: '',
        pixelFormat: '',
        audioChannels: 0,
        channelLayout: '',
        audioBitrateKbps: 0,
        audioSampleRate: 0,
        elapsedMs: 20_000,
        error: 'timeout',
      } as ProbeResult;
      store.put(101, 'h101', timedOut);
      store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'looping' });
      expect(store.pendingSoaks()).toMatchObject([
        { streamId: 101, source: 'diagnostic', reportedLoop: true },
      ]);

      const dial = vi.fn(
        async (_url: string, options: SoakOptions) =>
          ({
            ...clean((options.seconds ?? 0) * 1000),
            diagnostics: {
              audio: {
                kind: 'audible',
                track: 0,
                observedSeconds: options.seconds ?? 0,
                longestQuietSeconds: 0,
              },
            },
          }) satisfies SoakResult,
      );
      script.run = dial;
      // A tiny refresh horizon: the hold is bounded by it, while the dead
      // verdict itself keeps its full (raised-to-base) TTL and stays cached.
      const env = {
        PODIUM_SOAK_COOLDOWN_MS: '0',
        PODIUM_LANE_STAGGER_MS: '0',
        PODIUM_DEAD_TTL_MS: String(365 * 24 * 3_600_000),
        PODIUM_DEAD_TTL_MAX_MS: '1000',
      };

      // The row is fresh, so the hold still applies: the soak served media
      // without ever sampling a frame of video, and the probe has not yet
      // had its chance.
      await runner(env).runOnce();
      expect(dial).toHaveBeenCalledWith(
        'http://provider.example/live/101.ts',
        expect.objectContaining({ sampleVideo: false }),
      );
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 101)).toMatchObject({
        result: undefined,
      });
      expect(store.pendingSoaks().map(({ streamId, source }) => ({ streamId, source }))).toEqual([
        { streamId: 101, source: 'diagnostic' },
      ]);

      // Past one backed-off dead TTL -- back-dating the row's queue time past
      // the horizon -- the verdict has been given its chances and never
      // changed: the row spends and the viewer gets the audio verdict rather
      // than a report that never closes.
      new Database(join(dir, 'podium.db'))
        .prepare('UPDATE soak_requests SET queued_at = ? WHERE stream_id = 101')
        .run(Date.now() - 5000);
      await runner(env).runOnce();
      expect(store.playbackReports(1).find(({ streamId }) => streamId === 101)).toMatchObject({
        status: 'complete',
      });
      expect(store.pendingSoaks()).toEqual([]);
    } finally {
      globalThis.fetch = originalStub;
    }
  });

  it.each([
    {
      scenario: 'a demoted stream in fourth position',
      channelId: 1,
      preferred: 102,
      demoted: 101,
      backups: [103, 104],
      fourthSlot: true,
    },
    {
      scenario: 'a 15-source lineup with a compatible bulk request',
      channelId: 24502,
      preferred: 151647,
      demoted: 217330,
      backups: Array.from({ length: 13 }, (_, i) => 103 + i),
      fourthSlot: false,
    },
    {
      scenario: 'a second recovery deferred by the sampler',
      channelId: 1,
      preferred: 102,
      demoted: 101,
      backups: [103, 104],
      fourthSlot: false,
      deferred: 105,
    },
    {
      scenario: 'a recovery competing with live event screening',
      channelId: 1,
      preferred: 102,
      demoted: 101,
      backups: [103, 104],
      fourthSlot: false,
      screening: 105,
    },
  ])(
    'replays outside-window recovery with $scenario',
    async ({ channelId, preferred, demoted, backups, fourthSlot, deferred, screening }) => {
      store.clearSoaks();
      writeFileSync(join(dir, 'rules.json'), JSON.stringify({ groups: { 1: 'assigned' } }));
      const minute = 60_000;
      const started = Date.now();
      const confirmedAt = started + 6 * minute;
      const retryAt = confirmedAt + 5 * minute;
      const expiresAt = confirmedAt + 30 * minute;
      const channel = {
        id: channelId,
        uuid: 'linear-channel',
        name: 'Linear',
        channel_group_id: 1,
        streams: fourthSlot ? [preferred, ...backups, demoted] : [preferred, demoted, ...backups],
      };
      const before = [demoted, preferred, ...backups];
      const otherChannel = deferred && {
        id: 2,
        uuid: 'other-linear-channel',
        name: 'Other Linear',
        channel_group_id: 1,
        streams: [106, deferred],
      };
      const liveChannel = screening && {
        id: 3,
        name: 'Live event',
        uuid: 'live-channel',
        channel_group_id: 1,
        tvg_id: 'live',
        streams: [screening],
      };
      const channels = [
        channel,
        ...(otherChannel ? [otherChannel] : []),
        ...(liveChannel ? [liveChannel] : []),
      ];
      const streamIds = channels.flatMap(({ streams }) => streams);
      let watching = false;
      const originalStub = globalThis.fetch;
      globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/channels/channels/')) {
          return Response.json({ count: channels.length, next: null, results: channels });
        }
        if (liveChannel && url.pathname.endsWith('/epg/grid/')) {
          return Response.json({
            data: [
              {
                tvg_id: 'live',
                start_time: new Date(retryAt).toISOString(),
                end_time: new Date(expiresAt + 60 * minute).toISOString(),
                is_live: true,
              },
            ],
          });
        }
        const detail = channels.find(({ id }) =>
          url.pathname.endsWith(`/channels/channels/${id}/`),
        );
        if (detail) return Response.json(detail);
        if (watching && url.pathname.endsWith('/proxy/stats/')) {
          return Response.json({ live: { channels: [{ channel_id: channelId }], count: 1 } });
        }
        if (url.pathname.endsWith('/channels/streams/')) {
          return Response.json({
            count: streamIds.length,
            next: null,
            results: streamIds.map((id) => ({
              id,
              name: `Stream ${id}`,
              url: `http://provider.example/live/${id}.ts`,
              m3u_account: ACCOUNT,
              stream_hash: `h${id}`,
            })),
          });
        }
        const streamId = url.pathname.match(/\/channels\/streams\/(\d+)\/$/)?.[1];
        if (streamId) return Response.json({ stream_hash: `h${streamId}` });
        return originalStub(input);
      }) as typeof fetch;
      const coverage: SoakVideoCoverage = {
        sampledSeconds: 126,
        usableFrames: 127,
        longestWindowSeconds: 126,
        maxTestedPeriodSeconds: 60,
      };
      const saveLoop = (id: number, at: number) => {
        store.finishSoak(
          id,
          {
            ...clean(240_000),
            diagnostics: { videoCoverage: coverage, contentContext: null },
            contentObservation: {
              id: `loop-${id}-${at}`,
              startedAt: at - 240_000,
              endedAt: at,
              coverage,
              reconnected: false,
              candidates: {
                loop: {
                  periodSeconds: 20,
                  windowSeconds: 126,
                  confidence: 100,
                  cycle: Array.from({ length: 20 }, (_, i) => ({
                    rows: Array(8).fill(0),
                    brightness: i * 8,
                  })),
                },
              },
            },
          },
          undefined,
          `h${id}`,
          { contentSource: reorderChannelKey('http://dispatcharr:9191', undefined) },
        );
      };
      try {
        // Another backup has the same evidence but was not demoted.
        for (const at of [started, confirmedAt]) {
          vi.setSystemTime(at);
          for (const id of [demoted, backups.at(-1)!, ...(deferred ? [deferred] : [])]) {
            saveLoop(id, at);
          }
        }
        store.rememberReorder(
          channelId,
          reorderChannelKey('http://dispatcharr:9191', channel.uuid),
          'worker',
          before,
          channel.streams,
          {
            kind: 'content',
            decision: { kind: 'loop', demotedId: demoted, preferredId: preferred, expiresAt },
          },
        );
        if (otherChannel && deferred) {
          store.rememberReorder(
            otherChannel.id,
            reorderChannelKey('http://dispatcharr:9191', otherChannel.uuid),
            'worker',
            [deferred, 106],
            otherChannel.streams,
            {
              kind: 'content',
              decision: { kind: 'loop', demotedId: deferred, preferredId: 106, expiresAt },
            },
          );
        }
        const sample = vi.fn(async (_url: string, options: SoakOptions) => {
          options.onConnect?.(Date.now());
          options.onDisconnect?.(240_000);
          return {
            ...clean(240_000),
            diagnostics: { videoCoverage: emptySoakVideoCoverage('sampler_busy') },
          };
        });
        script.run = sample;
        const env = { PODIUM_SOAK_COOLDOWN_MS: '0', PODIUM_DEMOTE_CONTENT_FAULTS: 'true' };
        const beforeDue = await runner(env).runOnce();
        expect(beforeDue.nextEligibleAt).toBe(retryAt);
        expect(sample).not.toHaveBeenCalled();

        vi.setSystemTime(retryAt);
        if (screening) {
          const cleanRecovery = vi.fn(async (url: string, options: SoakOptions) => {
            const startedAt = Date.now();
            const endedAt = startedAt + 240_000;
            options.onConnect?.(startedAt);
            const result = clean(240_000);
            vi.setSystemTime(endedAt);
            options.onDisconnect?.(240_000);
            return {
              ...result,
              diagnostics: { videoCoverage: coverage },
              contentObservation: {
                id: `clean-${url}-${startedAt}`,
                startedAt,
                endedAt,
                coverage,
                reconnected: false,
                candidates: {},
              },
            };
          });
          script.run = cleanRecovery;
          const contended = runner({
            ...env,
            PODIUM_SOAK_EVENT_CHECKS: 'true',
            PODIUM_MAX_CONCURRENT_PROBES: '1',
            PODIUM_LANE_STAGGER_MS: '0',
          });
          await contended.runOnce();
          expect(cleanRecovery.mock.calls.map(([url]) => url)).toEqual([
            `http://provider.example/live/${demoted}.ts`,
          ]);
          expect(store.soakResults([demoted]).get(demoted)?.contentHealth?.state).toBe(
            'recovering',
          );
          vi.setSystemTime(Date.now() + 5 * minute);
          await contended.runOnce();
          expect(cleanRecovery.mock.calls.map(([url]) => url)).toEqual([
            `http://provider.example/live/${demoted}.ts`,
            `http://provider.example/live/${demoted}.ts`,
          ]);
          expect(Date.now()).toBeLessThan(expiresAt);
          expect(store.soakResults([demoted]).get(demoted)?.contentHealth?.state).toBe('clear');
          return;
        }
        if (!deferred) {
          watching = true;
          expect((await runner(env).runOnce()).paused).toBe(true);
          expect(sample).not.toHaveBeenCalled();
          watching = false;
          script.run = async () => ({ ...clean(1_000), stopped: true });
          expect((await runner(env).runOnce()).nextEligibleAt).toBe(retryAt + 5 * minute);
        }

        script.run = sample;
        const afterAttempt = await runner(env).runOnce();
        expect(afterAttempt.nextEligibleAt).toBe(retryAt + 5 * minute);
        expect(sample).toHaveBeenCalledExactlyOnceWith(
          expect.stringMatching(new RegExp(`/${demoted}\\.ts$`)),
          expect.objectContaining({
            seconds: 240,
            sampleVideo: expect.objectContaining({ height: 1080 }),
          }),
        );
        expect(store.soakResults([demoted]).get(demoted)?.diagnostics?.selection?.reason).toBe(
          RECOVERY_SOAK_REASON,
        );
        expect(store.soakBaseline(retryAt)).toEqual(
          expect.arrayContaining([
            { measure: 'recovery:attempted', value: 1 },
            { measure: 'recovery:blocked_sampler_busy', value: 1 },
            { measure: 'recovery:connection_ms', value: 240_000 },
            { measure: 'recovery:delay_le_0', value: 1 },
          ]),
        );
        if (deferred) {
          expect(store.getProgress().soakDeferred).toContain('Targeted video checks deferred');
          vi.setSystemTime(retryAt + 5 * minute);
          expect((await runner(env).runOnce()).nextEligibleAt).toBe(retryAt + 10 * minute);
          expect(sample).toHaveBeenCalledTimes(2);
          expect(sample.mock.calls[1]?.[0]).toMatch(new RegExp(`/${deferred}\\.ts$`));
          return;
        }
        expect((await runner(env).runOnce()).nextEligibleAt).toBe(retryAt + 5 * minute);
        expect(sample).toHaveBeenCalledTimes(1);

        // A lineup edit supersedes the demotion even while its evidence is fresh.
        vi.setSystemTime(retryAt + 5 * minute);
        channel.streams = [preferred, ...backups.toReversed(), demoted];
        await runner(env).runOnce();
        expect(sample).toHaveBeenCalledTimes(1);

        if (channelId === 24502) {
          const repeatAt = expiresAt + minute;
          vi.setSystemTime(repeatAt);
          saveLoop(demoted, repeatAt);
          store.close();
          store = new Store(join(dir, 'podium.db'));
          expect(store.soakResults([demoted]).get(demoted)?.contentHealth?.state).toBe('suspected');
          const next = repeatAt + 5 * minute;
          expect((await runner(env).runOnce()).nextEligibleAt).toBe(next);
          expect(sample).toHaveBeenCalledTimes(1);

          // A compatible bulk request shares the same connection.
          store.queueSoaks([{ streamId: demoted, channelId, seconds: 180 }], 'now');
          vi.setSystemTime(next);
          const memory = vi.spyOn(process, 'availableMemory').mockReturnValue(256 * 1024 * 1024);
          try {
            expect((await runner(env).runOnce()).nextEligibleAt).toBe(next + 5 * minute);
            expect(sample).toHaveBeenCalledTimes(1);
            expect(store.pendingSoaks()).toHaveLength(1);
          } finally {
            memory.mockRestore();
          }
          vi.setSystemTime(next + 5 * minute);
          await runner(env).runOnce();
          expect(sample).toHaveBeenCalledTimes(2);
          expect(store.soakResults([demoted]).get(demoted)?.diagnostics?.selection?.reason).toBe(
            CONFIRMATION_SOAK_REASON,
          );
          expect(store.pendingSoaks()).toHaveLength(0);
          expect(store.soakResults([demoted]).get(demoted)?.contentHealth?.state).toBe('suspected');
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('runs multiple video diagnostics serially within one overnight pass', async () => {
    store.clearSoaks();
    for (const id of [101, 102, 103]) {
      store.reportPlayback({ channelId: 1, streamId: id, symptom: 'looping' });
      cacheVideo(id);
    }
    const active = new Set<string>();
    let peak = 0;
    const sample = vi.fn(async (url: string, options: SoakOptions) => {
      expect(options.sampleVideo).toBeTruthy();
      active.add(url);
      peak = Math.max(peak, active.size);
      options.onConnect?.(Date.now());
      await new Promise<void>((resolve) => setImmediate(resolve));
      active.delete(url);
      return clean(240_000);
    });
    script.run = sample;
    await runner({
      PODIUM_SOAK_WINDOW: windowAroundNow(),
      PODIUM_SOAK_COOLDOWN_MS: '0',
      PODIUM_LANE_STAGGER_MS: '0',
      PODIUM_MAX_CONCURRENT_PROBES: '3',
    }).runOnce();

    expect(sample.mock.calls.map(([url]) => url.split('/').pop())).toEqual([
      '101.ts',
      '102.ts',
      '103.ts',
    ]);
    expect(peak).toBe(1);
    expect(store.pendingSoaks()).toHaveLength(0);
  });

  it('reserves the video check for a looping report and retries if the sampler was busy', async () => {
    store.clearSoaks();
    store.reportPlayback({ channelId: 1, streamId: 101, symptom: 'buffering' });
    store.reportPlayback({ channelId: 1, streamId: 102, symptom: 'looping' });
    for (const id of [101, 102]) cacheVideo(id);
    const otherStarted = Promise.withResolvers<void>();
    const sample = vi.fn(async (url: string, _options: SoakOptions) => {
      if (url.endsWith('/102.ts')) {
        await otherStarted.promise;
        return {
          ...clean(240_000),
          diagnostics: { videoCoverage: emptySoakVideoCoverage('sampler_busy') },
        };
      }
      otherStarted.resolve();
      return clean(240_000);
    });
    script.run = sample;
    const instance = runner({
      PODIUM_SOAK_COOLDOWN_MS: '0',
      PODIUM_LANE_STAGGER_MS: '0',
      PODIUM_MAX_CONCURRENT_PROBES: '2',
    });
    await instance.runOnce();

    expect(sample).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/\/102\.ts$/),
      expect.objectContaining({
        sampleVideo: expect.objectContaining({ height: 1080 }),
        audioTrack: 0,
      }),
    );
    expect(sample).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/\/101\.ts$/),
      expect.objectContaining({ sampleVideo: false, audioTrack: undefined }),
    );
    expect(store.soakResults([101]).get(101)?.diagnostics?.videoCoverage?.reason).toBe(
      'sampler_reserved',
    );
    expect(store.playbackReports(1)).toEqual(
      expect.arrayContaining([expect.objectContaining({ streamId: 102, status: 'queued' })]),
    );
    expect(store.soakResults([102]).get(102)?.diagnostics).toMatchObject({
      selection: { reason: 'Targeted video diagnostic', scheduledSeconds: 240 },
      videoCoverage: { reason: 'sampler_busy' },
    });
    script.run = async () => clean(240_000);
    await instance.runOnce();
    expect(store.playbackReports(1)).toEqual(
      expect.arrayContaining([expect.objectContaining({ streamId: 102, status: 'complete' })]),
    );
  });

  function cacheVideo(id: number) {
    store.put(id, `h${id}`, {
      ...parsePayload({ streams: [{ codec_type: 'video', width: 1920, height: 1080 }] }),
      elapsedMs: 100,
      error: '',
    });
  }

  it('releases the sampler when a reserved soak can no longer fit before the deadline', async () => {
    store.clearSoaks();
    store.reportPlayback({ channelId: 1, streamId: 102, symptom: 'looping' });
    store.queueSoaks([{ streamId: 101, seconds: 10 }]);
    cacheVideo(101);
    cacheVideo(102);
    const sample = vi.fn(async (_url: string, _options: SoakOptions) => clean());
    script.run = sample;
    try {
      await runner(
        {
          PODIUM_SOAK_COOLDOWN_MS: '0',
          PODIUM_LANE_STAGGER_MS: '0',
          PODIUM_MAX_CONCURRENT_PROBES: '1',
        },
        (message) => {
          // Consume the dispatch slack after planning, so the 240s report
          // misses its deadline but the 10s operator check still fits.
          if (message.startsWith('soaking 2 stream(s)')) vi.setSystemTime(Date.now() + 61_000);
        },
      ).runOnce();
      expect(sample).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/\/101\.ts$/),
        expect.objectContaining({
          sampleVideo: expect.objectContaining({ height: 1080 }),
          audioTrack: 0,
        }),
      );
      expect(store.playbackReports(1)[0]?.status).toBe('queued');
    } finally {
      vi.useRealTimers();
    }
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
