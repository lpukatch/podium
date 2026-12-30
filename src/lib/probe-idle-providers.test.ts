/**
 * Yielding per provider instead of per pass.
 *
 * The plain pause treats "somebody is watching" as a property of the house.
 * It is really a property of one provider account, and the difference is not
 * academic: a single DVR recording, or a stream left running by accident,
 * stopped every check on a live install for nine hours -- 523 passes that
 * fetched the channel list, saw one session, and went back to sleep. The
 * providers nobody was on had spare connections the whole time.
 *
 * The mode's safety rests entirely on knowing which provider a viewer is on,
 * so most of what is tested here is what happens when that is not knowable.
 */

import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config';
import { type Activity, busyUnknown, Pacer, viewersByProvider } from './pacer';
import * as probes from './probe';
import { RulesSource } from './rules-source';
import { laneBudgets, Runner } from './runner';
import { Store } from './store';
import type { ProviderLogin } from './variants';

const idle: Activity = { channelIds: new Set(), idle: true };
const watching: Activity = { channelIds: new Set([5]), idle: false };

const pacer = (over = {}) =>
  new Pacer({
    maxAgeMs: 3_600_000,
    tickMs: 60_000,
    pauseWhenWatching: true,
    probeIdleProviders: true,
    probeWatchedProvider: false,
    watchedFreeSlots: 2,
    minFreeSlots: 1,
    maxSlice: 400,
    ...over,
  });

/** Two providers, one lane each: 7 is being watched, 8 is not. */
const base = new Map([
  ['7:0', 3],
  ['8:0', 5],
]);
const providerOf = new Map([
  ['7:0', 7],
  ['8:0', 8],
]);

/** The pair `probeIdleProviders` needs, with the lane->provider map above. */
const yielding = (
  attributed: Array<[string, number]>,
  providers = providerOf,
  allSessionsPlaced = true,
) => ({
  providerOf: providers,
  attributedByLane: new Map(attributed),
  allSessionsPlaced,
});

describe('laneLimits with probeIdleProviders', () => {
  it('keeps the unwatched provider open and yields the watched one', () => {
    // 8 keeps all 5: nobody is on it, so it owes no courtesy reserve. 7 is not
    // shrunk to its spare capacity, it is closed: the point is to stay off the
    // account entirely, not to compete politely on it.
    const limits = pacer().laneLimits(
      base,
      watching,
      new Map([['7:0', 1]]),
      yielding([['7:0', 1]]),
    );
    expect([...limits]).toEqual([['8:0', 5]]);
  });

  it('keeps a one-connection provider nobody is watching open', () => {
    // The report this was fixed from: watching one big account took the
    // reserve off every other account too, and 1 - 0 - 1 = 0 closed every
    // single-connection provider for as long as the viewer stayed.
    const limits = pacer().laneLimits(
      new Map([...base, ['9:0', 1]]),
      watching,
      new Map([['7:0', 1]]),
      yielding([['7:0', 1]], new Map([...providerOf, ['9:0', 9]])),
    );
    expect(limits.get('9:0')).toBe(1);
  });

  it('closes a watched provider’s other logins too', () => {
    // Lanes are per login but a viewer occupies the account, so yielding is
    // decided one level up from the arithmetic. `7:2` carries no viewer of its
    // own and would look free if this were judged lane by lane.
    const limits = pacer().laneLimits(
      new Map([...base, ['7:2', 4]]),
      watching,
      new Map([['7:0', 1]]),
      yielding([['7:0', 1]], new Map([...providerOf, ['7:2', 7]])),
    );
    expect([...limits.keys()]).toEqual(['8:0']);
  });

  it('pauses everything when no viewer can be charged to a provider', () => {
    // Dispatcharr named no M3U profile for the session, so no lane shows an
    // attributed viewer while the read says somebody is watching. The mode
    // cannot avoid a provider it cannot identify, so it does not pretend to.
    expect(pacer().laneLimits(base, watching, new Map(), yielding([])).size).toBe(0);
  });

  it('pauses everything when the activity probe itself failed', () => {
    // `busyUnknown` is a viewer nothing can be charged to by construction --
    // the same shape as the case above, which is why the emptiness of the
    // count is the test rather than a flag on the read.
    expect(pacer().laneLimits(base, busyUnknown(), new Map(), yielding([])).size).toBe(0);
  });

  it('pauses everything when the lane map cannot be attributed at all', () => {
    expect(pacer().laneLimits(base, watching, new Map([['7:0', 1]])).size).toBe(0);
  });

  it('pauses everything when a lane carrying a viewer names no provider', () => {
    // One unplaceable lane is enough. It might be the account being watched.
    const limits = pacer().laneLimits(
      base,
      watching,
      new Map([['7:0', 1]]),
      yielding([['7:0', 1]], new Map([['8:0', 8]])),
    );
    expect(limits.size).toBe(0);
  });

  it('skips a lane whose provider is unknown, while others carry on', () => {
    const limits = pacer().laneLimits(
      new Map([...base, ['9:0', 5]]),
      watching,
      new Map([['7:0', 1]]),
      yielding([['7:0', 1]]),
    );
    expect([...limits.keys()]).toEqual(['8:0']);
  });

  it('is unchanged while nobody is watching', () => {
    // No viewers, so no reserve and no yielding: a max_streams=1 provider must
    // still be checkable.
    const limits = pacer().laneLimits(new Map([['7:0', 1]]), idle, new Map(), yielding([]));
    expect(limits.get('7:0')).toBe(1);
  });

  it('pauses everything when one viewer of several cannot be placed', () => {
    // The attributed counts are non-empty -- 7 is named -- so the busy set
    // looks perfectly usable. It is not: the second viewer could be sitting on
    // 8, and probing it on the strength of the first is exactly the collision
    // the pause exists to avoid.
    const limits = pacer().laneLimits(
      base,
      watching,
      new Map([['7:0', 1]]),
      yielding([['7:0', 1]], providerOf, false),
    );
    expect(limits.size).toBe(0);
  });

  it('does nothing when the pause it relaxes is switched off', () => {
    // Pausing off already means "compete on every lane's own capacity", and
    // this setting only ever relaxes a pause. Provider 7 keeps 3 - 1 - 1 = 1,
    // and the generous viewer counts are the right input for that. 8 has no
    // viewer and so no reserve.
    const limits = pacer({ pauseWhenWatching: false }).laneLimits(
      base,
      watching,
      new Map([['7:0', 1]]),
      yielding([['7:0', 1]]),
    );
    expect([...limits]).toEqual([
      ['7:0', 1],
      ['8:0', 5],
    ]);
  });

  it('reserves on every provider when a viewer cannot be placed', () => {
    // With pausing off nothing yields, but the reserve still has to land on
    // the account the viewer is on -- and an unplaced viewer could be on any.
    const limits = pacer({ pauseWhenWatching: false }).laneLimits(
      base,
      watching,
      new Map([['7:0', 1]]),
      yielding([['7:0', 1]], providerOf, false),
    );
    expect([...limits]).toEqual([
      ['7:0', 1],
      ['8:0', 4],
    ]);
  });
});

describe('one viewer must not mark every provider busy', () => {
  /**
   * The bug the first cut shipped with, in the shape that produced it.
   *
   * A Podium channel exists to carry the same programme from several
   * providers, so a watched channel normally has a stream from every one of
   * them. `viewersByProvider` counts a viewer against each of those providers
   * -- correct for a budget, since any of them *could* be the one serving it
   * -- and `laneBudgets` then hands the unattributed remainder to each
   * provider's default lane. Read as identity, that says all four accounts are
   * busy. On the live install every pass logged `lanes {}` and paused, which
   * is precisely the stall the mode exists to prevent, now with the catalogue
   * fetch paid for on the way to it.
   */
  const login = (profileId: number): ProviderLogin => ({
    id: 0,
    dispatcharrProfileId: profileId,
    name: 'default',
    rewrite: null,
    maxStreams: 3,
    currentViewers: 0,
    isDefault: true,
    xtreamCodes: false,
  });

  const budgets = () =>
    laneBudgets(
      new Map([
        [7, [login(70)]],
        [8, [login(80)]],
      ]),
      // The watched channel carries a stream from both providers, so both are
      // credited with the one viewer.
      new Map([
        [7, 1],
        [8, 1],
      ]),
      // Dispatcharr, however, named exactly one: the session is on 7.
      new Map([[70, 1]]),
    );

  it('charges the phantom to the budget but not to the identity', () => {
    const { viewers, attributed } = budgets();
    expect(viewers.get('8:0')).toBe(1);
    expect(attributed.get('8:0')).toBe(0);
    expect(attributed.get('7:0')).toBe(1);
  });

  it('yields only the provider Dispatcharr named', () => {
    const { base: laneBase, viewers, attributed, provider } = budgets();
    const limits = pacer().laneLimits(laneBase, watching, viewers, {
      providerOf: provider,
      attributedByLane: attributed,
      allSessionsPlaced: true,
    });
    // 8 stays open at 3 - 0 attributed = 3. Charging it the phantom as well
    // would leave 2, and a one-connection provider none.
    expect([...limits]).toEqual([['8:0', 3]]);
  });
});

describe('pausedByActivity with probeIdleProviders', () => {
  it('no longer settles the pass on the activity read alone', () => {
    // Which providers to avoid is derived from per-lane viewer counts, and
    // those come from the stream catalogue the shortcut exists to skip. The
    // mode gives that saving up on purpose.
    expect(pacer().pausedByActivity(watching)).toBe(false);
    expect(pacer({ probeIdleProviders: false }).pausedByActivity(watching)).toBe(true);
  });

  it('still says no when nobody is watching', () => {
    expect(pacer().pausedByActivity(idle)).toBe(false);
  });
});

describe('a watching pass, end to end', () => {
  let dir: string;
  let store: Store;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-idle-providers-'));
    store = new Store(join(dir, 'idle.db'));
    const tmp = join(dir, 'rules.json.tmp');
    writeFileSync(tmp, JSON.stringify({ schema: 2, defaults: {}, channels: [] }), 'utf8');
    renameSync(tmp, join(dir, 'rules.json'));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * One viewer, on provider 5's default profile. Provider 6 is untouched.
   * `profileId` of null is the unattributable session.
   */
  function stubDispatcharr(profileId: number | null | 'idle', streamViewers = 0) {
    const paths: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      paths.push(new URL(url).pathname);
      const session: Record<string, unknown> = { channel_id: 1 };
      if (typeof profileId === 'number') session.m3u_profile_id = profileId;
      const body = url.includes('/accounts/token/')
        ? { access: 'a', refresh: 'r' }
        : url.includes('/proxy/stats/')
          ? {
              live:
                profileId === 'idle'
                  ? { channels: [], count: 0 }
                  : { channels: [session], count: 1 },
              vod: { vod_connections: [] },
              catchup: { timeshift_sessions: [] },
            }
          : url.includes('/m3u/accounts/')
            ? {
                count: 2,
                next: null,
                results: [
                  {
                    id: 5,
                    name: 'Watched',
                    max_streams: 3,
                    profiles: [{ id: 12, name: 'Default', is_default: true, is_active: true }],
                  },
                  {
                    id: 6,
                    name: 'Spare',
                    max_streams: 3,
                    profiles: [{ id: 13, name: 'Default', is_default: true, is_active: true }],
                  },
                ],
              }
            : url.includes('/api/channels/streams/') && streamViewers > 0
              ? {
                  count: 1,
                  next: null,
                  results: [
                    { id: 100, url: 'http://p/s', m3u_account: 5, current_viewers: streamViewers },
                  ],
                }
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

  const runner = (env: Record<string, string> = {}, log?: (m: string) => void) =>
    new Runner({
      log,
      config: () =>
        loadConfig({
          PODIUM_DATA_DIR: dir,
          DISPATCHARR_API_KEY: 'k',
          PODIUM_PROBE_IDLE_PROVIDERS: 'true',
          ...env,
        }),
      store,
      rules: new RulesSource(join(dir, 'rules.json')),
    });

  it('carries on, and pays the catalogue fetch it used to skip', async () => {
    const paths = stubDispatcharr(12);
    const summary = await runner().runOnce();

    expect(summary.paused).toBe(false);
    // The saving the plain pause makes, deliberately given up: the lanes to
    // leave alone cannot be worked out without these.
    expect(paths).toContain('/api/channels/streams/');
    expect(paths).toContain('/proxy/stats/');
  });

  it('skips repeated catalogues for completed no-op passes until refresh, activity, or due time changes', async () => {
    const paths = stubDispatcharr(12);
    const worker = runner();
    const first = await worker.runOnce();
    expect(first.paused).toBe(false);
    expect(first.deferred).toBe(0);
    expect(first.probed).toBe(0);

    const crawls = () => paths.filter((path) => path === '/api/channels/streams/').length;
    const statusChecks = () => paths.filter((path) => path === '/proxy/stats/').length;
    const crawlsBefore = crawls();
    const statusBefore = statusChecks();
    const runsBefore = store.recentRuns().length;

    const second = await worker.runOnce();
    const third = await worker.runOnce();
    expect(second.paused).toBe(false);
    expect(third.paused).toBe(false);
    // Activity is still checked every pass; the stream catalogue is not.
    expect(statusChecks()).toBe(statusBefore + 2);
    expect(crawls()).toBe(crawlsBefore);
    expect(store.recentRuns()).toHaveLength(runsBefore);

    // Explicit refresh forces the crawl again.
    store.setRefreshMark(-1);
    await worker.runOnce();
    expect(crawls()).toBe(crawlsBefore + 1);

    // Next pass settles back into the cache; due time expiring forces a crawl.
    await worker.runOnce();
    expect(crawls()).toBe(crawlsBefore + 1);
    worker.lastRun = { ...worker.lastRun!, nextDueAt: Date.now() - 1 };
    await worker.runOnce();
    expect(crawls()).toBe(crawlsBefore + 2);
  });

  it('does not treat a capacity-paused pass with deferred === 0 as a completed no-op', async () => {
    const paths = stubDispatcharr(null);
    const worker = runner();
    const first = await worker.runOnce();
    expect(first.paused).toBe(true);
    expect(first.deferred).toBe(0);

    const crawlsBefore = paths.filter((path) => path === '/api/channels/streams/').length;
    const second = await worker.runOnce();
    expect(second.paused).toBe(true);
    expect(paths.filter((path) => path === '/api/channels/streams/').length).toBe(crawlsBefore + 1);
  });

  it('skips repeated catalogues for deferred-only work until capacity or due time changes', async () => {
    const paths = stubDispatcharr(12);
    const worker = runner();
    const previous = await worker.runOnce();
    // The previous planner's deferred-only result is the gate's input contract.
    worker.lastRun = {
      ...previous,
      probed: 0,
      runnableBacklog: 0,
      deferred: 5,
      soakBacklog: 0,
      nextDueAt: Date.now() + 60_000,
      nextEligibleAt: null,
    };
    const crawls = () => paths.filter((path) => path === '/api/channels/streams/').length;
    const before = crawls();
    const runs = store.recentRuns().length;
    expect((await worker.runOnce()).paused).toBe(true);
    expect((await worker.runOnce()).paused).toBe(true);
    expect(crawls()).toBe(before);
    expect(store.recentRuns()).toHaveLength(runs);
    worker.lastRun = { ...worker.lastRun!, nextDueAt: Date.now() - 1 };
    await worker.runOnce();
    expect(crawls()).toBe(before + 1);
  });

  it('skips the catalogue after a working pass leaves only capacity-deferred work', async () => {
    const paths = stubDispatcharr(12);
    const worker = runner();
    const previous = await worker.runOnce();
    worker.lastRun = {
      ...previous,
      probed: 1,
      runnableBacklog: 0,
      deferred: 5,
      soakBacklog: 0,
      nextDueAt: Date.now() + 60_000,
      nextEligibleAt: null,
    };

    const crawls = () => paths.filter((path) => path === '/api/channels/streams/').length;
    const before = crawls();

    expect((await worker.runOnce()).paused).toBe(true);
    expect(crawls()).toBe(before);
  });

  it('keeps the stream catalogue across unchanged passes for a later activity change', async () => {
    const firstPaths = stubDispatcharr(12);
    const worker = runner();
    const previous = await worker.runOnce();
    expect(firstPaths).toContain('/api/channels/streams/');
    worker.lastRun = {
      ...previous,
      probed: 0,
      runnableBacklog: 0,
      deferred: 5,
      soakBacklog: 0,
      nextDueAt: null,
      nextEligibleAt: null,
    };
    const unchangedPaths = stubDispatcharr(12);
    expect((await worker.runOnce()).paused).toBe(true);
    expect((await worker.runOnce()).paused).toBe(true);
    expect(unchangedPaths).not.toContain('/api/channels/streams/');

    const paths = stubDispatcharr(13);
    await worker.runOnce();
    expect(paths).not.toContain('/api/channels/streams/');
    expect(paths).toContain('/proxy/stats/');
  });

  it('restores idle provider capacity without using viewer counts from the cached listing', async () => {
    stubDispatcharr(12, 1);
    const messages: string[] = [];
    const worker = runner({}, (message) => messages.push(message));
    const previous = await worker.runOnce();
    worker.lastRun = {
      ...previous,
      runnableBacklog: 0,
      deferred: 5,
      nextDueAt: null,
      nextEligibleAt: null,
    };

    const paths = stubDispatcharr('idle');
    await worker.runOnce();
    expect(paths).toContain('/proxy/stats/');
    expect(paths).not.toContain('/api/channels/streams/');
    const reuseLog = messages.find((message) => message.includes('reused 1 streams'));
    expect(reuseLog).toMatch(/catalogue fetched \d+s ago/);
    expect(reuseLog).toContain('"5:0":3');
  });

  it.each(['refresh', 'soak', 'config', 'due time'])(
    're-fetches after a %s change',
    async (change) => {
      stubDispatcharr(12);
      const env: Record<string, string> = {};
      const worker = runner(env);
      const previous = await worker.runOnce();
      worker.lastRun = {
        ...previous,
        probed: 0,
        runnableBacklog: 0,
        deferred: 5,
        soakBacklog: 0,
        nextDueAt: change === 'due time' ? Date.now() - 1 : null,
        nextEligibleAt: null,
      };
      if (change === 'refresh') store.setRefreshMark(-1);
      if (change === 'soak') store.queueSoaks([{ streamId: 1, channelId: 1 }]);
      if (change === 'config') env.PODIUM_MAX_AGE_MS = '123456';
      const paths = stubDispatcharr(13);
      await worker.runOnce();
      expect(paths).toContain('/api/channels/streams/');
    },
  );

  it('pauses, and says why, when the session names no profile', async () => {
    const messages: string[] = [];
    const paths = stubDispatcharr(null);
    const summary = await runner({}, (m) => messages.push(m)).runOnce();

    expect(summary.paused).toBe(true);
    // "No spare provider capacity" would send an operator to look at
    // max_streams, which is not the problem and cannot be the fix.
    expect(messages.join('\n')).toContain('did not say which provider');
    expect(paths).toContain('/api/channels/streams/');
  });

  it('still short-circuits when the lever is off', async () => {
    const paths = stubDispatcharr(12);
    const summary = await runner({ PODIUM_PROBE_IDLE_PROVIDERS: 'false' }).runOnce();

    expect(summary.paused).toBe(true);
    expect(paths).not.toContain('/api/channels/streams/');
  });

  it('attributes a viewer on an earlier channel when a stream is shared across channels', () => {
    // Stream 100 appears on both channel 5 and channel 9. Watching channel 5
    // must still charge provider 7 even though channel 9 appeared later in the
    // channel catalogue.
    const counts = viewersByProvider(
      [{ providerId: 7, currentViewers: 0, channelIds: [5, 9] }],
      watching,
    );
    expect(counts.get(7)).toBe(1);
  });

  /**
   * One due stream per provider, one rule covering both. The viewer sits on
   * provider 5, so its lane is yielded entirely; provider 6's lane stays open.
   * The pass probes 6's stream to a verdict and defers 5's on capacity --
   * partial progress, which is the state the hand-written summaries in the
   * gate tests above imitate and the planner could never produce before.
   */
  function stubTwoStreams() {
    const paths: string[] = [];
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      paths.push(new URL(url).pathname);
      const body = url.includes('/accounts/token/')
        ? { access: 'a', refresh: 'r' }
        : url.includes('/proxy/stats/')
          ? {
              live: { channels: [{ channel_id: 1, m3u_profile_id: 12 }], count: 1 },
              vod: { vod_connections: [] },
              catchup: { timeshift_sessions: [] },
            }
          : url.includes('/m3u/accounts/')
            ? {
                count: 2,
                next: null,
                results: [
                  {
                    id: 5,
                    name: 'Watched',
                    max_streams: 3,
                    profiles: [{ id: 12, name: 'Default', is_default: true, is_active: true }],
                  },
                  {
                    id: 6,
                    name: 'Spare',
                    max_streams: 3,
                    profiles: [{ id: 13, name: 'Default', is_default: true, is_active: true }],
                  },
                ],
              }
            : url.includes('/api/channels/channels/')
              ? {
                  count: 1,
                  next: null,
                  results: [{ id: 1, name: 'ESPN', streams: [100, 200] }],
                }
              : url.includes('/api/channels/streams/')
                ? {
                    count: 2,
                    next: null,
                    results: [
                      {
                        id: 100,
                        name: 'ESPN',
                        url: 'http://p/watched',
                        m3u_account: 5,
                        stream_hash: 'hw',
                      },
                      {
                        id: 200,
                        name: 'ESPN',
                        url: 'http://p/spare',
                        m3u_account: 6,
                        stream_hash: 'hs',
                      },
                    ],
                  }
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

  it('counts no runnable backlog after a pass that served its whole slice', async () => {
    writeFileSync(
      join(dir, 'rules.json'),
      JSON.stringify({
        schema: 2,
        defaults: {},
        channels: [{ channel_id: 1, aliases: ['ESPN'] }],
      }),
      'utf8',
    );
    const paths = stubTwoStreams();
    const worker = runner();
    vi.spyOn(probes, 'probe').mockImplementation(async () => ({
      ...probes.DEAD,
      alive: true,
      width: 1920,
      height: 1080,
      bitrateKbps: 8000,
      elapsedMs: 1,
      error: '',
    }));
    // The ranking write is noise here: what matters is that the pass moved no
    // Dispatcharr state, so the next pass reads as catalogue-unchanged.
    vi.spyOn(
      worker as unknown as {
        reorder: (
          client: unknown,
          channelId: number,
          entries: unknown[],
          counters: Record<string, number>,
          log: (m: string) => void,
        ) => Promise<void>;
      },
      'reorder',
    ).mockResolvedValue(undefined);

    const first = await worker.runOnce();
    expect(first.paused).toBe(false);
    // Sanity on the shape: one stream served, its provider partner deferred
    // on capacity, and the ranking write mocked away.
    expect(first.probed).toBe(1);
    expect(first.deferred).toBe(1);
    expect(first.reordered).toBe(0);
    // The served stream has a fresh verdict; the deferred one is not runnable.
    // Counting the served one used to report 1 here, which held both
    // catalogue-reuse gates shut after partial progress.
    expect(first.runnableBacklog).toBe(0);

    const crawls = () => paths.filter((path) => path === '/api/channels/streams/').length;
    const before = crawls();
    const second = await worker.runOnce();
    expect(second.paused).toBe(true);
    expect(crawls()).toBe(before);
    vi.restoreAllMocks();
  });

  it('keeps counting streams whose probes all failed', async () => {
    // The mirror guard for the refinement: a probe that blows up settles with
    // no verdict, so the stream is still due and still runnable. Dropping it
    // from the backlog would let nextWait idle-sleep past work a lane existed
    // for, which is exactly what the counter exists to prevent.
    writeFileSync(
      join(dir, 'rules.json'),
      JSON.stringify({
        schema: 2,
        defaults: {},
        channels: [{ channel_id: 1, aliases: ['ESPN'] }],
      }),
      'utf8',
    );
    stubTwoStreams();
    vi.spyOn(probes, 'probe').mockRejectedValue(new Error('boom'));
    const summary = await runner().runOnce();

    expect(summary.probed).toBe(0);
    expect(summary.deferred).toBe(1);
    expect(summary.runnableBacklog).toBe(1);
    vi.restoreAllMocks();
  });
});
