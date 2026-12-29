/**
 * The paced loop, as a library rather than a CLI.
 *
 * Each tick asks whether there is spare provider capacity and how far behind
 * the freshness target we are, then does that much work. When someone is
 * watching it does nothing and comes back later; when the house is asleep it
 * runs as hard as the provider limits allow.
 *
 * Split out from the CLI entrypoint so the single-container start path can run
 * it in-process alongside the web server, and so it can be tested without
 * spawning a process.
 */

import { randomUUID } from 'crypto';
import { hostname } from 'os';
import { normaliseBaseUrl } from '../lib/base-url';
import { type Config, loadConfig } from '../lib/config';
import {
  deprovisionConnectEvents,
  ensureConnectToken,
  provisionConnectEvents,
} from '../lib/connect';
import { MAX_CONNECT_EVENT_AGE_MS, toLedgerEvents } from '../lib/connect-events';
import { publishContentStats } from '../lib/content-publication';
import { DispatcharrClient, type LiveChannel } from '../lib/dispatcharr';
import { errorText } from '../lib/error-text';
import { createWebhook, sweepDegraded, type Webhook } from '../lib/notify';
import { activityOptions } from '../lib/probe-routing';
import { RulesSource } from '../lib/rules-source';
import { Runner, type RunSummary } from '../lib/runner';
import { cachedCatalogue } from '../lib/server/state';
import { resolveEnv } from '../lib/settings';
import { SOAK_CONTENT_RETRY_MS } from '../lib/soak-content';
import { parseSoakWindow } from '../lib/soak-plan';
import { type Leg, makeStabilityTracker, type SessionSample } from '../lib/stability';
import { Store } from '../lib/store';
import { reconcileTeamarrPenalties } from '../lib/teamarr-penalties';
import {
  requestPenaltyRecheck,
  runTeamarrPenaltyAutomation,
  teamarrPenaltiesEnabled,
  teamarrPenaltyRecovered,
} from '../lib/teamarr-penalty-automation';
import { DEFER_RETRY_MS, syncToTeamarr } from '../lib/teamarr-sync';
import { viewerDiagnosticTargets, viewerPlaybackMatcher } from '../lib/viewer-diagnostics';

export type Log = (message: string) => void;

/**
 * How long stop() waits for an in-flight pass to settle before it closes the
 * store under it. Bounded, because a wedged pass must not hold shutdown open:
 * the entrypoint force-exits two seconds after a signal either way, so this
 * is the drain's whole budget, not a courtesy the pass can outlive.
 */
const STOP_DRAIN_MS = 1_500;

/** Ceiling on the session poller's outage backoff. */
const MAX_POLL_BACKOFF_MS = 300_000;

/** Local wall-clock time, which is how a run is identified in the UI and logs. */
function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString();
}

/**
 * How long to wait before the next pass.
 *
 * A pass fetches every channel and stream from Dispatcharr -- seconds of work
 * against a live install -- so running one every minute when every verdict is
 * cached and nothing has expired is load that can only ever report "nothing to
 * do". When that is the case, sleep until the earliest moment the answer could
 * actually differ, bounded by the idle cap so a stream the provider added in
 * the meantime is still picked up.
 *
 * The pass records the times at which the answer can change without operator input:
 *
 *   - `nextDueAt`  -- the earliest cached verdict falling due for a re-probe.
 *   - `nextEligibleAt` -- when a programme gate opens, the guide refreshes,
 *     or local content evidence needs another ordering decision.
 *
 * This used to ask a much blunter question -- "did the pass hold anything back
 * for a reason the clock could clear?" -- and if so kept the base cadence. That
 * is true on any install with event channels in it essentially all the time,
 * which meant the idle sleep never once ran: measured on a live install, 450
 * consecutive passes, 378 of them (84%) fetching 22,486 streams to do nothing,
 * and not a single one of them sleeping. Waiting until the specific instant
 * something turns eligible holds the same guarantee -- no channel is probed
 * later than it would have been -- without the once-a-minute crawl.
 *
 * The cadence is only kept when the pass did work, when work is still pending,
 * or when there is genuinely nothing to aim at -- no cached verdict and no grid
 * to refresh, which is a fresh install rather than a settled one.
 */
export function nextWait(
  config: Config,
  summary: RunSummary | null,
  nextDueAt: number | null,
  now = Date.now(),
): { waitMs: number; idle: boolean } {
  const base = Math.max(config.PODIUM_TICK_MS, 1_000);
  if (!summary || summary.paused) return { waitMs: base, idle: false };
  // `runnableBacklog` is the one that matters when a pass probed nothing but
  // had something to probe: an aborted run, or probes that all failed, leave
  // real work outstanding that no wake-up time above would ever describe.
  const worked =
    summary.probed > 0 ||
    summary.reordered > 0 ||
    summary.deferred > 0 ||
    summary.runnableBacklog > 0 ||
    // Soaks it could start and has not. `?? 0` because a summary from a
    // runner that predates the field must still sleep rather than spin.
    (summary.soakBacklog ?? 0) > 0;
  if (worked) return { waitMs: base, idle: false };

  const wakes = [nextDueAt, summary.nextEligibleAt].filter((at): at is number => at !== null);
  if (wakes.length === 0) return { waitMs: base, idle: false };

  const cap = Math.max(config.PODIUM_IDLE_MAX_MS, base);
  const waitMs = Math.min(Math.max(Math.min(...wakes) - now, base), cap);
  return { waitMs, idle: waitMs > base };
}

export function buildRunner(
  config: Config,
  log: Log,
): {
  runner: Runner;
  store: Store;
  liveConfig: () => Config;
  webhook: Webhook;
  rules: RulesSource;
} {
  const rules = new RulesSource(config.rulesPath, log);
  const loaded = rules.get();
  if (!loaded.present) {
    log(`no rules file at ${config.rulesPath} yet -- nothing to check until one exists`);
  }

  const store = new Store(config.dbPath, log);
  const pruned = store.prune();
  if (pruned > 0) log(`pruned ${pruned} stale cache rows`);

  // Resolved per run against the settings table, so an edit in the UI takes
  // effect on the next pass. Paths are deliberately not settable, so reading
  // dbPath/rulesPath from the boot config stays correct.
  let lastVersion = -1;
  const liveConfig = (): Config => {
    const version = store.settingsVersion();
    if (version !== lastVersion) {
      lastVersion = version;
      if (version > 0) log('settings changed; reloaded');
    }
    return loadConfig(resolveEnv(process.env, store.settings()));
  };

  const webhook = createWebhook(liveConfig, log);
  return {
    store,
    liveConfig,
    webhook,
    rules,
    runner: new Runner({ config: liveConfig, store, rules, notify: webhook, log }),
  };
}

/**
 * Identity for the worker lock. Must be unique per process, forever.
 *
 * This used to be `${pid}@${process.env.HOSTNAME}`, which is neither unique nor
 * the hostname. Next's standalone server sets HOSTNAME to the address it binds
 * -- `0.0.0.0` -- so in the single-container image every container reports the
 * same host, and PIDs restart low inside each one. Two containers landing on
 * the same PID (7 is routine) produced *identical* owner strings, and
 * `Store.acquireLock` skips its held-by-someone-else check when the owner
 * matches: the second worker would take a live lock believing it already held
 * it, and then both would probe every stream twice and race each other's
 * reorders into Dispatcharr -- the exact outcome the lock exists to prevent.
 *
 * `os.hostname()` is the real container hostname whatever the web server did to
 * the environment, and the random suffix separates two processes on one host
 * even when the PID has been reused.
 */
export function lockOwner(): string {
  return `${hostname()}/${process.pid}/${randomUUID().slice(0, 8)}`;
}

/**
 * How often to retry a lock somebody else holds.
 *
 * Comfortably inside the 120s staleness window `acquireLock` uses, so a worker
 * waiting on a dead holder takes over within a tick or so of the lock going
 * stale rather than at some arbitrary later point.
 */
const LOCK_RETRY_MS = 30_000;

/**
 * Start the paced loop. Returns a stop function.
 *
 * Only one worker may hold the lock -- two would double-probe every stream and
 * race each other's reorders into Dispatcharr. A lock whose heartbeat has gone
 * stale is taken over, so a SIGKILLed worker does not wedge the next start.
 *
 * A worker that finds the lock held **waits for it rather than giving up**. It
 * used to return null and never retry, which is a silent total loss of function
 * in the one case that matters: a pod killed rather than shut down (OOM, node
 * failure) leaves its lock behind with a heartbeat under a minute old, so the
 * replacement -- which boots in seconds -- finds the lock fresh, declines, and
 * then serves the UI forever without ever probing anything. `/api/health` still
 * answers `ok`, because the web half genuinely is fine. Retrying costs one
 * SQLite read every 30s and turns that into a pause of at most the staleness
 * window.
 */
export async function startWorker(config: Config, log: Log): Promise<() => Promise<void>> {
  const { runner, store, liveConfig, webhook, rules } = buildRunner(config, log);

  const owner = lockOwner();
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let beat: ReturnType<typeof setInterval> | null = null;
  let holding = false;
  // When a heartbeat last confirmed the lock. A loss drains the legs to
  // this instant, not to the beat that found out: the interim holder's own
  // legs begin at its first poll after acquiring, and it can only have
  // acquired once this beat was STALE_LOCK_MS old, so nothing after it was
  // ours to bill. Draining to Date.now() credited the whole interregnum to
  // both workers.
  let lastBeatAt = 0;
  let waited = false;
  // A pass is in flight. `tick` reschedules itself, so nothing normally
  // re-enters it -- but a re-check request can now arrive mid-pass and ask it
  // to run again, and two concurrent passes would double-probe every stream
  // and race each other's reorders into Dispatcharr, which is the whole reason
  // for the worker lock.
  let running = false;
  // The pass in flight, if any. `running` gates re-entry; this is what stop()
  // waits on, so an in-flight pass settles before the store closes under it.
  let pass: Promise<void> | null = null;
  let wakeRequested = false;
  let lastMark = 0;
  // The soak queue's equivalent of `lastMark`. A string rather than a number
  // because the thing it watches has two parts -- see `soakQueueVersion`.
  let lastSoakVersion = '';
  // The settings table's equivalent -- `settingsVersion()` moves whenever any
  // stored setting is written. Watched so a save from the UI reaches a
  // sleeping worker in one beat instead of whenever the next pass fell due.
  let lastSettingsVersion = 0;
  let lastChannelPauses = '';
  const channelPauseVersion = () => JSON.stringify([...store.channelPauses()]);
  // Guards re-entry the way `running` does for a pass: the push fetches a
  // catalogue and scores it twice, so two at once would race each other into
  // Teamarr's whole-set replacement.
  let syncing = false;
  let publishingContent: Promise<void> | null = null;
  let contentPublishFailed = false;
  // The stability ledger's half of the loop. `tracker` holds the legs still
  // open, so it must outlive any one poll; `polling` keeps a slow poll from
  // being overlapped by the next interval, which would hand the tracker two
  // samples out of order and read the older one as a session going backwards.
  const tracker = makeStabilityTracker();
  let viewerEvidence: { at: number; channels: LiveChannel[]; source: string } | null = null;
  let polling = false;
  let sessionTimer: ReturnType<typeof setInterval> | null = null;
  // Consecutive poll failures and the earliest instant a retry is worth
  // dialling: an outage should not buy a failed attempt and a log line every
  // interval. Reset by the first poll that lands.
  let pollFailures = 0;
  let pollNextAt = 0;
  // Held across polls so the JWT is not re-fetched every ten seconds, and
  // rebuilt whenever the credentials it was built from change -- or after a
  // failure, which is the cheapest way to recover from a token this client
  // cannot refresh.
  let client: DispatcharrClient | null = null;
  let clientLogin: Promise<void> | null = null;
  let clientSignature = '';
  // Whether the previous pass threw. Run-failed notifications fire on the
  // transition into failing, not per retry: an outage fails every tick, and
  // the consumer needs the first news, not the fiftieth copy of it. Cleared
  // by the next pass that completes.
  let lastPassFailed = false;

  /**
   * Read live, so changing the check interval in the UI takes effect on the
   * next pass. Falls back to the boot value if settings are momentarily
   * unloadable -- an unreadable config must not stop the loop.
   */
  const currentConfig = (): Config => {
    try {
      return liveConfig();
    } catch {
      return config;
    }
  };

  /**
   * The client the session poller reads through, built once and kept.
   *
   * Rebuilt only when the credentials change, so a settings edit takes effect
   * on the next poll without the ten-second timer paying a handshake each time.
   *
   * The login is explicit and happens exactly once per client, which matters
   * more than it looks. On a username/password install `headers()` sends an
   * empty API key until a token exists, and `request` only *refreshes* a token
   * -- it never mints the first one. A poller that skipped this would 401 every
   * ten seconds forever and record nothing, on precisely the installs that do
   * not use an API key. It is a no-op when only a key is configured.
   */
  const sessionClient = async (live: Config): Promise<DispatcharrClient> => {
    // JSON rather than a joined string: no separator can appear inside a
    // quoted field, so there is no character a credential could contain that
    // would make two different configurations hash alike.
    const signature = JSON.stringify([
      live.DISPATCHARR_URL,
      live.DISPATCHARR_API_KEY,
      live.DISPATCHARR_USERNAME,
      live.DISPATCHARR_PASSWORD,
    ]);
    if (!client || signature !== clientSignature) {
      const next = new DispatcharrClient(live.DISPATCHARR_URL, {
        apiKey: live.DISPATCHARR_API_KEY,
        username: live.DISPATCHARR_USERNAME,
        password: live.DISPATCHARR_PASSWORD,
      });
      client = next;
      clientSignature = signature;
      // Inside the rebuild, and before the client is handed out: a failed
      // login leaves `client` null so the next poll starts over rather than
      // reusing an unauthenticated one forever.
      clientLogin = next.login().catch((error) => {
        if (client === next) client = null;
        throw error;
      });
    }
    const connected = client;
    await clientLogin;
    return connected;
  };

  const checkContentPublication = (): void => {
    if (publishingContent || !holding || stopping) return;
    const live = currentConfig();
    if (!live.hasCredentials || live.PODIUM_DRY_RUN || !live.PODIUM_WRITE_STATS) return;
    const enabled = live.PODIUM_PUBLISH_CONTENT_STATS;
    const eligibility = rules.get().eligibility;
    const canWrite = () => {
      if (!holding || stopping) return false;
      const current = currentConfig();
      return (
        current.hasCredentials &&
        !current.PODIUM_DRY_RUN &&
        current.PODIUM_WRITE_STATS &&
        current.DISPATCHARR_URL === live.DISPATCHARR_URL &&
        current.PODIUM_PUBLISH_CONTENT_STATS === enabled &&
        (!enabled || rules.get().eligibility === eligibility)
      );
    };
    publishingContent = publishContentStats(
      () => sessionClient(live),
      store,
      live.DISPATCHARR_URL,
      eligibility,
      enabled,
      canWrite,
      log,
    )
      .then(
        (failures) => failures > 0,
        () => true,
      )
      .then((failed) => {
        if (failed && !contentPublishFailed) log('Advisory content stats sync failed; will retry.');
        contentPublishFailed = failed;
      })
      .finally(() => {
        publishingContent = null;
      });
  };

  /**
   * Deliveries queued by the web half, taken even when there is nothing to
   * fold them into.
   *
   * The events feature can be off while the table still fills -- turned off
   * after Dispatcharr was already subscribed, or on an install whose ledger
   * is off entirely. Either way the webhook keeps writing, so the poller
   * keeps consuming: one delete per poll is the whole cost, where a table
   * left to grow is a slow leak with no reader.
   */
  const takeAndDropConnectEvents = (): void => {
    try {
      store.takeConnectEvents(MAX_CONNECT_EVENT_AGE_MS);
    } catch (error) {
      log(`could not drop connect events: ${errorText(error)}`);
    }
  };

  /**
   * Make Dispatcharr's event subscriptions match the settings, from either
   * side: converge them while the feature is on, take Podium's down once it
   * is off.
   *
   * Converging rather than create-once -- see `provisionConnectEvents` -- but
   * throttled, because each pass costs one listing against Dispatcharr and
   * the answer only changes when the settings or the token do. Five minutes
   * bounds how long a subscription somebody broke in Dispatcharr's UI stays
   * broken, and how long a failed pass waits before its retry. The signature
   * records the last *attempt*, not the last success: a Dispatcharr that is
   * briefly unreachable -- or too old to have the Connect API at all -- is
   * retried on the next window rather than on every poll, while a settings
   * change still acts at once.
   *
   * The off side exists because the setting has to mean something at
   * Dispatcharr's end too: a subscription left delivering after the operator
   * turned `PODIUM_CONNECT_EVENTS` off would keep the ledger charging from
   * events nobody asked for, and nothing else ever removes it. Only installs
   * that once provisioned pay for the pass -- the token provisioning wrote is
   * the evidence, and a clean take-down clears it again -- so an install that
   * never opted in never calls the Connect API at all.
   *
   * Failures log and retry on the next window: a Dispatcharr that is briefly
   * unreachable costs the ledger nothing -- the poller keeps scoring -- and
   * is not worth a crash or a faster retry loop.
   */
  let connectSignature = '';
  let lastConnectAttempt = 0;
  const CONNECT_SYNC_MS = 5 * 60_000;
  const noteConnectSync = (live: Config, wanted: boolean, error: string | null): void => {
    try {
      store.recordConnectSync(
        {
          wanted,
          podiumUrl: live.PODIUM_CONNECT_URL,
          dispatcharrUrl: live.DISPATCHARR_URL,
        },
        error,
      );
    } catch (failure) {
      log(`could not record connect status: ${errorText(failure)}`);
    }
  };
  const maybeSyncConnectEvents = async (): Promise<void> => {
    if (stopping) return;
    const live = currentConfig();
    if (!live.DISPATCHARR_URL.trim()) return;
    // The stability switch is part of wanted, not an accident: the events
    // exist to charge the ledger, and with no ledger a subscription can only
    // deliver rows for the drain to drop.
    const wanted =
      live.PODIUM_CONNECT_EVENTS && live.PODIUM_CONNECT_URL.trim() !== '' && live.PODIUM_STABILITY;
    let token = '';
    if (wanted) {
      try {
        const stored = (store.settings().PODIUM_CONNECT_TOKEN ?? '').trim();
        token = ensureConnectToken(stored);
        if (token !== stored) {
          // A generated token lands in the settings table -- the same place the
          // UI-entered Dispatcharr credential lives, and the one place the
          // receiver route can read it. This write bumps settingsVersion, which
          // the web half notices on its next read -- and which this worker's own
          // settings watcher notices too, buying one spare pass. The loop cannot
          // tell that a write was its own; a pass that re-reads the same config
          // is the cheap price of watching the one table both halves share.
          store.setSettings({ PODIUM_CONNECT_TOKEN: token });
        }
      } catch (error) {
        log(`connect events: could not read the settings: ${errorText(error)}`);
        noteConnectSync(live, wanted, 'Could not prepare Connect credentials; check worker logs');
        return;
      }
    } else {
      try {
        // Nothing to take down unless a previous pass provisioned: the token
        // is written by provisioning and outlives it in the settings.
        if ((store.settings().PODIUM_CONNECT_TOKEN ?? '').trim() === '') return;
      } catch (error) {
        log(`connect events: could not read the settings: ${errorText(error)}`);
        noteConnectSync(live, wanted, 'Could not read Connect settings; check worker logs');
        return;
      }
    }
    const signature = JSON.stringify([
      wanted,
      live.DISPATCHARR_URL,
      live.PODIUM_CONNECT_URL,
      token,
      process.env.PODIUM_AUTH_TOKEN ?? '',
    ]);
    const now = Date.now();
    if (signature === connectSignature && now - lastConnectAttempt < CONNECT_SYNC_MS) {
      return;
    }
    lastConnectAttempt = now;
    connectSignature = signature;
    try {
      const poller = await sessionClient(live);
      if (wanted) {
        const result = await provisionConnectEvents(poller, {
          podiumUrl: live.PODIUM_CONNECT_URL,
          token,
        });
        const touched = [...result.created, ...result.updated, ...result.removed];
        if (touched.length > 0) log(`connect events: ${touched.join(', ')}`);
      } else {
        const removed = await deprovisionConnectEvents(poller);
        if (removed.length > 0) log(`connect events: removed ${removed.join(', ')}`);
        // The take-down is complete and the deliveries have stopped, so the
        // evidence that once provisioned is stale: clearing it returns this
        // install to the silence of one that never opted in.
        store.setSettings({ PODIUM_CONNECT_TOKEN: null });
      }
      noteConnectSync(live, wanted, null);
    } catch (error) {
      log(`connect events sync failed: ${errorText(error)}`);
      noteConnectSync(
        live,
        wanted,
        'Could not reconcile Dispatcharr subscriptions; check worker logs',
      );
    }
  };

  let reconcilingPenalties: Promise<void> | undefined;
  let penaltyAuditAt = -Infinity;
  let penaltyEvidencePending = false;
  const checkPenalties = (newEvidence = false) => {
    penaltyEvidencePending ||= newEvidence;
    if (stopping || !holding || reconcilingPenalties) return;
    const live = currentConfig();
    if (!live.PODIUM_TEAMARR_URL.trim()) return;
    // Cleanup must run even when the normal Teamarr sync schedule is off.
    reconcilingPenalties = (async () => {
      const target = normaliseBaseUrl(live.PODIUM_TEAMARR_URL, 'Teamarr');
      const shouldAbort = () =>
        !holding ||
        stopping ||
        currentConfig().PODIUM_TEAMARR_URL !== live.PODIUM_TEAMARR_URL ||
        currentConfig().DISPATCHARR_URL !== live.DISPATCHARR_URL;
      const enabledNow = () => teamarrPenaltiesEnabled(currentConfig());
      const now = Date.now();
      const pending = store
        .teamarrPenalties(target)
        .filter(({ state }) => state !== 'removed' && state !== 'conflict');
      const catalogue = pending.some(
        ({ state, expiresAt }) =>
          (state === 'active' || state === 'adding') && expiresAt > Date.now(),
      )
        ? cachedCatalogue(live.cataloguePath)
        : null;
      if (enabledNow()) {
        for (const row of pending) {
          if (
            row.nextCheckAt !== undefined &&
            row.nextCheckAt <= now &&
            requestPenaltyRecheck(store, row, catalogue, now)
          ) {
            store.saveTeamarrPenalty({ ...row, nextCheckAt: now + SOAK_CONTENT_RETRY_MS });
          }
        }
        if (now - penaltyAuditAt >= (penaltyEvidencePending ? 30_000 : SOAK_CONTENT_RETRY_MS)) {
          penaltyAuditAt = now;
          penaltyEvidencePending = false;
          await runTeamarrPenaltyAutomation(store, live, shouldAbort, enabledNow);
          return;
        }
      }
      if (!pending.length) return;
      await reconcileTeamarrPenalties(store, {
        target,
        source: live.DISPATCHARR_URL,
        catalogue,
        shouldAbort,
        shouldRemove: (row) => !enabledNow() || teamarrPenaltyRecovered(store, row),
      });
    })()
      .catch(() => log('Could not reconcile Teamarr penalties; will retry.'))
      .finally(() => {
        reconcilingPenalties = undefined;
      });
  };

  const tick = async (): Promise<void> => {
    // `holding` as well as `stopping`: a pass that was in flight when the lock
    // was lost still runs to the end, and must not book a successor.
    if (stopping || running || !holding) return;
    running = true;
    // Cleared on the way in, so a request that lands *during* this pass is
    // still honoured below even though this pass may already have planned
    // around it. The cost of the extra pass is one catalogue crawl; the cost
    // of dropping it is a button that silently does nothing.
    wakeRequested = false;
    const startedAt = Date.now();
    let summary: RunSummary | null = null;
    try {
      summary = await runner.runOnce();
      if (!summary.paused) {
        log(
          `pass at ${clock(startedAt)} took ${(summary.elapsedMs / 1000).toFixed(1)}s: ` +
            `${summary.probed} probed, ${summary.cached} cached, ${summary.dead} dead, ` +
            `${summary.reordered} reordered, ${summary.unchanged} already in order, ` +
            // Only when it happened. Removal is off by default, and a "0
            // removed" on every line of a log nobody has enabled it in is
            // noise -- but the one pass that does remove something must say so
            // where the operator is already looking.
            (summary.removed > 0 ? `${summary.removed} removed, ` : '') +
            `${summary.skipped} skipped`,
        );
        // Biggest bucket first, ties by name: the same order the progress page
        // uses, and it keeps the line stable between passes so a diff in the
        // log is a real change rather than a reshuffle.
        const held = Object.entries(summary.heldBack).sort(
          (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
        );
        if (held.length > 0) {
          log(`held back: ${held.map(([why, n]) => `${n} ${why}`).join(', ')}`);
        }
        // Degraded-channel transitions, diffed against the durable tracking
        // state. Over the whole managed catalogue, not over what this pass
        // happened to probe: a pass that drained one provider's lane still
        // changed the verdicts every channel carrying that provider runs on.
        // One query and one small state-table read; the sends themselves are
        // fire-and-forget, so this adds no network time to the pass.
        const swept = sweepDegraded(store, webhook, Date.now());
        if (swept.announced > 0 || swept.recovered > 0) {
          log(`webhook: ${swept.announced} channel(s) down, ` + `${swept.recovered} recovered`);
        }
        lastPassFailed = false;
      }
    } catch (error) {
      // A failed pass must not kill the loop -- the next tick retries.
      const message = errorText(error);
      log(`pass at ${clock(startedAt)} failed: ${message}`);
      // Once per failing streak. Sent on the way into the streak, so a
      // consumer learns of an outage when it starts rather than once a
      // minute for as long as it lasts.
      if (!lastPassFailed) webhook.send({ event: 'run_failed', error: message });
      lastPassFailed = true;
    }
    // Before the reschedule and with nothing awaited in between, so
    // `checkWake` cannot see a pass that has finished but not yet booked its
    // successor and start a second one on top of it.
    running = false;
    if (summary?.contentObserved) checkPenalties(true);
    if (!stopping && holding) {
      const live = currentConfig();
      // The pass reports this, not the cache: it is the only place that knows
      // which expiring verdicts belong to a channel a pass would actually probe.
      const { waitMs, idle } = wakeRequested
        ? { waitMs: 0, idle: false }
        : nextWait(live, summary, summary?.nextDueAt ?? null);
      const nextAt = Date.now() + waitMs;
      // Told to the UI as well as the log: "when does it next run" was
      // unanswerable from the progress page before.
      runner.noteNextRun(nextAt);
      log(idle ? `nothing due; sleeping until ${clock(nextAt)}` : `next pass at ${clock(nextAt)}`);
      timer = setTimeout(() => {
        pass = tick();
      }, waitMs);
    }
  };

  /**
   * Push the fitted rules to Teamarr when one is due.
   *
   * Rides the heartbeat rather than a timer of its own, for the same reason
   * `checkWake` does: the interval is read live, so turning the schedule on in
   * the UI takes effect within 30 seconds instead of on the next restart.
   *
   * Due-ness is measured from the last *attempt*, not the last successful
   * push. A refusal is a completed decision -- the guard did its job -- and
   * retrying it every 30 seconds would fetch a catalogue each time to reach
   * the same conclusion.
   */
  const checkSync = (): void => {
    if (stopping || !holding || syncing) return;
    const live = currentConfig();
    if (!live.PODIUM_TEAMARR_SYNC || !live.PODIUM_TEAMARR_URL.trim()) return;
    let lastAt = 0;
    let lastDeferred = false;
    try {
      const last = store.teamarrSync();
      lastAt = last?.ranAt ?? 0;
      lastDeferred = (last?.outcome as { deferred?: boolean } | null)?.deferred === true;
    } catch {
      // An unreadable row must not stop the loop; the next beat asks again.
      return;
    }
    // A deferral is an attempt, so it moves the clock like any other -- which
    // would hand a push deferred at breakfast to tomorrow, at the same
    // unhelpful hour, forever. Retry it within the hour instead, which walks
    // the schedule towards a window where the guard can actually see something.
    // Never *slower* than the configured interval: an install that syncs more
    // often than hourly is not made to wait longer by a deferral.
    const wait = lastDeferred
      ? Math.min(DEFER_RETRY_MS, live.PODIUM_TEAMARR_SYNC_MS)
      : live.PODIUM_TEAMARR_SYNC_MS;
    if (Date.now() - lastAt < wait) return;

    syncing = true;
    void (async () => {
      try {
        // Handed to the push so a lock lost mid-sync stops it at the write:
        // a deposed worker must not race the new holder into Teamarr.
        const outcome = await syncToTeamarr(store, live, {
          scheduled: true,
          shouldAbort: () => !holding || stopping,
        });
        store.saveTeamarrSync(outcome);
        if (outcome.pushed) {
          log(
            `pushed ${outcome.rules?.total ?? 0} rules to Teamarr ` +
              `(${outcome.rules?.replaced ?? 0} updated in place); agreement ` +
              `${outcome.before?.agreed}/${outcome.before?.channels} -> ` +
              `${outcome.after?.agreed}/${outcome.after?.channels}`,
          );
        } else {
          log(
            `Teamarr push did not write: ${outcome.error ?? outcome.reason ?? 'no reason given'}`,
          );
        }
      } catch (error) {
        // Recorded as well as logged, so a push that has been failing all week
        // is visible on the Quality page rather than only in a rotated log.
        try {
          store.saveTeamarrSync({
            at: Date.now(),
            pushed: false,
            error: String(error).slice(0, 300),
          });
        } catch {
          // Nothing further to do; the next beat retries the whole thing.
        }
        log(`Teamarr push failed: ${String(error)}`);
      } finally {
        syncing = false;
      }
    })();
  };

  /**
   * Notice a re-check somebody asked for and bring the next pass forward.
   *
   * The marks are read from SQLite rather than pushed, because the web half and
   * the worker are separate processes in the split deployment and only
   * accidentally the same one in the shipped image -- the database is the only
   * channel that works for both. It rides the heartbeat, which was already
   * paying a write every 30s, so the whole mechanism costs one extra read of a
   * table with at most a handful of rows in it.
   *
   * That 30s is the worst-case latency on the button, and it is the reason this
   * exists at all: a settled install sleeps up to PODIUM_IDLE_MAX_MS between
   * passes, so without it a re-check queued at 9am could sit untouched until
   * whenever the next verdict happened to fall due.
   */
  const checkWake = (): void => {
    if (stopping || !holding) return;
    let mark: number;
    try {
      mark = store.refreshMarksVersion();
    } catch {
      // A transient read failure must not take the loop down; the next beat
      // asks again.
      return;
    }
    if (mark <= lastMark) return;
    lastMark = mark;
    wakeRequested = true;
    // A pass already in flight books the follow-up itself, from the flag above.
    if (running) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    log('re-check requested; starting a pass now');
    pass = tick();
  };

  /**
   * Sample Dispatcharr's live sessions and write the legs that have closed.
   *
   * On its own timer rather than on the 30-second heartbeat, and that is the
   * whole reason it exists as separate machinery: the failure it records runs
   * in tens of seconds, so a heartbeat-paced sample would miss most of the
   * legs it is meant to measure. See `PODIUM_STABILITY_POLL_MS`.
   *
   * Only while the lock is held. Two workers sampling would double-count every
   * failover -- each would see the same stream change and write its own leg --
   * and the ledger's whole output is a rate, which doubling silently ruins.
   * The lock is already the answer to that question for probing, and it is the
   * same answer here.
   *
   * Every failure path leads to the same place: log it and come back next
   * interval. A poll that cannot be read costs one sample out of a fortnight,
   * and there is nothing here worth stopping a worker for.
   */
  const pollSessions = async (): Promise<void> => {
    if (stopping || !holding || polling) return;
    const live = currentConfig();
    if (!live.PODIUM_STABILITY || !live.DISPATCHARR_URL.trim()) {
      viewerEvidence = null;
      // Turned off mid-session: close what is open rather than leaving legs
      // to be silently abandoned, and do it once -- `drain` empties the
      // tracker, so the next poll finds nothing to do. The subscription comes
      // down with it -- the ledger is what the events were for -- and any
      // deliveries already queued are taken and dropped: with no tracker to
      // fold them into, leaving them queued would only grow the table for a
      // ledger that is off.
      flushLegs(tracker.drain(Date.now()));
      await maybeSyncConnectEvents();
      takeAndDropConnectEvents();
      return;
    }
    // An outage should not buy a failed attempt and a log line every
    // interval: the catch below escalates the gap, and this is where a poll
    // inside that gap is skipped. The disabled-stability path above is
    // deliberately not gated -- it drains the tracker and touches no network.
    if (Date.now() < pollNextAt) return;
    polling = true;
    try {
      const probeAgent = live.PODIUM_PROBE_CLIENT_USER_AGENT.trim();
      const evidenceSource = JSON.stringify([live.DISPATCHARR_URL, probeAgent]);
      const collectViewerEvidence = Boolean(
        live.PODIUM_CONNECT_EVENTS && live.PODIUM_CONNECT_URL.trim() && probeAgent,
      );
      const scheduleViewerDiagnostics =
        collectViewerEvidence && Boolean(parseSoakWindow(live.PODIUM_SOAK_WINDOW));
      // Converge Dispatcharr's subscriptions first: a delivery that only
      // starts flowing after this poll is one sample later than it had to be,
      // where a subscription left broken is a ledger that never hears about
      // failures at all -- and one left delivering after the setting went
      // off is a ledger that keeps charging from events nobody asked for.
      await maybeSyncConnectEvents();
      // Dispatcharr's own account of what just broke, folded in ahead of the
      // poll's samples. An event is an instant and a sample is a later one,
      // so events first keeps leg time running forward; drained underneath
      // the same lock the poll holds, or two workers would each take half the
      // deliveries and fold half a failure each. Only while the setting is
      // on: with it off, deliveries still in flight from a subscription the
      // take-down has not yet reached are dropped rather than folded. And
      // only while the lock is still ours: a poll suspended across a takeover
      // must not take deliveries the interim holder would have folded --
      // against a tracker keepLock just emptied they would fold to nothing
      // (`observeEvents` skips events with no leg) after being taken, lost
      // to both workers.
      if (live.PODIUM_CONNECT_EVENTS) {
        if (holding) {
          const events = store.takeConnectEvents(MAX_CONNECT_EVENT_AGE_MS);
          if (events.length > 0) {
            flushLegs(tracker.observeEvents(toLedgerEvents(events)));
            if (scheduleViewerDiagnostics && viewerEvidence?.source === evidenceSource) {
              const now = Date.now();
              store.queueViewerDiagnostics(
                viewerDiagnosticTargets(events, viewerEvidence, now),
                now,
              );
            }
          }
        }
      } else {
        takeAndDropConnectEvents();
      }
      const poller = await sessionClient(live);
      const at = Date.now();
      if (
        holding &&
        !stopping &&
        collectViewerEvidence &&
        viewerEvidence?.source === evidenceSource
      ) {
        const matches = viewerPlaybackMatcher(viewerEvidence, at);
        if (matches) {
          try {
            store.matchViewerBuffering(live.DISPATCHARR_URL, viewerEvidence.at, at, matches);
          } catch (error) {
            log(`could not match viewer buffering events: ${errorText(error)}`);
          }
        }
      }
      const channels = await poller.liveChannels(undefined, {
        ...activityOptions(live),
        ...(collectViewerEvidence && { viewerEvidenceUserAgent: probeAgent }),
      });
      if (holding && !stopping) {
        try {
          store.recordLivePlayback(live.DISPATCHARR_URL, at, channels);
        } catch (error) {
          log(`could not record live playback diagnostics: ${errorText(error)}`);
        }
      }
      viewerEvidence = collectViewerEvidence ? { at, channels, source: evidenceSource } : null;
      const samples: SessionSample[] = channels.map((channel) => ({
        at,
        channelKey: channel.key,
        channelId: channel.channelId,
        sessionKey: channel.startedAt,
        streamId: channel.streamId,
        state: channel.state,
        healthy: channel.healthy,
        totalBytes: channel.totalBytes,
        clientCount: channel.clientCount,
      }));
      // The same test the playback record above applies. A poll that was
      // suspended across a takeover resumes after keepLock has drained the
      // tracker, and observing these samples would open fresh legs on the
      // emptied tracker: legs the interim holder is already writing its own
      // version of. The first poll after re-acquiring the lock then folds
      // them -- billing the whole interregnum a second time, as watch time
      // when the session survived it and as a phantom failover when it did
      // not. The samples are not lost, only left to the worker that owns
      // them: the interim holder polls the same sessions itself.
      if (holding) {
        flushLegs(tracker.observe(samples, at));
      }
      // A poll that landed ends the outage; the next failure escalates from
      // one interval again rather than resuming the old climb.
      pollFailures = 0;
      pollNextAt = 0;
    } catch (error) {
      viewerEvidence = null;
      // Debug-ish by nature but logged plainly: an install whose credentials
      // have gone stale would otherwise show an empty ledger and no reason.
      // The retry gap doubles per consecutive failure, from the poll interval
      // up to a ceiling -- the shape that once filled a log with a refused
      // connection every ten seconds through a Dispatcharr restart, at the
      // cost of at most doubling the ledger's blind window.
      pollFailures += 1;
      const base = Math.max(currentConfig().PODIUM_STABILITY_POLL_MS, 1_000);
      const backoffMs = Math.min(base * 2 ** (pollFailures - 1), MAX_POLL_BACKOFF_MS);
      pollNextAt = Date.now() + backoffMs;
      log(
        `session poll failed: ${errorText(error)}` +
          (backoffMs > base ? `; retrying in ${Math.round(backoffMs / 1000)}s` : ''),
      );
      // The token may be the thing that went stale; the next poll rebuilds.
      client = null;
    } finally {
      polling = false;
    }
  };

  /**
   * Write closed legs, and say so when one of them is a failover.
   *
   * Failovers are logged and the other three endings are not, because a
   * failover is the only one that is news: a session ending is somebody
   * turning the television off. On a healthy install this line never appears,
   * which is what makes it worth reading when it does.
   */
  const flushLegs = (legs: Leg[]): void => {
    if (legs.length === 0) return;
    try {
      store.recordLegs(legs);
    } catch (error) {
      log(`could not record ${legs.length} stream leg(s): ${errorText(error)}`);
      return;
    }
    for (const leg of legs) {
      if (leg.ended !== 'failover') continue;
      log(
        `stream ${leg.streamId} failed over after ${(leg.watchedMs / 1000).toFixed(0)}s ` +
          `on channel ${leg.channelId ?? leg.channelKey}`,
      );
    }
  };

  /**
   * Notice a soak somebody queued and bring the next pass forward.
   *
   * `checkWake` for the soak queue, and missing until an operator pressed a
   * soak button on a settled install and watched nothing happen: the worker
   * had found nothing due and gone to sleep for ten minutes, and the queue had
   * no way to reach it. The button said "queued" the whole time, which was
   * true and useless.
   *
   * Same channel, same cost: the database, read on the heartbeat that already
   * writes every 30 seconds. So the worst case between pressing a button and a
   * pass starting is one beat rather than one idle sleep.
   *
   * Does not decide whether the soak can run. A request that is only a sweep
   * outside its window still wakes a pass, which then finds nothing it may
   * start and sleeps again -- one pass per button press, which is cheap, and it
   * keeps the rule about what may run in exactly one place.
   */
  const checkSoakWake = (): void => {
    if (stopping || !holding) return;
    let version: string;
    try {
      version = store.soakQueueVersion();
    } catch {
      return;
    }
    if (version === lastSoakVersion) return;
    lastSoakVersion = version;
    wakeRequested = true;
    if (running) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    log('soak requested; starting a pass now');
    pass = tick();
  };

  /**
   * Notice stored settings changing and start a pass on the spot.
   *
   * A pass reads its config at the top, so a setting saved from the UI used to
   * wait for the natural next pass -- on a settled install up to
   * `PODIUM_IDLE_MAX_MS` of sleeping first. That was barely a lie for a
   * freshness target, but "pause while anyone is watching" saved at 9am and
   * sitting untouched until the worker next woke is the opposite of what the
   * person at the form asked for. Every checkWake-style watcher exists for the
   * same shape of reason: work arrived while the loop slept.
   *
   * The version is the settings table's own `MAX(updated_at)`, so it moves on
   * *any* stored write -- including this worker's own Connect-token
   * provisioning. The loop cannot tell that a write was its own, so a token
   * generated mid-session buys one spare pass. It is rare (only when a token
   * is minted or replaced), harmless (a pass that re-reads the same config),
   * and the price of watching the one table both halves share.
   */
  const checkSettingsWake = (): void => {
    if (stopping || !holding) return;
    let version: number;
    try {
      version = store.settingsVersion();
    } catch {
      return;
    }
    if (version === lastSettingsVersion) return;
    lastSettingsVersion = version;
    wakeRequested = true;
    if (running) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    log('settings changed; starting a pass now');
    pass = tick();
  };

  const checkChannelPauseWake = (): void => {
    if (stopping || !holding) return;
    let version: string;
    try {
      version = channelPauseVersion();
    } catch {
      return;
    }
    if (version === lastChannelPauses) return;
    lastChannelPauses = version;
    wakeRequested = true;
    if (running) return;
    if (timer) clearTimeout(timer);
    timer = null;
    pass = tick();
  };

  /**
   * Beat, and hand the lock back if it is no longer ours.
   *
   * Losing a lock we believe we hold should be impossible -- it takes two
   * minutes of missed beats -- but the ways it happens are all ways this
   * process cannot see: an event loop stalled behind a slow probe, a container
   * suspended and resumed, a clock stepped forward by NTP, or a database file
   * swapped underneath us. In every one of them the other worker is now the
   * real holder, and this one carrying on means two processes probing the same
   * streams and racing reorders into Dispatcharr.
   *
   * So it stops passing and goes back to the queue rather than exiting: the
   * takeover may itself be the transient one, and a worker that waits is back
   * within a tick of the lock going stale. A store that cannot be read at all
   * is *not* treated as a lost lock -- that is the database being briefly
   * unavailable to both of us, and standing down for it would hand the install
   * to nobody.
   */
  const keepLock = (): boolean => {
    let ours: boolean;
    try {
      ours = store.heartbeat(owner);
    } catch (error) {
      log(`heartbeat failed, keeping the lock and retrying: ${String(error)}`);
      return true;
    }
    if (ours) {
      lastBeatAt = Date.now();
      return true;
    }

    log('another worker has taken the lock; standing down and waiting for it');
    runner.abort();
    holding = false;
    waited = false;
    if (beat) clearInterval(beat);
    beat = null;
    if (timer) clearTimeout(timer);
    timer = null;
    if (sessionTimer) clearInterval(sessionTimer);
    sessionTimer = null;
    // The legs close at the last moment this worker was confirmed the
    // holder -- before the other worker could have started sampling the
    // same sessions, which is the double-count the lock exists to
    // prevent. A leg sampled after that beat still closes at its own last
    // sample (`drain` takes the max), so nothing is cut short. A poll
    // already in flight resumes after this drain, so it re-checks
    // `holding` before it touches the tracker -- see the folds in
    // `pollSessions`, which skip everything once the lock is gone.
    flushLegs(tracker.drain(lastBeatAt));
    retry = setTimeout(acquire, LOCK_RETRY_MS);
    return false;
  };

  /** Take the lock and start passing, or come back in `LOCK_RETRY_MS`. */
  const acquire = (): void => {
    if (stopping) return;
    const lock = store.acquireLock(owner);
    if (!lock.ok) {
      // Logged on the way in and again on the way out, not every retry: a
      // worker can legitimately wait minutes here and the wait is not an error.
      if (!waited) {
        waited = true;
        log(`another worker holds the lock (${lock.heldBy}); waiting for it to finish or go stale`);
      }
      // Deliberately *not* unref'd, unlike the heartbeat. While a worker is
      // waiting this is the only thing on the event loop, and the standalone
      // `npm run worker` process has nothing else holding it open -- unref here
      // and it exits instead of waiting, which is the bug this path exists to
      // fix. It mirrors the pass timer, which is not unref'd for the same reason.
      retry = setTimeout(acquire, LOCK_RETRY_MS);
      return;
    }

    holding = true;
    lastBeatAt = Date.now();
    try {
      const interrupted = store.interruptUnfinishedRuns();
      if (interrupted > 0) {
        log(`marked ${interrupted} unfinished run(s) interrupted; their end time is unknown`);
      }
    } catch (error) {
      log(`could not reconcile unfinished runs after acquiring the lock: ${errorText(error)}`);
      holding = false;
      try {
        store.releaseLock(owner);
      } catch {
        // The lock will become stale if the database is still unavailable.
      }
      retry = setTimeout(acquire, LOCK_RETRY_MS);
      return;
    }

    // Whatever is already on the table is picked up by the first pass below, so
    // it is not a wake-up -- only marks arriving after this are.
    try {
      lastMark = store.refreshMarksVersion();
    } catch {
      lastMark = 0;
    }
    // Same reasoning as `lastMark`: whatever is already queued is picked up by
    // the first pass below, so it is not a wake-up. Holds for settings too --
    // the config a pass reads is whatever is stored by the time it starts.
    try {
      lastSoakVersion = store.soakQueueVersion();
    } catch {
      lastSoakVersion = '';
    }
    try {
      lastSettingsVersion = store.settingsVersion();
    } catch {
      lastSettingsVersion = 0;
    }
    try {
      lastChannelPauses = channelPauseVersion();
    } catch {
      lastChannelPauses = '';
    }
    beat = setInterval(() => {
      if (!keepLock()) return;
      checkWake();
      checkSoakWake();
      checkSettingsWake();
      checkChannelPauseWake();
      checkPenalties();
      checkSync();
      checkContentPublication();
    }, 30_000);
    beat.unref?.();

    // Its own interval, read once at acquire. Changing the poll rate in
    // Settings therefore takes effect on the next lock acquisition rather than
    // immediately, which is the one thing here that is not live -- rebuilding
    // a timer whose only job is to fire on a fixed cadence, on every beat, to
    // catch a setting nobody changes twice, is not worth the machinery.
    const pollMs = Math.max(currentConfig().PODIUM_STABILITY_POLL_MS, 1_000);
    sessionTimer = setInterval(() => void pollSessions(), pollMs);
    sessionTimer.unref?.();

    // The *effective* dry run, not the booted one. `startWorker` is handed the
    // environment-only config and `PODIUM_DRY_RUN` defaults to on, so an
    // install that turned it off in Settings -- where the value is stored
    // rather than exported -- announced a dry run on every boot and then
    // reordered channels anyway. A banner promising nothing will be written, on
    // a worker that writes, is worse than no banner at all: reordering has no
    // undo, and this line is what someone reads to check before walking away.
    if (currentConfig().PODIUM_DRY_RUN) log('DRY RUN: nothing will be written to Dispatcharr');

    checkContentPublication();
    checkPenalties();
    pass = tick();
    log(
      `paced loop started${waited ? ' (lock acquired)' : ''}, considering a pass every ` +
        `${Math.round(currentConfig().PODIUM_TICK_MS / 1000)}s`,
    );
  };

  acquire();

  return async () => {
    stopping = true;
    if (timer) clearTimeout(timer);
    if (retry) clearTimeout(retry);
    if (beat) clearInterval(beat);
    if (sessionTimer) clearInterval(sessionTimer);
    // Let an in-flight pass settle before the store closes under it. This
    // used to close immediately: a pass mid-write spent the rest of shutdown
    // failing against a closed database, and an in-flight soak leg was
    // abandoned half-written. Bounded by STOP_DRAIN_MS -- the entrypoint
    // force-exits 2s after a signal regardless, so a wedged pass cannot hold
    // the process open past that anyway.
    await Promise.race([
      Promise.allSettled([pass, publishingContent, reconcilingPenalties]),
      new Promise<void>((resolve) => setTimeout(resolve, STOP_DRAIN_MS).unref?.()),
    ]);
    try {
      // Before the store closes. A container restarting during an evening's
      // viewing would otherwise lose every leg in flight, which on an install
      // that redeploys often is most of what the ledger would ever see.
      if (holding) flushLegs(tracker.drain(Date.now()));
    } catch {
      // Shutting down anyway; a lost leg is not worth failing a stop over.
    }
    try {
      // Only ours to release: a worker still waiting on someone else's lock
      // must not delete it on the way out.
      if (holding) store.releaseLock(owner);
      store.close();
    } catch {
      // Shutting down anyway.
    }
  };
}
