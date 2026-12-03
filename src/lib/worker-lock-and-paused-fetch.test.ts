/**
 * Four fixes that share a theme: the worker being honest about what it is
 * doing and what it is holding.
 *
 *   - the lock owner is unique per process, so two workers cannot both hold it
 *   - a worker that finds the lock held waits instead of giving up forever
 *   - the dry-run banner reports the effective setting, not the booted one
 *   - a pass that will pause does not fetch the stream catalogue first
 */

import type Database from 'better-sqlite3';
import { spawnSync } from 'child_process';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRunner, lockOwner, startWorker } from '../worker/loop';
import { loadConfig } from './config';
import { type Activity, Pacer } from './pacer';
import { RulesSource } from './rules-source';
import { Runner } from './runner';
import { STALE_LOCK_MS, Store } from './store';

const idle: Activity = { channelIds: new Set(), idle: true };
const watching: Activity = { channelIds: new Set([5]), idle: false };

const pacer = (over = {}) =>
  new Pacer({
    maxAgeMs: 3_600_000,
    tickMs: 60_000,
    pauseWhenWatching: true,
    probeIdleProviders: false,
    probeWatchedProvider: false,
    watchedFreeSlots: 2,
    minFreeSlots: 1,
    maxSlice: 400,
    ...over,
  });

describe('lock ownership', () => {
  it('gives two processes on one host distinct owners', () => {
    const owners = new Set(Array.from({ length: 50 }, () => lockOwner()));
    expect(owners.size).toBe(50);
  });

  it('does not depend on pid or HOSTNAME, which collide across containers', () => {
    // The regression, stated as the old formula. Next's standalone server sets
    // HOSTNAME to the address it binds -- `0.0.0.0` -- so two containers report
    // the same host, and PID 7 is routine inside each. Same pid, same
    // HOSTNAME, same owner string.
    const old = (pid: number, host: string) => `${pid}@${host}`;
    expect(old(7, '0.0.0.0')).toBe(old(7, '0.0.0.0'));

    // The replacement keeps two such processes apart. `HOSTNAME` is not read at
    // all now, so setting it to the colliding value changes nothing.
    const before = process.env.HOSTNAME;
    process.env.HOSTNAME = '0.0.0.0';
    try {
      expect(lockOwner()).not.toBe(lockOwner());
    } finally {
      if (before === undefined) delete process.env.HOSTNAME;
      else process.env.HOSTNAME = before;
    }
  });

  it('does not let a second owner walk into a held lock', () => {
    // The collision mattered because `acquireLock` is deliberately reentrant
    // for the same owner: identical strings meant the second worker took a
    // live lock believing it already held it, and then both probed everything.
    const dir = mkdtempSync(join(tmpdir(), 'podium-owner-'));
    const store = new Store(join(dir, 'owner.db'));
    try {
      expect(store.acquireLock(lockOwner()).ok).toBe(true);
      expect(store.acquireLock(lockOwner()).ok).toBe(false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('unfinished-run recovery', () => {
  it('recovers a hard-terminated run once after its stale lock is taken over', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-run-recovery-'));
    const dbPath = join(dir, 'recovery.db');
    const script = `
      import { Store } from './src/lib/store.ts';
      const store = new Store(process.env.PODIUM_RECOVERY_DB);
      if (!store.acquireLock('terminated-worker').ok) process.exit(2);
      store.startRun('abandoned-run');
      process.exit(42);
    `;
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: process.cwd(),
        env: { ...process.env, PODIUM_RECOVERY_DB: dbPath },
        encoding: 'utf8',
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(42);

    const replacement = new Store(dbPath);
    try {
      // The fresh lock still belongs to the terminated worker, so a second
      // worker must wait and leave the open run alone.
      expect(replacement.acquireLock('replacement').ok).toBe(false);
      expect(replacement.recentRuns().find((run) => run.run_id === 'abandoned-run')?.outcome).toBe(
        'running',
      );
      expect(replacement.runTotals().interrupted).toBe(0);

      const db = (replacement as unknown as { db: Database.Database }).db;
      db.prepare('UPDATE worker_lock SET heartbeat = ? WHERE id = 1').run(
        Date.now() - STALE_LOCK_MS - 1,
      );
      expect(replacement.acquireLock('replacement').ok).toBe(true);

      expect(replacement.interruptUnfinishedRuns()).toBe(1);
      const row = replacement.recentRuns().find((run) => run.run_id === 'abandoned-run');
      expect(row?.outcome).toBe('interrupted');
      expect(row?.finished_at).toBeNull();
      expect(replacement.runStats(0)).toMatchObject({ passes: 1, failed: 0, interrupted: 1 });
      expect(replacement.runTotals().interrupted).toBe(1);

      // Recovery and late completion are idempotent. Keep probe counts already
      // written by the old worker, but do not replace the interrupted result,
      // invent an end time, or count its abort as a failure.
      expect(replacement.interruptUnfinishedRuns()).toBe(0);
      const aborted = {
        probed: 9,
        error: 'worker was aborted',
        failureReason: 'cancelled',
      } as const;
      replacement.finishRun('abandoned-run', aborted);
      expect(replacement.runTotals()).toMatchObject({ probed: 9, failed: 0, interrupted: 1 });
      expect(replacement.runStats(0)).toMatchObject({ probed: 9, failed: 0, interrupted: 1 });
      const late = replacement.recentRuns().find((run) => run.run_id === 'abandoned-run');
      expect(late).toMatchObject({
        outcome: 'interrupted',
        probed: 9,
        error: null,
        failure_reason: null,
      });
      expect(late?.finished_at).toBeNull();

      replacement.finishRun('abandoned-run', aborted);
      expect(replacement.runTotals()).toMatchObject({ probed: 9, failed: 0, interrupted: 1 });
      expect(replacement.runStats(0)).toMatchObject({ probed: 9, failed: 0, interrupted: 1 });
    } finally {
      replacement.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('startWorker when the lock is held', () => {
  let dir: string;
  let store: Store;
  let config: ReturnType<typeof loadConfig>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-startworker-'));
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ schema: 2, channels: [] }), 'utf8');
    config = loadConfig({ PODIUM_DATA_DIR: dir, DISPATCHARR_API_KEY: 'k' });
    // Held by somebody else, with a heartbeat fresh enough to keep.
    store = new Store(config.dbPath);
    store.acquireLock('someone-else');
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('waits for it rather than giving up, and never touches it', async () => {
    // It used to return null and never retry. A pod killed rather than shut
    // down leaves a lock less than a minute old, so its replacement declined
    // and then served the UI forever without probing anything.
    const lines: string[] = [];
    store.startRun('held-worker-run');
    const stop = await startWorker(config, (m) => lines.push(m));

    expect(typeof stop).toBe('function');
    expect(lines.join('\n')).toContain('another worker holds the lock (someone-else)');
    expect(lines.join('\n')).not.toContain('paced loop started');

    // Waiting, not holding: the lock is still the other worker's, and stopping
    // a waiter must not delete a lock it never took.
    expect(store.lockState()?.owner).toBe('someone-else');
    expect(store.recentRuns().find((run) => run.run_id === 'held-worker-run')?.outcome).toBe(
      'running',
    );
    expect(store.runTotals().interrupted).toBe(0);
    await stop();
    expect(store.lockState()?.owner).toBe('someone-else');
  });

  it('starts once the lock comes free', async () => {
    vi.useFakeTimers();
    try {
      const lines: string[] = [];
      store.startRun('released-worker-run');
      const stop = await startWorker(config, (m) => lines.push(m));
      expect(lines.join('\n')).not.toContain('paced loop started');

      store.releaseLock('someone-else');
      await vi.advanceTimersByTimeAsync(31_000);

      expect(lines.join('\n')).toContain('paced loop started (lock acquired)');
      expect(store.lockState()?.owner).not.toBe('someone-else');
      const interrupted = store.recentRuns().find((run) => run.run_id === 'released-worker-run');
      expect(interrupted?.outcome).toBe('interrupted');
      expect(interrupted?.finished_at).toBeNull();
      await stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('worker store logging', () => {
  it('routes SQLite maintenance warnings through the worker logger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-worker-store-log-'));
    let store: Store | undefined;
    try {
      writeFileSync(join(dir, 'rules.json'), JSON.stringify({ schema: 2, channels: [] }), 'utf8');
      const config = loadConfig({ PODIUM_DATA_DIR: dir, DISPATCHARR_API_KEY: 'k' });
      const lines: string[] = [];
      const workerStore = buildRunner(config, (message) => lines.push(message)).store;
      store = workerStore;

      const db = (workerStore as unknown as { db: Database.Database }).db;
      const originalPragma = db.pragma.bind(db);
      vi.spyOn(db, 'pragma').mockImplementation((statement, options) => {
        if (statement === 'optimize') throw new Error('database busy');
        return originalPragma(statement, options);
      });

      expect(() => workerStore.startRun('worker-store-log')).not.toThrow();
      expect(lines).toContain('sqlite optimize failed: Error: database busy');
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the dry-run banner', () => {
  let dir: string;
  let stop: (() => void) | null = null;
  const originalFetch = globalThis.fetch;
  const originalDryRun = process.env.PODIUM_DRY_RUN;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-dryrun-'));
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ schema: 2, channels: [] }), 'utf8');
    // The lock is free in here, so acquiring it starts a pass. None of this is
    // about the pass, and an unstubbed one reaches for a real Dispatcharr; the
    // loop is built to survive a failing pass, so failing is the cheapest stub.
    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    // `liveConfig` resolves against the real process environment rather than
    // the object handed to `loadConfig`, so an exported value out here would
    // decide the assertion instead of the stored one.
    delete process.env.PODIUM_DRY_RUN;
  });

  afterEach(async () => {
    await stop?.();
    stop = null;
    globalThis.fetch = originalFetch;
    if (originalDryRun === undefined) delete process.env.PODIUM_DRY_RUN;
    else process.env.PODIUM_DRY_RUN = originalDryRun;
    rmSync(dir, { recursive: true, force: true });
  });

  /** The environment-only config `entry.ts` builds before any setting is read. */
  const bootConfig = () => loadConfig({ PODIUM_DATA_DIR: dir, DISPATCHARR_API_KEY: 'k' });

  const storeSettings = (config: ReturnType<typeof loadConfig>, values: Record<string, string>) => {
    const s = new Store(config.dbPath);
    s.setSettings(values);
    s.close();
  };

  it('stays quiet when Settings turned the dry run off', async () => {
    const config = bootConfig();
    // The regression, stated: the booted value really is on, because the
    // default is on and the environment says nothing either way. Reading it
    // rather than the stored one is what announced a dry run on an install
    // that had been reordering channels for days.
    expect(config.PODIUM_DRY_RUN).toBe(true);
    storeSettings(config, { PODIUM_DRY_RUN: 'false' });

    const lines: string[] = [];
    stop = await startWorker(config, (m) => lines.push(m));

    expect(lines.join('\n')).toContain('paced loop started');
    expect(lines.join('\n')).not.toContain('DRY RUN');
  });

  it('still announces one when nothing has turned it off', async () => {
    const config = bootConfig();
    const lines: string[] = [];
    stop = await startWorker(config, (m) => lines.push(m));

    expect(lines.join('\n')).toContain('DRY RUN: nothing will be written to Dispatcharr');
  });
});

describe('a settings save wakes the sleeping loop', () => {
  let dir: string;
  let stop: (() => void) | null = null;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-wake-'));
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ schema: 2, channels: [] }), 'utf8');
    // Same reasoning as the dry-run banner tests: the pass itself is not what
    // is under test, and a failing one is the cheapest to observe.
    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await stop?.();
    stop = null;
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The environment-only config `entry.ts` builds before any setting is read. */
  const bootConfig = () => loadConfig({ PODIUM_DATA_DIR: dir, DISPATCHARR_API_KEY: 'k' });

  const storeSettings = (config: ReturnType<typeof loadConfig>, values: Record<string, string>) => {
    const s = new Store(config.dbPath);
    s.setSettings(values);
    s.close();
  };

  it('starts a pass within one beat of a save, without waiting out the idle back-off', async () => {
    // A pass reads its config at the top, so before this existed a save waited
    // for the natural next pass -- on a settled install, the idle back-off
    // away. "Pause while anyone is watching" saved at 9am could sit until the
    // worker next happened to wake, which is the opposite of what the person
    // at the form asked for.
    const config = bootConfig();
    const lines: string[] = [];
    stop = await startWorker(config, (m) => lines.push(m));

    // Let the boot pass settle into its wait. Two heartbeats pass first, and
    // neither may start a pass: acquire() recorded the version already on the
    // table, so nothing has moved.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lines.join('\n')).not.toContain('settings changed; starting a pass now');

    // A save from the UI: any stored write moves settingsVersion().
    storeSettings(config, { PODIUM_MAX_SLICE: '77' });

    // One heartbeat is all it should take.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lines.join('\n')).toContain('settings changed; starting a pass now');
  });

  it('records the version at acquire, so what is stored then is not a wake-up', async () => {
    // Settings stored before the worker starts are its boot config, not news;
    // waking on them would buy a pointless second pass every boot.
    const config = bootConfig();
    storeSettings(config, { PODIUM_MAX_SLICE: '77' });

    const lines: string[] = [];
    stop = await startWorker(config, (m) => lines.push(m));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(lines.join('\n')).not.toContain('starting a pass now');
  });
});

describe('a pass that will pause does not fetch the catalogue', () => {
  let dir: string;
  let store: Store;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-paused-'));
    store = new Store(join(dir, 'paused.db'));
    const tmp = join(dir, 'rules.json.tmp');
    writeFileSync(tmp, JSON.stringify({ schema: 2, defaults: {}, channels: [] }), 'utf8');
    renameSync(tmp, join(dir, 'rules.json'));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Records every path the client asks for; reports one viewer if `watching`. */
  function stubDispatcharr(busy: boolean) {
    const paths: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      paths.push(new URL(url).pathname);
      const body = url.includes('/accounts/token/')
        ? { access: 'a', refresh: 'r' }
        : url.includes('/proxy/stats/')
          ? {
              live: { channels: [], count: 0 },
              vod: { vod_connections: [], total_connections: 0 },
              catchup: {
                timeshift_sessions: busy
                  ? [{ channel_id: 1, connections: [{ m3u_profile_id: 12 }] }]
                  : [],
                total_connections: busy ? 1 : 0,
              },
            }
          : url.includes('/m3u/accounts/')
            ? { count: 1, next: null, results: [{ id: 5, name: 'P', max_streams: 3 }] }
            : { count: 0, next: null, results: [] };
      return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      } as Response;
    }) as unknown as typeof fetch;
    return paths;
  }

  const runner = () =>
    new Runner({
      config: () => loadConfig({ PODIUM_DATA_DIR: dir, DISPATCHARR_API_KEY: 'k' }),
      store,
      rules: new RulesSource(join(dir, 'rules.json')),
    });

  it('skips the stream catalogue when someone is watching catch-up only', async () => {
    const paths = stubDispatcharr(true);
    const summary = await runner().runOnce();

    expect(summary.paused).toBe(true);
    expect(store.recentRuns()).toEqual([]);
    // The whole point: 22,000 streams across 44 pages, fetched and then thrown
    // away, at the exact moment Dispatcharr is busy serving the viewer.
    expect(paths).not.toContain('/api/channels/streams/');
    expect(paths).toContain('/api/channels/channels/');
    expect(paths).toContain('/proxy/stats/');
  });

  it('still fetches it when nobody is watching', async () => {
    const paths = stubDispatcharr(false);
    const summary = await runner().runOnce();

    expect(summary.paused).toBe(false);
    expect(paths).toContain('/api/channels/streams/');
  });
});

describe('Pacer.pausedByActivity', () => {
  it('agrees with laneLimits, which is the point of splitting it out', () => {
    for (const [p, activity] of [
      [pacer(), watching],
      [pacer(), idle],
      [pacer({ pauseWhenWatching: false }), watching],
      [pacer({ pauseWhenWatching: false }), idle],
    ] as Array<[Pacer, Activity]>) {
      // When it says the pass is settled, the lane map is empty whatever the
      // viewer counts -- which is exactly what lets the caller skip fetching
      // the streams those counts come from.
      if (p.pausedByActivity(activity)) {
        expect(p.laneLimits(new Map([['1:0', 3]]), activity, new Map()).size).toBe(0);
        expect(p.laneLimits(new Map([['1:0', 3]]), activity, new Map([['1:0', 99]])).size).toBe(0);
      }
    }
  });

  it('is false when nobody is watching', () => {
    expect(pacer().pausedByActivity(idle)).toBe(false);
  });

  it('is false when the operator turned pausing off', () => {
    expect(pacer({ pauseWhenWatching: false }).pausedByActivity(watching)).toBe(false);
  });

  it('is true when someone is watching', () => {
    expect(pacer().pausedByActivity(watching)).toBe(true);
  });
});

describe('stop drains the pass in flight', () => {
  let dir: string;
  let stop: (() => Promise<void>) | null = null;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-drain-'));
    writeFileSync(join(dir, 'rules.json'), JSON.stringify({ schema: 2, channels: [] }), 'utf8');
  });

  afterEach(async () => {
    await stop?.();
    stop = null;
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  });

  /** The lock row, read through a second handle the way an observer would. */
  const lockHeldBy = (config: ReturnType<typeof loadConfig>): string | null => {
    const s = new Store(config.dbPath);
    try {
      return s.lockState()?.owner ?? null;
    } finally {
      s.close();
    }
  };

  it('lets the pass settle before closing the store', async () => {
    // The pass only has something in flight once it reaches for the stream
    // catalogue, so every earlier endpoint -- token, activity, provider
    // accounts -- answers normally and this one holds. Before that point the
    // pass can end paused without dialling out at all, which is precisely the
    // state where the old close-on-the-spot stop was fine.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.fetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/channels/streams/')) {
        await held;
        throw new Error('offline');
      }
      const body = url.includes('/accounts/token/')
        ? { access: 'a', refresh: 'r' }
        : url.includes('/proxy/stats/')
          ? {
              live: { channels: [] },
              vod: { vod_connections: [] },
              catchup: { timeshift_sessions: [] },
            }
          : {
              count: 1,
              next: null,
              results: [
                {
                  id: 7,
                  name: 'Provider A',
                  max_streams: 5,
                  profiles: [{ id: 70, name: 'Default', is_default: true, is_active: true }],
                },
              ],
            };
      return {
        ok: true,
        status: 200,
        json: async () => body,
        text: async () => JSON.stringify(body),
      } as Response;
    }) as unknown as typeof fetch;

    const config = loadConfig({ PODIUM_DATA_DIR: dir, DISPATCHARR_API_KEY: 'k' });
    // The loop resolves its config from the environment plus the settings
    // table, not from the object above -- paths are all that object is read
    // for. Without a stored credential the pass pauses before it fetches
    // anything, and there would be nothing in flight to drain.
    const seed = new Store(config.dbPath);
    seed.setSettings({ DISPATCHARR_API_KEY: 'k' });
    seed.close();
    const lines: string[] = [];
    stop = await startWorker(config, (m) => lines.push(m));

    // Wait until the pass is demonstrably mid-flight: the lock is held by the
    // worker, which happens the instant it starts.
    const deadline = Date.now() + 2_000;
    while (lockHeldBy(config) === null && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(lockHeldBy(config)).not.toBeNull();

    const stopFn = stop;
    if (!stopFn) throw new Error('worker did not start');
    const stopped = stopFn();
    let settled = false;
    void stopped.then(() => {
      settled = true;
    });
    // One real beat of the event loop: enough for the old shape -- close on
    // the spot -- to already have happened.
    await new Promise((r) => setTimeout(r, 25));
    expect(settled).toBe(false);

    release();
    await stopped;
    expect(settled).toBe(true);
    // Released, not merely closed: the drain ran to the end of its sequence.
    expect(lockHeldBy(config)).toBeNull();
  });
});
