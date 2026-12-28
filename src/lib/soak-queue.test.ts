/**
 * The soak queue: what a button writes and what a pass drains.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Stream } from './dispatcharr';
import { TARGETED_SOAK_SECONDS } from './playback-reports';
import type { SoakResult } from './probe';
import { soakInventory } from './soak-eligibility';
import { Store } from './store';

const done: SoakResult = {
  legs: [],
  heldMs: 1_000,
  drops: 0,
  failedDials: 0,
  unreachable: false,
  stopped: false,
};

describe('the soak queue', () => {
  let store: Store;

  beforeEach(() => {
    store = new Store(':memory:');
  });

  afterEach(() => store.close());

  it('starts empty', () => {
    expect(store.pendingSoakCount()).toEqual({ total: 0, manual: 0, now: 0, sweep: 0 });
    expect(store.pendingSoaks()).toEqual([]);
  });

  it('queues streams with the channel they came from', () => {
    expect(
      store.queueSoaks([
        { streamId: 1, channelId: 10 },
        { streamId: 2, channelId: 10 },
      ]),
    ).toBe(2);
    expect(store.pendingSoaks()).toMatchObject([
      { streamId: 1, channelId: 10, source: 'manual' },
      { streamId: 2, channelId: 10, source: 'manual' },
    ]);
  });

  it('is idempotent per stream, so a group and its channel do not double up', () => {
    store.queueSoaks([{ streamId: 1, channelId: 10 }]);
    expect(store.queueSoaks([{ streamId: 1, channelId: 10 }, { streamId: 2 }])).toBe(1);
    expect(store.pendingSoakCount().total).toBe(2);
  });

  it('keeps a re-queued stream in its original place rather than sending it to the back', () => {
    store.queueSoaks([{ streamId: 1 }]);
    store.queueSoaks([{ streamId: 2 }]);
    store.queueSoaks([{ streamId: 1 }]);
    // Pressing the button twice must not starve the earlier request.
    expect(store.pendingSoaks().map((r) => r.streamId)).toEqual([1, 2]);
  });

  it('records where a request came from', () => {
    store.queueSoaks([{ streamId: 1 }], 'sweep');
    expect(store.pendingSoaks()[0]?.source).toBe('sweep');
  });

  it('counts the two sources apart, because they drain at different times', () => {
    store.queueSoaks([{ streamId: 1 }, { streamId: 2 }], 'manual');
    store.queueSoaks([{ streamId: 3 }], 'sweep');
    expect(store.pendingSoakCount()).toEqual({ total: 3, manual: 2, now: 0, sweep: 1 });
  });

  it('hands back only the manual rows when the window is shut', () => {
    // How the window is enforced on the queue rather than only on the planner:
    // "soak everything" is queued as a sweep and waits for the hours, where a
    // request about one channel runs whenever there is capacity.
    store.queueSoaks([{ streamId: 1 }], 'sweep');
    store.queueSoaks([{ streamId: 2 }], 'manual');
    expect(store.pendingSoaks(10, { excludeSweep: true }).map((r) => r.streamId)).toEqual([2]);
    expect(store.pendingSoaks(10).map((r) => r.streamId)).toEqual([1, 2]);
  });

  it('drains oldest first and respects a limit', () => {
    store.queueSoaks([{ streamId: 3 }, { streamId: 1 }, { streamId: 2 }]);
    expect(store.pendingSoaks(2)).toHaveLength(2);
  });

  it('clears spent requests by stream', () => {
    store.queueSoaks([{ streamId: 1 }, { streamId: 2 }, { streamId: 3 }]);
    expect(store.clearSoaks([1, 3])).toBe(2);
    expect(store.pendingSoaks().map((r) => r.streamId)).toEqual([2]);
  });

  it('clears the whole queue when asked', () => {
    store.queueSoaks([{ streamId: 1 }, { streamId: 2 }]);
    expect(store.clearSoaks()).toBe(2);
    expect(store.pendingSoakCount().total).toBe(0);
  });

  it('writes nothing for an empty request', () => {
    expect(store.queueSoaks([])).toBe(0);
    expect(store.clearSoaks([])).toBe(0);
  });

  it('holds requests on partial refresh and retires only idle bulk work from a complete listing', () => {
    store.queueSoaks(
      [1, 2, 3, 4].map((streamId) => ({ streamId, streamHash: 'original' })),
      'now',
    );
    store.reportPlayback({ streamId: 3, channelId: 30, symptom: 'looping' });
    const request = store.pendingSoaks().find((row) => row.streamId === 2)!;
    expect(store.markSoakRunning(request, true)).toBe(true);
    const streams = new Map<number, Stream>([
      [4, { id: 4, providerId: 7, streamHash: 'original' } as Stream],
    ]);
    const pending = () => store.pendingSoaks();
    const partial = soakInventory(streams, new Map(), new Set());
    expect(
      pending()
        .map(partial)
        .some((hold) => hold?.obsolete),
    ).toBe(false);
    expect(partial(pending().find((row) => row.streamId === 4)!)).toEqual({
      reason: 'outside the managed catalogue',
    });
    const complete = soakInventory(
      streams,
      new Map([[7, {}]]),
      new Set([4]),
      new Set([4]),
      Date.now(),
    );
    expect(store.retireObsoleteSoaks(pending().filter((row) => complete(row)?.obsolete))).toBe(1);
    expect(store.playbackReports(30)[0]?.status).toBe('queued');
    expect(complete(pending().find((row) => row.streamId === 4)!)).toBeNull();
    // Restart recovery is called under the worker lock.
    store.interruptUnfinishedRuns();
    expect(store.retireObsoleteSoaks(pending().filter((row) => complete(row)?.obsolete))).toBe(1);
    expect(
      pending()
        .map((row) => row.streamId)
        .sort(),
    ).toEqual([3, 4]);
    expect(store.soakResults([1, 2]).size).toBe(0);
  });

  it('does not claim an old identity or retire a newer request using stale inventory', () => {
    store.queueSoaks([{ streamId: 1, streamHash: 'original' }], 'sweep');
    const request = store.pendingSoaks()[0]!;
    const streams = new Map([[1, { id: 1, providerId: 7, streamHash: 'replacement' } as Stream]]);
    const providers = new Map([[7, {}]]);
    const managed = new Set([1]);
    expect(
      soakInventory(streams, providers, managed, undefined, request.queuedAt - 1)(request),
    ).toEqual({ reason: 'stream identity changed' });
    expect(
      soakInventory(streams, providers, managed, undefined, request.queuedAt)(request)?.obsolete,
    ).toBe(true);
    expect(store.retireObsoleteSoaks([request])).toBe(1);
    store.queueSoaks([{ streamId: 1, streamHash: 'replacement' }], 'sweep');
    expect(store.markSoakRunning(request, true)).toBe(false);
    expect(store.retireObsoleteSoaks([request])).toBe(0);
    expect(store.pendingSoakCount().total).toBe(1);
  });

  it('coalesces reports, never guesses an unknown stream, and reflects cancellation', () => {
    const unknown = store.reportPlayback({ channelId: 10, streamId: null, symptom: 'looping' });
    expect(store.pendingSoaks()).toEqual([]);
    store.queueSoaks([{ streamId: 20, seconds: 60 }], 'sweep');
    const report = { channelId: 10, streamId: 20, symptom: 'looping' } as const;
    const known = store.reportPlayback(report);
    expect(store.reportPlayback(report)).toBe(known);
    expect(store.pendingSoaks(10, { excludeSweep: true })).toMatchObject([
      { streamId: 20, source: 'diagnostic', seconds: 240 },
    ]);
    expect(store.playbackReports(10)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: unknown, status: 'suggested' }),
        expect.objectContaining({ id: known, status: 'queued', occurrences: 2 }),
      ]),
    );
    store.clearSoaks([20]);
    expect(store.pendingSoaks()).toEqual([]);
    expect(store.reportPlayback(report)).toBe(known);
    expect(store.pendingSoaks()).toMatchObject([
      { streamId: 20, source: 'diagnostic', seconds: 240 },
    ]);
    expect(store.playbackReports(10).find((item) => item.id === known)).toMatchObject({
      status: 'queued',
      occurrences: 3,
    });
    store.clearSoaks([20]);
    store.queueSoaks([{ streamId: 20 }]);
    expect(store.playbackReports(10).find((item) => item.id === known)?.status).toBe('cleared');
    expect(store.reportPlayback(report)).toBe(known);
    expect(store.pendingSoaks()).toMatchObject([
      { streamId: 20, source: 'diagnostic', seconds: 240 },
    ]);
  });

  it('spends a request whose identity was back-filled while its soak ran', () => {
    // A row queued before identities were saved carries no hash. While its
    // soak is in flight, a re-queue back-fills the hash (COALESCE fills the
    // empty one). The finished soak must still spend that row: it soaked the
    // stream it planned against, and leaving the row queued would soak the
    // same stream a second time on a later pass.
    store.queueSoaks([{ streamId: 30 }], 'sweep');
    const request = store.pendingSoaks().find((row) => row.streamId === 30)!;
    expect(store.markSoakRunning(request, true)).toBe(true);
    store.queueSoaks([{ streamId: 30, streamHash: 'identified' }], 'sweep');
    expect(store.pendingSoaks()[0]).toMatchObject({ streamId: 30, streamHash: 'identified' });
    store.finishSoak(30, done, request);
    expect(store.pendingSoaks()).toEqual([]);
  });

  it('does not spend a request promoted while its soak ran', () => {
    // A promotion mid-soak (a viewer report, a baseline run) is a separate,
    // more specific request: the in-flight soak spends only the row it read.
    store.queueSoaks([{ streamId: 31 }], 'sweep');
    const request = store.pendingSoaks().find((row) => row.streamId === 31)!;
    expect(store.markSoakRunning(request, true)).toBe(true);
    store.queueSoaks([{ streamId: 31, streamHash: 'identified' }], 'viewer_failure');
    store.finishSoak(31, done, request);
    expect(store.pendingSoaks()).toMatchObject([
      { streamId: 31, source: 'viewer_failure', streamHash: 'identified' },
    ]);
  });

  it('deduplicates viewer retries even after the queue has been spent', () => {
    const now = Date.now();
    store.queueViewerDiagnostics([20, 20], now);
    expect(store.pendingSoaks()).toMatchObject([{ source: 'viewer_failure', streamId: 20 }]);
    store.clearSoaks([20]);
    store.queueViewerDiagnostics([20], now + 60_000);
    expect(store.pendingSoaks()).toEqual([]);
    expect(store.lastViewerDiagnosticAt()).toBe(now);
    store.queueSoaks([{ streamId: 20, seconds: 60 }]);
    store.queueViewerDiagnostics([20], now + 600_000);
    expect(store.pendingSoaks()).toMatchObject([{ source: 'manual', streamId: 20, seconds: 60 }]);
  });
});

describe('a baseline run', () => {
  let store: Store;

  beforeEach(() => {
    store = new Store(':memory:');
  });

  afterEach(() => store.close());

  it('drains whatever the window says, unlike a sweep', () => {
    store.queueSoaks([{ streamId: 1 }], 'now');
    store.queueSoaks([{ streamId: 2 }], 'sweep');
    // `excludeSweep` is what a shut window asks for: the baseline run is still
    // handed over, the ordinary sweep is not.
    expect(store.pendingSoaks(10, { excludeSweep: true }).map((r) => r.streamId)).toEqual([1]);
  });

  it('is counted apart from the other two', () => {
    store.queueSoaks([{ streamId: 1 }], 'now');
    store.queueSoaks([{ streamId: 2 }], 'manual');
    store.queueSoaks([{ streamId: 3 }], 'sweep');
    expect(store.pendingSoakCount()).toEqual({ total: 3, manual: 1, now: 1, sweep: 1 });
  });

  it('carries its own length', () => {
    store.queueSoaks([{ streamId: 1, seconds: 60 }], 'now');
    expect(store.pendingSoaks()[0]?.seconds).toBe(60);
  });

  it('means the setting when it carries no length', () => {
    store.queueSoaks([{ streamId: 1 }], 'manual');
    expect(store.pendingSoaks()[0]?.seconds).toBeNull();
  });

  it('promotes a stream a sweep had already queued', () => {
    // The regression this guards: on a settled install the nightly sweep has
    // already queued most of the catalogue, so a baseline run that skipped
    // rows already present would silently do almost nothing.
    store.queueSoaks([{ streamId: 1 }], 'sweep');
    store.queueSoaks([{ streamId: 1, seconds: 60 }], 'now');
    const [row] = store.pendingSoaks();
    expect(row?.source).toBe('now');
    expect(row?.seconds).toBe(60);
    expect(store.pendingSoakCount().total).toBe(1);
  });

  it('does not demote a baseline row back to a sweep', () => {
    store.queueSoaks([{ streamId: 1 }], 'now');
    store.queueSoaks([{ streamId: 1 }], 'sweep');
    expect(store.pendingSoaks()[0]?.source).toBe('now');
  });

  it('leaves a row it does not promote exactly as it is, channel and length included', () => {
    // A sweep re-queue of the whole catalogue lands on rows already waiting.
    // It promotes nothing and changes no channel -- and it must not rewrite
    // the length the pending ask carries, or the nightly sweep silently
    // shortens (or erases) a manual press and a baseline run alike. The sweep
    // batch carries the catalogue's channel ids, which can differ from the
    // channel a row was queued under, so the channel is asserted too.
    store.queueSoaks([{ streamId: 1, channelId: 7, seconds: 300 }]);
    store.queueSoaks([{ streamId: 2, channelId: 8, seconds: 60 }], 'now');
    store.queueSoaks(
      [
        { streamId: 1, channelId: 9 },
        { streamId: 2, channelId: 10 },
      ],
      'sweep',
    );
    expect(store.pendingSoaks()).toMatchObject([
      { streamId: 1, channelId: 7, source: 'manual', seconds: 300 },
      { streamId: 2, channelId: 8, source: 'now', seconds: 60 },
    ]);
  });

  it('still takes the last ask for its own kind', () => {
    // The guard above covers rows a sweep cannot promote. A sweep re-queue of
    // a row that already is a sweep is that sweep's own ask, and the newest
    // length stands.
    store.queueSoaks([{ streamId: 3 }], 'sweep');
    store.queueSoaks([{ streamId: 3, seconds: 120 }], 'sweep');
    expect(store.pendingSoaks()[0]).toMatchObject({ source: 'sweep', seconds: 120 });
  });
});

describe('a baseline run over a queued targeted request', () => {
  let store: Store;

  beforeEach(() => {
    store = new Store(':memory:');
  });

  afterEach(() => store.close());

  it('keeps a queued viewer diagnostic at its targeted length', () => {
    // "Soak everything now" re-queues the stream the viewer complaint is
    // waiting on. The row is left a diagnostic: its four-minute instrument
    // and the reported loop's sampler priority are what answer the report,
    // and the press is not an instruction about either.
    store.reportPlayback({ channelId: 10, streamId: 3, symptom: 'looping' });
    store.queueSoaks([{ streamId: 3 }], 'now');
    expect(store.pendingSoaks(10, { excludeSweep: true })).toMatchObject([
      { streamId: 3, source: 'diagnostic', seconds: TARGETED_SOAK_SECONDS },
    ]);
  });

  it('keeps the targeted length even when the run asks one', () => {
    // The fast catalogue baseline is asked as "a minute a stream"; the press
    // is not an instruction about this stream's instrument, exactly as a
    // manual re-queue asking a length does not shrink a queued diagnostic.
    store.reportPlayback({ channelId: 11, streamId: 5, symptom: 'looping' });
    store.queueSoaks([{ streamId: 5, seconds: 60 }], 'now');
    expect(store.pendingSoaks(11, { excludeSweep: true })[0]?.seconds).toBe(TARGETED_SOAK_SECONDS);
  });

  it('keeps a queued viewer-failure check at its targeted length', () => {
    // Same press, same instrument: a connect-failure diagnostic queued for the
    // window keeps its four-minute length when a baseline run sweeps over it,
    // as a sweep already does.
    store.queueViewerDiagnostics([4]);
    store.queueSoaks([{ streamId: 4 }], 'now');
    expect(store.pendingSoaks()).toMatchObject([{ streamId: 4, seconds: TARGETED_SOAK_SECONDS }]);
  });

  it('keeps the targeted length across repeated presses and sweeps', () => {
    // A queued diagnostic is not promoted at all: pressing now over it leaves
    // the row diagnostic, so the instrument and the reported loop's serial
    // sampler lane survive any number of presses and sweeps until the report
    // resolves.
    store.reportPlayback({ channelId: 12, streamId: 6, symptom: 'looping' });
    store.queueSoaks([{ streamId: 6 }], 'now');
    store.queueSoaks([{ streamId: 6, seconds: 60 }], 'now');
    expect(store.pendingSoaks(10, { excludeSweep: true })[0]).toMatchObject({
      source: 'diagnostic',
      seconds: TARGETED_SOAK_SECONDS,
    });
    store.queueSoaks([{ streamId: 6 }], 'sweep');
    expect(store.pendingSoaks()[0]).toMatchObject({
      source: 'diagnostic',
      seconds: TARGETED_SOAK_SECONDS,
      reportedLoop: true,
    });
  });
});

describe('the queue version the heartbeat wakes on', () => {
  let store: Store;

  beforeEach(() => {
    store = new Store(':memory:');
  });

  afterEach(() => store.close());

  it('changes when a stream is queued', () => {
    const before = store.soakQueueVersion();
    store.queueSoaks([{ streamId: 1 }]);
    expect(store.soakQueueVersion()).not.toBe(before);
  });

  it('changes when a waiting stream is promoted to a baseline run', () => {
    // The case the newest queue time alone would miss: a promotion keeps the
    // row's place, so every queued_at stays put -- and that is exactly what
    // "Start now" does on a settled install.
    store.queueSoaks([{ streamId: 1 }], 'sweep');
    const before = store.soakQueueVersion();
    store.queueSoaks([{ streamId: 1 }], 'now');
    expect(store.soakQueueVersion()).not.toBe(before);
  });

  it('does not change when nothing new was asked for', () => {
    store.queueSoaks([{ streamId: 1 }]);
    const before = store.soakQueueVersion();
    store.queueSoaks([{ streamId: 1 }]);
    expect(store.soakQueueVersion()).toBe(before);
  });

  it('is stable on an empty queue', () => {
    expect(store.soakQueueVersion()).toBe(store.soakQueueVersion());
  });
});
