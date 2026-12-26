/**
 * When the automatic soak sweep may run, and what it should spend its time on.
 *
 * Kept apart from the runner because both halves are arithmetic worth testing
 * on their own: a window that wraps past midnight, and a priority order over a
 * catalogue far larger than any night can cover.
 *
 * ## Why there is a window at all
 *
 * A soak is the one measurement here that is expensive in the dimension the
 * whole codebase is careful about. A probe holds a provider connection for
 * seconds; a soak holds one for minutes, because the failure it looks for takes
 * tens of seconds to appear. On the install this was built against that is 13
 * connection slots across five accounts -- and 284 of the 449 managed channels
 * sit behind one account with three. Spending those on soaks while somebody
 * might want to watch television is not a trade anybody would make, so the
 * sweep is confined to hours the operator names.
 *
 * The window governs the *sweep* only. A soak somebody asked for by pressing a
 * button is queued like a re-check and drained whenever there is spare capacity
 * -- it already waits for nobody to be watching, which is the same protection
 * the window exists to provide, applied continuously rather than by the clock.
 *
 * ## Why it cannot cover everything, and what it does instead
 *
 * 3,318 streams on managed channels, at three minutes each, is 166 hours of
 * connection time. Eight usable lanes turn that into about 21 hours of
 * wall clock -- seven nights of a three-hour window for one full sweep, which
 * is inside the fortnight the ledger remembers, but only just.
 *
 * So the sweep is ordered rather than exhaustive, and `maxPerChannel` bounds it
 * by the only thing that matters: a stream ranked fifth of six will never be
 * served to anybody, so measuring whether it holds changes nothing. The top
 * few per channel are where a demotion can actually alter what a viewer gets.
 * At the default of three that is ~1,350 streams, or about three nights.
 *
 * The sweep gives primaries a full-length soak and screens backups for up to
 * 45 seconds. A screening drop is stability evidence; a clean screening
 * does not replace the longer observation needed to earn stability credit.
 */

import type { Programme } from './eligibility';
import type { ProbeResult } from './probe';
import { SOAK_CONTENT_EXPIRY_MS, SOAK_CONTENT_RETRY_MS } from './soak-content';
import { SOAK_VIDEO_MAX_PERIOD_SECONDS } from './soak-visual';
import type { StabilityRecord } from './stability';
import type { StoredSoakResult } from './store';

/** Minutes past midnight, local time. */
export interface SoakWindow {
  startMin: number;
  endMin: number;
}

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/**
 * Parse `HH:MM-HH:MM` into minutes past midnight.
 *
 * Returns null for anything it cannot read, including the empty string, and
 * that null is the "off" state rather than an error -- a malformed window must
 * leave the sweep switched off rather than default it to some window nobody
 * chose. A range whose ends are equal is also null: "03:00-03:00" is more
 * likely a half-finished edit than a request to soak for twenty-four hours.
 */
export function parseSoakWindow(spec: string): SoakWindow | null {
  const [rawStart, rawEnd, ...rest] = spec.trim().split('-');
  if (rest.length > 0 || rawStart === undefined || rawEnd === undefined) return null;
  const start = HHMM.exec(rawStart.trim());
  const end = HHMM.exec(rawEnd.trim());
  if (!start || !end) return null;
  const startMin = Number(start[1]) * 60 + Number(start[2]);
  const endMin = Number(end[1]) * 60 + Number(end[2]);
  if (startMin === endMin) return null;
  return { startMin, endMin };
}

/**
 * Whether the sweep may run now.
 *
 * Wrapping past midnight is the normal case, not the edge one -- the hours
 * nobody watches television are `22:00-04:00` far more often than they are
 * `02:00-05:00` -- so the wrapped form is handled first-class rather than
 * rejected.
 */
export function soakWindowOpen(spec: string, now: Date = new Date()): boolean {
  const window = parseSoakWindow(spec);
  return window ? windowOpenAt(window, now.getTime()) : false;
}

/** Whether the sweep may run at the instant `at`. */
function windowOpenAt(window: SoakWindow, at: number): boolean {
  const clock = new Date(at);
  const minute = clock.getHours() * 60 + clock.getMinutes();
  return window.startMin < window.endMin
    ? minute >= window.startMin && minute < window.endMin
    : minute >= window.startMin || minute < window.endMin;
}

/**
 * Minutes until the window shuts, or 0 when it is not open.
 *
 * What bounds the queue: a pass near the end of a window must not start more
 * soaks than it can finish inside it, or the sweep runs on into the morning
 * holding connections somebody now wants.
 *
 * The minutes are of real time, not wall-clock time. A DST transition inside
 * the remaining window makes the local day 23 or 25 hours, and subtracting
 * wall minutes across it names a close the clock actually reaches an hour
 * sooner or later. Callers that turn the count back into a deadline subtract
 * `now`'s own partial minute (the runner does); the ceiling below makes
 * `now + minutes * 60_000 - partial` land exactly on the close.
 */
export function minutesLeftInWindow(spec: string, now: Date = new Date()): number {
  const window = parseSoakWindow(spec);
  if (!window || !windowOpenAt(window, now.getTime())) return 0;
  const left = (windowCloseInstant(window, now) - now.getTime()) / 60_000;
  return Math.max(0, Math.ceil(left));
}

/**
 * The instant the current session of the window shuts.
 *
 * The wall clock's own answer is today at the end minute -- or tomorrow at it,
 * for a window that wrapped over midnight and has already passed it today.
 * That arithmetic assumes a uniform 1440-minute local day. A DST transition
 * inside the remaining window breaks it: on a 23-hour day the clock can jump
 * straight over the end minute, so the window really shuts at the jump, and
 * on a 25-hour day it runs an hour longer than the wall difference claims.
 *
 * The open predicate itself stays exact across both, so when the UTC offset
 * changes between `now` and the candidate, the remaining minutes are scanned
 * for the first instant the window is shut. Closes sit on minute boundaries
 * -- the parser pins the end to a minute and every real-world transition
 * lands on one -- so a minute scan cannot step over one.
 */
function windowCloseInstant(window: SoakWindow, now: Date): number {
  const start = now.getTime();
  const atEndMin = (base: number): number => {
    const pinned = new Date(base);
    pinned.setHours(Math.floor(window.endMin / 60), window.endMin % 60, 0, 0);
    return pinned.getTime();
  };
  let close = atEndMin(start);
  if (close <= start) {
    // A fall-back night gives the end minute two wall-clock occurrences and
    // setHours resolves it to the first. When `now` sits in the repeated hour
    // after that first occurrence -- which the open predicate calls open --
    // the second occurrence is the current session's close, an hour after the
    // candidate; stepping a day would size the budget to tomorrow. The offset
    // difference rebuilds the second occurrence; equal offsets on an ordinary
    // night leave the day step unchanged.
    //
    // The day step advances the calendar date from `now`, not from the close
    // candidate. On a 25-hour day the first occurrence of an end minute just
    // past midnight sits near the start of the UTC day, and adding 24 hours to
    // it lands back on the same local date -- setHours snaps to the same
    // instant, the close never moves past `now`, and the whole evening session
    // of a window like `22:00-00:15` reads as having no minutes left while the
    // open predicate still calls it open. A day from `now` lands on the next
    // date on ordinary days and the 25-hour one. The 23-hour one overcorrects:
    // the hour it lost carries the step a date further, pinning the close a
    // day late -- the minute scan below walks the pin back to the first
    // instant the window is actually shut.
    const again = close + (now.getTimezoneOffset() - new Date(close).getTimezoneOffset()) * 60_000;
    close = again > start ? again : atEndMin(start + DAY_MS);
  }
  if (close > start && new Date(close).getTimezoneOffset() !== now.getTimezoneOffset()) {
    for (let t = Math.ceil((start + 1) / 60_000) * 60_000; t <= close; t += 60_000) {
      if (!windowOpenAt(window, t)) return t;
    }
  }
  return close;
}

/** One stream the sweep could spend a slot on. */
export interface SoakCandidate {
  streamId: number;
  channelId: number;
  /** Its place in the channel's current order; 0 is what Dispatcharr serves first. */
  slot: number;
  reason?: SoakReason;
  lastSoakAt?: number;
  promotedAt?: number;
}

export const SOAK_REASONS = [
  'Recently promoted primary',
  'Reliability problems on primary',
  'Primary without a backup',
  'Upcoming live event',
  'First backup',
  'Routine coverage',
] as const;

export type SoakReason = (typeof SOAK_REASONS)[number];
export const SCREENING_SOAK_SECONDS = 45;
const DAY_MS = 86_400_000;

const EVENT_SOAK_WINDOW_MS = 30 * 60_000;
export const EVENT_SOAK_REASON = 'Live event video check';
export const CONFIRMATION_SOAK_REASON = 'Recheck suspected freeze or loop';
export const RECOVERY_SOAK_REASON = 'Check recovery after confirmed freeze or loop';

/** A bitrate outlier is a reason to look, never a content finding. */
export function lowBitrateSoakCandidates(video: ReadonlyMap<number, { result: ProbeResult }>) {
  const peers = new Map<string, Array<{ id: number; bitrate: number }>>();
  for (const [id, { result }] of video) {
    const { alive, videoCodec, width, height, fps, bitrateKbps } = result;
    if (!alive || !videoCodec || !width || !height || !fps || !(bitrateKbps > 0)) continue;
    const key = `${videoCodec}:${width}:${height}:${Math.round(fps)}`;
    const group = peers.get(key) ?? [];
    group.push({ id, bitrate: bitrateKbps });
    peers.set(key, group);
  }
  const outliers = new Set<number>();
  for (const group of peers.values()) {
    if (group.length < 4) continue;
    group.sort((a, b) => a.bitrate - b.bitrate);
    const median = group[Math.floor(group.length / 2)]!.bitrate;
    for (const { id, bitrate } of group) {
      if (bitrate < median / 2) outliers.add(id);
    }
  }
  return outliers;
}

export function eventSoakWindow(programme: Programme, graceMinutes: number) {
  const start = programme.start.getTime() + graceMinutes * 60_000;
  const end = programme.end.getTime();
  return { start, end, screeningEnd: Math.min(start + EVENT_SOAK_WINDOW_MS, end) };
}

export function contentFollowUps(
  last: StoredSoakResult | undefined,
  now: number,
  eventStart?: number,
) {
  return [last?.contentHealth?.loop, last?.contentHealth?.freeze]
    .filter((finding) => finding !== undefined)
    .filter(
      (finding) =>
        now < finding.expiresAt && (eventStart === undefined || finding.observedAt >= eventStart),
    );
}

/** A reference match may schedule one independent check during a live event. */
export function holdingScreenFollowUp(last: StoredSoakResult | undefined, eventStart: number) {
  const match = last?.holdingScreenMatch;
  if (!match || last?.diagnostics?.selection?.reason === CONFIRMATION_SOAK_REASON) return undefined;
  return {
    retryAt: Math.max(match.observedAt + SOAK_CONTENT_RETRY_MS, eventStart),
    expiresAt: match.observedAt + SOAK_CONTENT_EXPIRY_MS,
  };
}

/** Selection only: a recheck is a new observation, never a confirmed fault. */
export function targetedSoakCheck(
  last: StoredSoakResult | undefined,
  now: number,
  eventStart: number | undefined,
  windowOpen: boolean,
  screenEvent = eventStart !== undefined,
):
  | {
      reason:
        | typeof EVENT_SOAK_REASON
        | typeof CONFIRMATION_SOAK_REASON
        | typeof RECOVERY_SOAK_REASON;
      dueAt: number;
      expiresAt?: number;
    }
  | undefined {
  const coverage = last?.diagnostics?.videoCoverage;
  const visual = coverage?.usableFrames ? last?.diagnostics?.visual : undefined;
  const previous = last?.previousVideo;
  const evidence = visual ? last?.completedAt : previous?.visual ? previous.completedAt : undefined;
  const observationId = visual ? last?.observationId : previous?.observationId;
  const reason = last?.diagnostics?.selection?.reason;
  const recheck =
    reason === CONFIRMATION_SOAK_REASON || reason === 'Recheck suspected repeating video';
  const attempted = reason === EVENT_SOAK_REASON || recheck || reason === RECOVERY_SOAK_REASON;
  const complete =
    !coverage?.reason && (coverage?.maxTestedPeriodSeconds ?? 0) >= SOAK_VIDEO_MAX_PERIOD_SECONDS;
  const retryAfter = attempted && last ? last.completedAt + SOAK_CONTENT_RETRY_MS : -Infinity;
  if (now < retryAfter) return undefined;
  const health = last?.contentHealth;
  const findings =
    windowOpen || eventStart !== undefined ? contentFollowUps(last, now, eventStart) : [];
  const due = findings.filter((finding) => now >= finding.retryAt);
  if (due.length) {
    const suspected = due.filter((finding) => finding.state === 'suspected');
    const confirmation = suspected.length > 0;
    const relevant = confirmation ? suspected : due;
    return {
      reason: confirmation ? CONFIRMATION_SOAK_REASON : RECOVERY_SOAK_REASON,
      dueAt: Math.max(retryAfter, Math.min(...relevant.map((f) => f.retryAt))),
      expiresAt: Math.min(...relevant.map((f) => f.expiresAt)),
    };
  }
  const holding = eventStart === undefined ? undefined : holdingScreenFollowUp(last, eventStart);
  if (holding && now >= holding.retryAt && now < holding.expiresAt) {
    return {
      reason: CONFIRMATION_SOAK_REASON,
      dueAt: Math.max(retryAfter, holding.retryAt),
      expiresAt: holding.expiresAt,
    };
  }
  if (
    evidence !== undefined &&
    (!health || (observationId !== health.lastObservationId && evidence > health.lastObservedAt)) &&
    now - evidence < SOAK_CONTENT_EXPIRY_MS &&
    (eventStart === undefined ? windowOpen : evidence >= eventStart) &&
    !(recheck && (visual || complete)) &&
    !(complete && !visual)
  ) {
    return {
      reason: CONFIRMATION_SOAK_REASON,
      dueAt: Math.max(retryAfter, evidence),
      expiresAt: evidence + SOAK_CONTENT_EXPIRY_MS,
    };
  }
  if (
    screenEvent &&
    eventStart !== undefined &&
    findings.length === 0 &&
    (!last || last.completedAt < eventStart || (!visual && !complete))
  ) {
    return { reason: EVENT_SOAK_REASON, dueAt: Math.max(retryAfter, eventStart) };
  }
}

export function targetedSoakPriority(reason: string, activeDemotion = false): number {
  if (reason === CONFIRMATION_SOAK_REASON) return 0;
  // Measure-only follow-ups can wait behind screening. An active local
  // demotion needs time for two clean checks before its hold expires.
  if (activeDemotion) return 1;
  return reason === EVENT_SOAK_REASON ? 2 : 3;
}

export interface SoakPlanOptions {
  candidates: SoakCandidate[];
  /** What the ledger already knows, from `Store.stabilityRecords`. */
  records: Map<number, StabilityRecord>;
  /**
   * How deep into each channel's order to bother measuring. 0 means every
   * stream, which is honest but takes several times as many nights.
   */
  maxPerChannel: number;
  /** A stream observed more recently than this is left alone. */
  maxAgeMs: number;
  now: number;
  /** How many the caller has room for. */
  limit: number;
}

/**
 * Order due streams by risk, with every fourth place reserved for routine
 * coverage when both groups have work. Candidates without a reason are
 * grouped with priority work.
 *
 * Within each group, start with SOAK_REASONS order. Each extra day that a
 * measured stream waits past maxAgeMs improves its priority by one step.
 * Break ties by favoring unobserved streams, then older observations, then
 * earlier slots in the channel's order.
 */
export function planSoaks(options: SoakPlanOptions): number[] {
  const { candidates, records, maxPerChannel, maxAgeMs, now, limit } = options;
  if (limit <= 0) return [];

  const eligible = candidates.filter((candidate) => {
    if (maxPerChannel > 0 && candidate.slot >= maxPerChannel) return false;
    const record = records.get(candidate.streamId);
    const risky = candidate.reason && candidate.reason !== 'Routine coverage';
    const seenAt = risky
      ? (candidate.lastSoakAt ?? 0)
      : Math.max(record?.lastSeenAt ?? 0, candidate.lastSoakAt ?? 0);
    if (candidate.promotedAt && (candidate.lastSoakAt ?? 0) < candidate.promotedAt) return true;
    return seenAt === 0 || now - seenAt >= (risky ? Math.min(maxAgeMs, DAY_MS) : maxAgeMs);
  });

  const ordered = eligible.sort((a, b) => {
    const score = (candidate: SoakCandidate): number => {
      const reason = candidate.reason ? SOAK_REASONS.indexOf(candidate.reason) : 0;
      const last = Math.max(
        records.get(candidate.streamId)?.lastSeenAt ?? 0,
        candidate.lastSoakAt ?? 0,
      );
      // Give recently selected high-risk work the first turn. Each extra
      // day a measured item waits beyond its due date buys a priority step.
      const age = last === 0 ? 0 : Math.max(0, Math.floor((now - last - maxAgeMs) / DAY_MS));
      return reason - age;
    };
    if (a.reason || b.reason) {
      const risk = score(a) - score(b);
      if (risk !== 0) return risk;
    }
    const ra = records.get(a.streamId);
    const rb = records.get(b.streamId);
    const lastA = Math.max(ra?.lastSeenAt ?? 0, a.lastSoakAt ?? 0);
    const lastB = Math.max(rb?.lastSeenAt ?? 0, b.lastSoakAt ?? 0);
    const seen = (lastA ? 1 : 0) - (lastB ? 1 : 0);
    if (seen !== 0) return seen;
    const age = lastA - lastB;
    if (age !== 0) return age;
    if (a.slot !== b.slot) return a.slot - b.slot;
    return a.streamId - b.streamId;
  });
  // Reserve every fourth place for routine work when both classes have a
  // backlog. This also gives unmeasured routine streams a turn.
  const routine = ordered.filter((candidate) => candidate.reason === 'Routine coverage');
  const priority = ordered.filter((candidate) => candidate.reason !== 'Routine coverage');
  const ids = new Set<number>();
  // Rotate the reserved position too: a single free lane may only take the
  // first candidate in a pass.
  const rotation = Math.floor(now / (15 * 60_000)) % 4;
  let high = 0;
  let low = 0;
  while (ids.size < limit && (high < priority.length || low < routine.length)) {
    const takeRoutine =
      low < routine.length && (high >= priority.length || (ids.size + rotation) % 4 === 3);
    ids.add((takeRoutine ? routine[low++]! : priority[high++]!).streamId);
  }
  return [...ids];
}

/**
 * How many soaks fit in the time left, given the lanes free to run them.
 *
 * Deliberately pessimistic by a whole soak: `Math.floor` of the division means
 * a pass never queues work whose last job would be cut off by the window
 * closing. Overrunning is the failure that matters -- it is connections held
 * into the morning -- and under-filling by one merely leaves three minutes of a
 * window unused.
 */
export function soaksThatFit(minutesLeft: number, lanes: number, soakSeconds: number): number {
  if (minutesLeft <= 0 || lanes <= 0 || soakSeconds <= 0) return 0;
  const perLane = Math.floor((minutesLeft * 60) / soakSeconds);
  return Math.max(0, perLane * lanes);
}

/**
 * How long a one-round soak pass allows for its jobs to get started.
 *
 * Covers lane stagger and dispatch, which on a full lane set is a few seconds,
 * with plenty to spare. It is not a measurement tolerance -- a soak's length is
 * enforced on the wall clock inside `soakStream` -- only the window in which a
 * job may still *begin* and finish before the round is considered over.
 */
export const SOAK_DISPATCH_SLACK_MS = 60_000;

/**
 * The deadline budget for one round of soaks: one soak per free slot.
 *
 * Sized to the longest soak in the round plus `SOAK_DISPATCH_SLACK_MS`. It used
 * to be exactly one soak length, and a job refuses to start unless a whole
 * soak still fits before the deadline -- so the moment a single millisecond had
 * passed, nothing fitted. On the first real run, five of six queued streams
 * were skipped pass after pass; only one that happened to start in the same
 * millisecond the deadline was set ever ran.
 *
 * `rowSeconds` are the per-request lengths, null or absent meaning "use the
 * setting". A row asking for longer than the setting still has to fit, or it
 * would be skipped forever outside the window.
 */
export function oneRoundBudgetMs(
  defaultSeconds: number,
  rowSeconds: Array<number | null | undefined>,
): number {
  const longest = Math.max(
    defaultSeconds,
    ...rowSeconds.map((seconds) => (seconds && seconds > 0 ? seconds : 0)),
  );
  return longest * 1_000 + SOAK_DISPATCH_SLACK_MS;
}

/**
 * How many soaks each lane may take this pass: its free slots times the rounds
 * that fit.
 *
 * Per lane rather than one total, which is the whole fix. A single total let
 * the queue's own order decide where the work went, and the queue is in
 * stream-id order -- on the install this was found on, the lowest ids are all
 * one account. Every batch of 130 landed on that account's three connections
 * while the other ten sat idle, and a full soak that should have run in about
 * fourteen hours was on course for sixty.
 */
export function laneQuotas(limits: Map<string, number>, rounds: number): Map<string, number> {
  const out = new Map<string, number>();
  if (rounds <= 0) return out;
  for (const [lane, free] of limits) {
    if (free > 0) out.set(lane, free * rounds);
  }
  return out;
}

/**
 * Walk candidates in queue order, keeping each until its lane is full.
 *
 * Order is preserved within a lane, so the oldest request on an account still
 * goes first -- what changes is only that one account's backlog can no longer
 * crowd out every other account's. A candidate with no lane is skipped.
 */
export function takePerLane<T extends { lane: string | null }>(
  candidates: Iterable<T>,
  quotas: Map<string, number>,
): T[] {
  const left = new Map(quotas);
  let open = [...left.values()].reduce((sum, n) => sum + n, 0);
  const out: T[] = [];
  if (open <= 0) return out;
  for (const candidate of candidates) {
    if (candidate.lane === null) continue;
    const remaining = left.get(candidate.lane) ?? 0;
    if (remaining <= 0) continue;
    left.set(candidate.lane, remaining - 1);
    open -= 1;
    out.push(candidate);
    // Checked after taking, not before the next pull: the candidates may be a
    // lazily read queue, and one more read than needed is one more row paid
    // for and thrown away.
    if (open <= 0) break;
  }
  return out;
}

/**
 * The concurrency a soak may use on each lane: its free slots, less a spare.
 *
 * A soak runs an account at its limit for minutes, which is exactly where a
 * provider's own accounting gets in the way. Many providers keep a closed
 * connection counted for some seconds, so a soak that finishes and hands its
 * slot to the next one opens what the provider sees as one too many -- and the
 * provider closes the oldest. On the install this was found on, an account
 * with five connections, run five at a time, produced 1,106 drops at a median
 * of 6.5 seconds, 63% of them within a second and a half of another soak on
 * the same account opening. Leaving one connection spare absorbs that, and
 * leaves room for a real viewer in the moment before the watcher sees them.
 *
 * Never below one: a single-connection account still soaks, relying on the
 * cooldown between connections instead.
 */
export function soakLimits(limits: Map<string, number>, spare: number): Map<string, number> {
  const out = new Map<string, number>();
  const keep = Math.max(0, Math.floor(spare));
  for (const [lane, free] of limits) {
    if (free <= 0) continue;
    out.set(lane, Math.max(1, free - keep));
  }
  return out;
}

/**
 * Notices an account closing soak connections because Podium opened another.
 *
 * The safety net behind the spare slot and the cooldown. The signature is a
 * drop that lands within a few seconds of a *different* soak on the same
 * account connecting: the stream did not fail, the account ran out of room and
 * the provider made some. Such a drop is not evidence about the stream, so it
 * is not recorded; and once an account has done it a few times in one pass,
 * soaking on it stops for the rest of the pass, so a wrong assumption about a
 * provider can never again turn into a thousand reconnects.
 */
export interface KickDetector {
  /** A soak connection opened. `job` identifies the soak it belongs to. */
  opened(account: number, job: number, at: number): void;
  /** Whether a drop at `endedAt` coincides with another soak connecting. */
  isSuspect(account: number, job: number, endedAt: number): boolean;
  /** Count one suspect drop; true once the account has had enough. */
  noteSuspect(account: number): boolean;
  tripped(account: number): boolean;
}

/** How close to another soak's connect a drop must land to be suspect. */
export const KICK_WINDOW_MS = 3_000;
/** Suspect drops on one account before soaking on it stops for the pass. */
export const KICK_TRIP_AFTER = 3;

export function makeKickDetector(
  windowMs = KICK_WINDOW_MS,
  tripAfter = KICK_TRIP_AFTER,
): KickDetector {
  const opens = new Map<number, Array<{ job: number; at: number }>>();
  const suspects = new Map<number, number>();
  const trippedAccounts = new Set<number>();
  return {
    opened(account, job, at) {
      const list = opens.get(account) ?? [];
      list.push({ job, at });
      // Only recent opens can ever match, so the list is kept short.
      const horizon = at - windowMs * 4;
      opens.set(
        account,
        list.filter((entry) => entry.at >= horizon),
      );
    },
    isSuspect(account, job, endedAt) {
      return (opens.get(account) ?? []).some(
        (entry) => entry.job !== job && entry.at <= endedAt && entry.at >= endedAt - windowMs,
      );
    },
    noteSuspect(account) {
      const count = (suspects.get(account) ?? 0) + 1;
      suspects.set(account, count);
      if (count >= tripAfter) trippedAccounts.add(account);
      return trippedAccounts.has(account);
    },
    tripped(account) {
      return trippedAccounts.has(account);
    },
  };
}
