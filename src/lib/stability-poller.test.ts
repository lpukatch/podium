/**
 * The worker's half of the passive ledger.
 *
 * What is worth testing here is not the arithmetic -- `stability.test.ts` has
 * that -- but the wiring around it: that the poller only runs while the lock is
 * held, that legs in flight are written rather than lost when the worker stops,
 * and that a Dispatcharr which cannot be reached costs one sample rather than
 * the loop.
 */

import type Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startWorker } from '../worker/loop';
import { loadConfig } from './config';
import { Store } from './store';

/** One live channel, shaped as `/proxy/ts/status` reports it. */
function live(over: Record<string, unknown> = {}) {
  return {
    channel_id: 'podium-test-channel-key',
    state: 'active',
    client_count: 1,
    started_at: 1_789_529_704.443,
    m3u_profile_id: 6,
    stream_id: 77013,
    total_bytes: 1_000_000,
    healthy: true,
    ...over,
  };
}

describe('the session poller', () => {
  let dir: string;
  let stop: (() => void) | null = null;
  let status: unknown[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-poller-'));
    // A rules file has to exist or the worker logs about its absence; it never
    // needs to match anything, since no pass is allowed to complete here.
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ schema: 2, channels: [] }));
    status = [live()];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/proxy/ts/status')) {
          return new Response(JSON.stringify({ channels: status, count: status.length }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // Everything else the worker might reach for during a pass. Empty
        // pages keep it from doing anything while the poller is observed.
        return new Response(JSON.stringify({ count: 0, results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
  });

  afterEach(async () => {
    await stop?.();
    stop = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * The environment-only config the entrypoint builds.
   *
   * Only the paths are read from it: the worker resolves everything else live,
   * from `process.env` plus the settings table, so anything this test wants the
   * loop to see has to be stored rather than passed here. That is the same
   * reason the dry-run tests store their value.
   */
  const config = () => loadConfig({ PODIUM_DATA_DIR: dir, DISPATCHARR_API_KEY: 'k' });

  const storeSettings = (cfg: ReturnType<typeof loadConfig>, values: Record<string, string>) => {
    const s = new Store(cfg.dbPath);
    s.setSettings(values);
    s.close();
  };

  it('writes a leg when a stream stops serving a session', async () => {
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, { PODIUM_STABILITY: 'true', PODIUM_STABILITY_POLL_MS: '10000' });
    stop = await startWorker(cfg, () => {});

    // Two polls on one stream, then a third that has failed over to another.
    await vi.advanceTimersByTimeAsync(10_000);
    status = [live({ total_bytes: 5_000_000 })];
    await vi.advanceTimersByTimeAsync(10_000);
    status = [live({ stream_id: 77177, total_bytes: 100 })];
    await vi.advanceTimersByTimeAsync(10_000);

    const store = new Store(cfg.dbPath);
    try {
      const record = store.stabilityRecords().get(77013);
      expect(record?.breaks).toBe(1);
      expect(record?.watchedMs).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });

  it('reuses the playback poll for diagnostics and replaces rows on the next poll', async () => {
    vi.useFakeTimers();
    const cfg = config();
    const source = 'http://dispatcharr:9191';
    storeSettings(cfg, { PODIUM_STABILITY: 'true', DISPATCHARR_URL: source });
    status = [
      live({ channel_name: 'Demo', cushion_remaining: 0, ffmpeg_speed: 0.9 }),
      live({ channel_id: 'no-viewers', client_count: 0 }),
    ];
    stop = await startWorker(cfg, () => {});
    const store = new Store(cfg.dbPath);
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(store.livePlayback(source)?.channels).toEqual([
        {
          key: 'podium-test-channel-key',
          channelName: 'Demo',
          streamId: 77013,
          bufferBudgetSeconds: 0,
          speed: 0.9,
        },
      ]);
      expect(store.livePlayback('http://other:9191')).toBeNull();
      status = [];
      await vi.advanceTimersByTimeAsync(10_000);
      expect(store.livePlayback(source)?.channels).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('writes the leg still open when the worker stops', async () => {
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, { PODIUM_STABILITY: 'true', PODIUM_STABILITY_POLL_MS: '10000' });
    stop = await startWorker(cfg, () => {});
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);

    await stop();
    stop = null;

    const store = new Store(cfg.dbPath);
    try {
      // Drained rather than lost. On an install that redeploys often this is
      // most of what the ledger would ever see.
      const legs = store.stabilityLegs(77013);
      expect(legs).toHaveLength(1);
      expect(legs[0]?.ended).toBe('drain');
    } finally {
      store.close();
    }
  });

  it('does not reopen the legs a lost lock just drained', async () => {
    // keepLock drains the tracker on a takeover. A poll suspended between its
    // awaits resumes after that drain: observing its samples would open fresh
    // legs on the emptied tracker, legs the interim holder is already writing
    // its own version of -- and the first poll after re-acquiring the lock
    // folds them, billing the whole interregnum a second time as watch time.
    // With the stream moved underneath, it reads as a phantom failover. The
    // drain itself must close at the last confirming heartbeat, not at the
    // beat that discovered the loss: the discovery is minutes later, and a
    // drain to it bills the interim holder's interregnum to this worker too.
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, { PODIUM_STABILITY: 'true', PODIUM_STABILITY_POLL_MS: '10000' });

    // The fifth poll hangs mid-flight, so the takeover below lands while it
    // is suspended -- the exact shape the drain has to survive. Four polls
    // complete first, so the drained leg carries real watch time and the
    // closing instant has something to be checked against.
    let hang: Promise<void> | null = null;
    // Assigned inside the promise executor below, which TS cannot see; the
    // no-op default keeps the call site honest without a cast.
    let releasePoll: () => void = () => {};
    let polls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/proxy/ts/status')) {
          polls += 1;
          if (polls === 5 && hang) await hang;
          return new Response(JSON.stringify({ channels: status, count: status.length }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ count: 0, results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const lines: string[] = [];
    const beganAt = Date.now();
    stop = await startWorker(cfg, (m) => lines.push(m));
    await vi.advanceTimersByTimeAsync(10_000); // polls 1-4 sample 77013
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000); // the t=30s beat confirms the lock
    await vi.advanceTimersByTimeAsync(10_000);

    hang = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    await vi.advanceTimersByTimeAsync(10_000); // poll 5 starts and hangs

    // The takeover: the worker's heartbeats went stale, so another process
    // claimed the lock the same way `acquireLock` does.
    const interim = new Store(cfg.dbPath);
    try {
      const db = (interim as unknown as { db: Database.Database }).db;
      db.prepare('UPDATE worker_lock SET heartbeat = ? WHERE id = 1').run(Date.now() - 121_000);
      expect(interim.acquireLock('interim').ok).toBe(true);
    } finally {
      interim.close();
    }

    await vi.advanceTimersByTimeAsync(30_000); // the t=60s beat discovers the loss and drains
    expect(lines.join('\n')).toContain('another worker has taken the lock');

    status = [live({ total_bytes: 5_000_000 })];
    releasePoll(); // the deposed poll resumes
    await vi.advanceTimersByTimeAsync(1); // let it settle without touching the ledger

    const releaser = new Store(cfg.dbPath);
    try {
      releaser.releaseLock('interim');
    } finally {
      releaser.close();
    }

    await vi.advanceTimersByTimeAsync(30_000); // the retry re-acquires the lock
    await vi.advanceTimersByTimeAsync(10_000); // the first post-re-acquisition poll
    status = [live({ stream_id: 77177, total_bytes: 100 })];
    await vi.advanceTimersByTimeAsync(10_000); // the next poll: the stream fails over

    const store = new Store(cfg.dbPath);
    try {
      const legs = store.stabilityLegs(77013);
      // Two discriminators. The drain leg must *close* at the last sample
      // taken while this worker was confirmed -- t=40s, not the t=60s beat
      // that found the loss, which would bill the interregnum twice. And
      // the failover leg must *begin* at the first poll after re-acquiring
      // -- a leg reopened by the deposed poll starts at its suspended poll
      // and swallows the whole outage.
      const drain = legs.find((leg) => leg.ended === 'drain');
      expect(drain).toBeDefined();
      expect(drain!.endedAt).toBeLessThanOrEqual(beganAt + 40_000);
      const failover = legs.find((leg) => leg.ended === 'failover');
      expect(failover).toBeDefined();
      expect(failover!.startedAt).toBeGreaterThanOrEqual(beganAt + 90_000);
    } finally {
      store.close();
    }
  });

  it('leaves the Connect deliveries queued for the holder when the poll lost the lock', async () => {
    // The sample observe is not the only ledger mutation a deposed poll
    // reaches: the Connect-event take runs before it, and without its own
    // `holding` gate the suspended poll takes the rows after keepLock has
    // drained the tracker, where `observeEvents` folds them to nothing --
    // taken from under the interim holder and lost to both workers. The
    // delivery must still be queued for whoever holds the lock.
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, {
      PODIUM_STABILITY: 'true',
      PODIUM_STABILITY_POLL_MS: '10000',
      PODIUM_CONNECT_EVENTS: 'true',
      PODIUM_CONNECT_URL: 'http://podium:3456',
    });

    // The first poll always reaches the Connect API (`connectSignature`
    // starts empty), so hanging the integrations list suspends the poll
    // before the event take.
    let hang: Promise<void> | null = null;
    let releasePoll: () => void = () => {};
    const log: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/proxy/ts/status')) {
          return new Response(JSON.stringify({ channels: status, count: status.length }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/connect/integrations/')) {
          if (init?.method === 'POST') {
            log.push('create');
            return new Response(JSON.stringify({ id: 1 }), {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          log.push('list');
          if (hang) await hang;
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/subscriptions/set/')) {
          log.push(`subscribe: ${String(init?.body)}`);
          return new Response('[]', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ count: 0, results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    hang = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    stop = await startWorker(cfg, () => {});
    await vi.advanceTimersByTimeAsync(10_000); // poll 1 is suspended inside the Connect sync
    expect(log).toContain('list');

    // One delivery mid-gap, queued for the next poll to fold.
    const writer = new Store(cfg.dbPath);
    try {
      writer.recordConnectEvents([
        {
          event: 'stream_switch',
          channelKey: 'podium-test-channel-key',
          streamId: 77177,
          previousStreamId: 77013,
          reason: 'buffering_timeout',
          receivedAt: Date.now(),
        },
      ]);
    } finally {
      writer.close();
    }

    // The takeover, the same stale-heartbeat trick as the test above.
    const interim = new Store(cfg.dbPath);
    try {
      const db = (interim as unknown as { db: Database.Database }).db;
      db.prepare('UPDATE worker_lock SET heartbeat = ? WHERE id = 1').run(Date.now() - 121_000);
      expect(interim.acquireLock('interim').ok).toBe(true);
    } finally {
      interim.close();
    }

    await vi.advanceTimersByTimeAsync(30_000); // the beat discovers the loss and drains
    releasePoll(); // the deposed poll resumes
    await vi.advanceTimersByTimeAsync(1); // let it settle without taking the rows

    const store = new Store(cfg.dbPath);
    try {
      // A deposed poll that took the rows would fold them against the
      // drained tracker, where `observeEvents` drops every event with no
      // leg -- the queue would come back empty here.
      const events = store.takeConnectEvents(60_000);
      expect(events).toHaveLength(1);
      expect(events[0]?.streamId).toBe(77177);
    } finally {
      store.close();
    }
  });

  it('records nothing at all when the feature is off', async () => {
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, { PODIUM_STABILITY: 'false', PODIUM_STABILITY_POLL_MS: '10000' });
    stop = await startWorker(cfg, () => {});
    await vi.advanceTimersByTimeAsync(30_000);
    status = [live({ stream_id: 77177 })];
    await vi.advanceTimersByTimeAsync(10_000);

    const store = new Store(cfg.dbPath);
    try {
      expect(store.stabilityLegs()).toEqual([]);
    } finally {
      store.close();
    }
  });

  /**
   * A fetch stub that also answers the Connect API, so the provisioner can
   * converge and the event drain can be observed end to end.
   */
  const stubWithConnect = (log: string[]): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/proxy/ts/status')) {
          return new Response(JSON.stringify({ channels: status, count: status.length }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/connect/integrations/')) {
          if (init?.method === 'POST') {
            log.push('create');
            return new Response(JSON.stringify({ id: 1 }), {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          log.push('list');
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/subscriptions/set/')) {
          log.push(`subscribe: ${String(init?.body)}`);
          return new Response('[]', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ count: 0, results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
  };

  it('queues a failed viewer source but leaves a probe-only source out', async () => {
    stubWithConnect([]);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 14, 12));
    const cfg = config();
    storeSettings(cfg, {
      PODIUM_STABILITY: 'true',
      PODIUM_STABILITY_POLL_MS: '10000',
      PODIUM_CONNECT_EVENTS: 'true',
      PODIUM_CONNECT_URL: 'http://podium:3456',
      PODIUM_SOAK_WINDOW: '01:00-02:00',
    });
    const viewerKey = '8a678579-3333-4455-8765-bafabafabafa';
    const probeKey = '1e561567-3333-4455-8765-bafabafabafa';
    status = [
      live({ channel_id: viewerKey, clients: [{ user_agent: 'TV player' }] }),
      live({
        channel_id: probeKey,
        stream_id: 88013,
        clients: [{ user_agent: 'Podium-Probe/1' }],
      }),
    ];
    stop = await startWorker(cfg, () => {});
    await vi.advanceTimersByTimeAsync(10_000);

    const writer = new Store(cfg.dbPath);
    try {
      const receivedAt = Date.now() + 1000;
      writer.recordConnectEvents([
        {
          event: 'stream_switch',
          channelKey: viewerKey,
          streamId: 77177,
          previousStreamId: 77013,
          reason: 'max_retries_exceeded',
          receivedAt,
        },
        {
          event: 'channel_error',
          channelKey: probeKey,
          streamId: 88013,
          previousStreamId: null,
          reason: 'buffering_timeout',
          receivedAt,
        },
      ]);
      status = [];
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writer.pendingSoaks()).toMatchObject([
        { streamId: 77013, source: 'viewer_failure', seconds: 240 },
      ]);
      expect(writer.pendingSoaks(10, { excludeSweep: true })).toEqual([]);
      expect(writer.lastViewerDiagnosticAt()).not.toBeNull();
    } finally {
      writer.close();
    }
  });

  it('shows between-poll viewer buffering without a soak window or a ledger failure', async () => {
    stubWithConnect([]);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 14, 12));
    const cfg = config();
    const source = 'http://dispatcharr:9191';
    storeSettings(cfg, {
      DISPATCHARR_URL: source,
      PODIUM_STABILITY: 'true',
      PODIUM_STABILITY_POLL_MS: '10000',
      PODIUM_CONNECT_EVENTS: 'true',
      PODIUM_CONNECT_URL: 'http://podium:3456',
      PODIUM_PROBE_CLIENT_USER_AGENT: 'Podium-Probe/1',
      PODIUM_SOAK_WINDOW: '',
    });
    const viewerKey = '8a678579-3333-4455-8765-bafabafabafa';
    const probeKey = '1e561567-3333-4455-8765-bafabafabafa';
    status = [
      live({ channel_id: viewerKey, clients: [{ user_agent: 'TV player' }] }),
      live({ channel_id: probeKey, clients: [{ user_agent: 'Podium-Probe/1' }] }),
    ];
    stop = await startWorker(cfg, () => {});
    await vi.advanceTimersByTimeAsync(10_000);

    const writer = new Store(cfg.dbPath);
    try {
      const buffering = {
        event: 'channel_buffering',
        channelKey: viewerKey.toUpperCase(),
        streamId: 77013,
        previousStreamId: null,
        reason: '',
        receivedAt: Date.now() + 1000,
        buffering: { speed: 0.5, emptyForSeconds: 1.5, sinceLastBufferingSeconds: null },
      } as const;
      writer.recordConnectEvents([
        buffering,
        { ...buffering, channelKey: probeKey },
        { ...buffering, streamId: 77177 },
        { ...buffering, receivedAt: Date.now() - 1000 },
      ]);
      status = [live({ channel_id: viewerKey, total_bytes: 5_000_000 })];
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writer.viewerBuffering(source)).toMatchObject([
        {
          streamId: 77013,
          receivedAt: buffering.receivedAt,
          speed: 0.5,
          emptyForSeconds: 1.5,
          sinceLastBufferingSeconds: null,
        },
      ]);
      expect(writer.viewerBuffering('http://other:9191')).toEqual([]);
      expect(writer.pendingSoaks()).toEqual([]);
      expect(writer.lastViewerDiagnosticAt()).toBeNull();
      await stop();
      stop = null;
      expect(writer.stabilityRecords().get(77013)?.breaks).toBe(0);
    } finally {
      writer.close();
    }
  });

  it('folds a queued switch into the ledger at the instant the delivery arrived', async () => {
    stubWithConnect([]);
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, {
      PODIUM_STABILITY: 'true',
      PODIUM_STABILITY_POLL_MS: '10000',
      PODIUM_CONNECT_EVENTS: 'true',
      PODIUM_CONNECT_URL: 'http://podium:3456',
    });
    stop = await startWorker(cfg, () => {});

    // First poll opens a leg on 77013. Then Dispatcharr reports the switch
    // itself, before the next poll would have inferred it.
    await vi.advanceTimersByTimeAsync(10_000);
    const writer = new Store(cfg.dbPath);
    try {
      writer.recordConnectEvents([
        {
          event: 'stream_switch',
          channelKey: 'podium-test-channel-key',
          streamId: 77177,
          previousStreamId: 77013,
          reason: 'buffering_timeout',
          // Mid-gap, as a delivery between polls arrives. Exactly at the
          // first poll's instant would make the leg zero-length, which
          // recordLegs drops -- an unmeasurable failure must not become an
          // infinitely bad one.
          receivedAt: Date.now() + 5_000,
        },
      ]);
    } finally {
      writer.close();
    }
    status = [live({ stream_id: 77177, total_bytes: 100 })];
    await vi.advanceTimersByTimeAsync(10_000);

    const store = new Store(cfg.dbPath);
    try {
      const legs = store.stabilityLegs(77013);
      expect(legs).toHaveLength(1);
      expect(legs[0]?.ended).toBe('failover');
      // Closed at the delivery's instant, not at the poll that would have
      // found it: the whole point of hearing it from Dispatcharr.
      expect(legs[0]?.watchedMs).toBeGreaterThan(0);
      expect(legs[0]?.watchedMs).toBeLessThan(10_000);
      // Consumed, not peeked: a second fold would charge the failure twice.
      const drain = store.takeConnectEvents(60_000);
      expect(drain).toEqual([]);
      // And the new stream's leg is open, extending across polls.
      expect(store.stabilityRecords().get(77177)?.legs ?? 0).toBe(0);
    } finally {
      store.close();
    }
  });

  it('provisions Dispatcharr once the setting names an address', async () => {
    const log: string[] = [];
    stubWithConnect(log);
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, {
      PODIUM_STABILITY: 'true',
      PODIUM_STABILITY_POLL_MS: '10000',
      PODIUM_CONNECT_EVENTS: 'true',
      PODIUM_CONNECT_URL: 'http://podium:3456',
    });
    stop = await startWorker(cfg, () => {});
    await vi.advanceTimersByTimeAsync(10_000);

    expect(log.filter((entry) => entry === 'create')).toHaveLength(3);
    expect(log.filter((entry) => entry.startsWith('subscribe'))).toHaveLength(3);
    // The token provisioning generated landed in the settings, where the
    // receiver route -- a different process in the split deployment -- reads it.
    const store = new Store(cfg.dbPath);
    try {
      expect(store.settings().PODIUM_CONNECT_TOKEN).toMatch(/^[0-9a-f]{48}$/);
    } finally {
      store.close();
    }
  });

  it('does not provision when the setting is off', async () => {
    const log: string[] = [];
    stubWithConnect(log);
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, { PODIUM_STABILITY: 'true', PODIUM_STABILITY_POLL_MS: '10000' });
    stop = await startWorker(cfg, () => {});
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log).toEqual([]);
  });

  it('takes the subscription down once the setting is off, when a token is stored', async () => {
    const log: string[] = [];
    stubWithConnect(log);
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, { PODIUM_STABILITY: 'true', PODIUM_STABILITY_POLL_MS: '10000' });
    // A token in the settings is the evidence a previous run provisioned; the
    // webhook may still be delivering against it.
    storeSettings(cfg, { PODIUM_CONNECT_TOKEN: 'a'.repeat(48) });
    stop = await startWorker(cfg, () => {});

    await vi.advanceTimersByTimeAsync(10_000);
    // One listing to see what is left, and nothing to remove.
    expect(log).toEqual(['list']);
    const store = new Store(cfg.dbPath);
    try {
      // The take-down is complete (there was nothing left), so the evidence
      // that once provisioned is cleared -- which is what keeps every later
      // tick of this install off the Connect API entirely.
      expect(store.settings().PODIUM_CONNECT_TOKEN ?? '').toBe('');
    } finally {
      store.close();
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log).toEqual(['list']);
  });

  it('drops queued events rather than folding them while the setting is off', async () => {
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, { PODIUM_STABILITY: 'true', PODIUM_STABILITY_POLL_MS: '10000' });
    stop = await startWorker(cfg, () => {});
    // Two polls so the leg has watched time on it -- a leg only one poll ever
    // saw closes zero-length, and recordLegs drops those.
    await vi.advanceTimersByTimeAsync(10_000);
    status = [live({ total_bytes: 5_000_000 })];
    await vi.advanceTimersByTimeAsync(10_000);

    // A give-up error for the stream the open leg is serving -- the event the
    // ledger would charge a stall for, were the setting on.
    const writer = new Store(cfg.dbPath);
    try {
      writer.recordConnectEvents([
        {
          event: 'channel_error',
          channelKey: 'podium-test-channel-key',
          streamId: 77013,
          previousStreamId: null,
          reason: 'buffering_timeout',
          receivedAt: Date.now(),
        },
      ]);
    } finally {
      writer.close();
    }
    // The channel vanishes, as one Dispatcharr gave up on does.
    status = [];
    await vi.advanceTimersByTimeAsync(10_000);

    const store = new Store(cfg.dbPath);
    try {
      const legs = store.stabilityLegs(77013);
      expect(legs).toHaveLength(1);
      // Closed by the gone-sweep with no stall charged: the delivery was
      // dropped with the setting off, not folded.
      expect(legs[0]).toMatchObject({ ended: 'gone', stalls: 0 });
    } finally {
      store.close();
    }
  });

  it('mints a token before polling on a username/password install', async () => {
    // The regression: `headers()` sends an empty API key until a token exists,
    // and `request` only *refreshes* a token -- it never mints the first one.
    // A poller that skipped the login would 401 every ten seconds forever on
    // exactly the installs that do not use an API key.
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(url);
        if (url.includes('/api/accounts/token/')) {
          return new Response(JSON.stringify({ access: 'jwt', refresh: 'r' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/proxy/ts/status')) {
          const auth = new Headers(init?.headers).get('Authorization');
          if (auth !== 'Bearer jwt') return new Response('nope', { status: 401 });
          return new Response(JSON.stringify({ channels: status, count: status.length }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ count: 0, results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, {
      PODIUM_STABILITY: 'true',
      PODIUM_STABILITY_POLL_MS: '10000',
      DISPATCHARR_API_KEY: '',
      DISPATCHARR_USERNAME: 'u',
      DISPATCHARR_PASSWORD: 'p',
    });
    stop = await startWorker(cfg, () => {});

    await vi.advanceTimersByTimeAsync(10_000);
    status = [live({ stream_id: 77177 })];
    await vi.advanceTimersByTimeAsync(10_000);

    const store = new Store(cfg.dbPath);
    try {
      // A leg at all means the polls were authorised.
      expect(store.stabilityLegs(77013)).toHaveLength(1);
    } finally {
      store.close();
    }
    // Once per client, not once per poll: a JWT minted every ten seconds
    // forever is its own problem. Counted as "does not grow with the polls"
    // rather than as an absolute, because the pass builds its own client and
    // logs that in too.
    const tokensSoFar = calls.filter((u) => u.includes('/api/accounts/token/')).length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls.filter((u) => u.includes('/api/accounts/token/'))).toHaveLength(tokensSoFar);
  });

  it('survives a status endpoint that will not answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        if (String(input).includes('/proxy/ts/status')) throw new Error('connection refused');
        return new Response(JSON.stringify({ count: 0, results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, { PODIUM_STABILITY: 'true', PODIUM_STABILITY_POLL_MS: '10000' });
    const lines: string[] = [];
    stop = await startWorker(cfg, (m) => lines.push(m));
    await vi.advanceTimersByTimeAsync(30_000);

    // Logged and carried on: a poll that cannot be read costs one sample out
    // of a fortnight, and there is nothing here worth stopping a worker for.
    expect(lines.join('\n')).toContain('session poll failed');
  });

  it('backs off through an outage and restarts the escalation on recovery', async () => {
    let failing = true;
    const attempts: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        if (String(input).includes('/proxy/ts/status')) {
          attempts.push(Date.now());
          if (failing) throw new Error('connection refused');
          return new Response(JSON.stringify({ channels: [], count: 0 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ count: 0, results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );
    vi.useFakeTimers();
    const cfg = config();
    storeSettings(cfg, { PODIUM_STABILITY: 'true', PODIUM_STABILITY_POLL_MS: '10000' });
    const lines: string[] = [];
    stop = await startWorker(cfg, (m) => lines.push(m));

    // t=10s: attempt fails; the first failure keeps the interval, so t=20s
    // tries again and doubles the gap to 20s. t=30s therefore lands inside
    // the backoff and must not dial out at all.
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempts.length).toBe(2);
    // The escalation is on the log, not silent: an operator watching an
    // outage has to be able to tell "backing off" from "gone".
    expect(lines.join('\n')).toContain('retrying in 20s');

    failing = false;
    await vi.advanceTimersByTimeAsync(10_000); // t=40s: inside the window the second gap named
    expect(attempts.length).toBe(3);

    // Recovery reset the climb: the next failure is one interval again, not
    // the fourth doubling.
    failing = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempts.length).toBe(4);
    expect(lines.join('\n')).not.toContain('retrying in 40s');
  });
});

describe('the soak wake', () => {
  let dir: string;
  let stop: (() => void) | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-soakwake-'));
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ schema: 2, channels: [] }));
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ count: 0, results: [], channels: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    );
  });

  afterEach(async () => {
    await stop?.();
    stop = null;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('starts a pass when a soak is queued, instead of waiting out the idle sleep', async () => {
    // The regression: a settled worker had found nothing due and slept for ten
    // minutes, and a soak queued in the meantime had no way to reach it.
    vi.useFakeTimers();
    const cfg = loadConfig({ PODIUM_DATA_DIR: dir, DISPATCHARR_API_KEY: 'k' });
    const lines: string[] = [];
    stop = await startWorker(cfg, (m) => lines.push(m));
    // Let the first pass finish and the loop settle into its sleep.
    await vi.advanceTimersByTimeAsync(1_000);

    const store = new Store(cfg.dbPath);
    try {
      store.queueSoaks([{ streamId: 77013, channelId: 35200 }]);
    } finally {
      store.close();
    }
    // One heartbeat.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lines.join('\n')).toContain('soak requested; starting a pass now');
  });

  it('does not wake for a queue that was already there at startup', async () => {
    // Whatever is queued when the lock is taken is the first pass's business,
    // so it is not a wake-up -- otherwise every restart would log one.
    vi.useFakeTimers();
    const cfg = loadConfig({ PODIUM_DATA_DIR: dir, DISPATCHARR_API_KEY: 'k' });
    const store = new Store(cfg.dbPath);
    try {
      store.queueSoaks([{ streamId: 77013 }]);
    } finally {
      store.close();
    }
    const lines: string[] = [];
    stop = await startWorker(cfg, (m) => lines.push(m));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lines.join('\n')).not.toContain('soak requested');
  });
});
