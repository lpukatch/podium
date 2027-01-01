/**
 * One pass: fetch, match, decide what is eligible, probe across provider lanes,
 * reorder.
 *
 * The pass is *paced*, not batched. It asks who is watching, shrinks the lanes
 * to whatever provider capacity is genuinely spare, and takes a slice of the
 * staleest work sized to keep every channel inside the freshness target. If
 * someone starts watching mid-pass, the abort flag stops dispatch and the
 * in-flight probes drain.
 */

import { publishCatalogueSnapshot } from './catalogue-snapshot';
import type { Config } from './config';
import {
  type ContentOrderDecision,
  describeContentOrder,
  intentionalLoopKey,
} from './content-display';
import { contentOrderPolicy, readContentOrderInputs } from './content-order';
import { publishProbeStats } from './content-publication';
import { contentScopes } from './content-stats';
import { DeferralLog } from './deferral-log';
import {
  type ActiveSession,
  type Channel,
  DispatcharrClient,
  DispatcharrError,
  type Stream,
} from './dispatcharr';
import {
  AFTER_EPG_START,
  assignmentIsRule,
  channelIsAudioOnly,
  currentProgrammes,
  type Eligibility,
  NEVER,
  nextProgrammeStarts,
  type Programme,
  type UpcomingStarts,
} from './eligibility';
import { EpgCache } from './epg-cache';
import { errorText } from './error-text';
import type { Matcher, StreamIndex } from './matcher';
import type { StreamRef, WebhookEvent } from './notify';
import { resolveOrdering, withChannelRanking } from './ordering';
import { expandServerGroups, Pacer, type PacerConfig, viewersByProvider } from './pacer';
import { PASS_FAILURE_LABELS, type PassFailureReason } from './pass-reliability';
import { TARGETED_SOAK_SECONDS } from './playback-reports';
import { primaryPolicyKey, primaryRulesKey } from './primary-policy';
import { type PrimaryState, planPrimary, primaryBaseline } from './primary-retention';
import {
  deadDetail,
  deadReason,
  type ProbeResult,
  probe,
  SOAK_VIDEO_MEMORY_RESERVE,
  type SoakResult,
  soakStream,
} from './probe';
import {
  activityOptions,
  probeProxyBase,
  probeUserAgent,
  soakProxyBase,
  soakUserAgent,
} from './probe-routing';
import { diversifyBackups } from './provider-failover';
import { groupAllowed, type ProviderGroupFilter } from './provider-groups';
import {
  type ProviderObservation,
  providerFailure,
  providerIncidents,
  providerProbeRoute,
  providerRouteKey,
} from './provider-incidents';
import { tierOf } from './quality';
import { isReorderOnly, type ReorderCause, reorderChannelKey } from './reorder-history';
import {
  channelResolutionCeiling,
  channelResolutionFloor,
  type MaxResolution,
  type MinResolution,
} from './resolution';
import { pruneDeletedChannelRules } from './rule-sync';
import type { Rules, RulesSource } from './rules-source';
import { AbortFlag, laneKey, type ProbeJob, runLanes } from './scheduler';
import { withRulesLock } from './server/state';
import { describeSoakAudio } from './soak-audio';
import { SoakBaseline, soakWork } from './soak-baseline';
import { describeSoakBlackout } from './soak-blackout';
import { SOAK_CONTENT_RETRY_MS } from './soak-content';
import { describeSoakAccessDenial, describeSoakSamplerFailure } from './soak-diagnostics';
import { eventContentContext, soakEligibility, soakInventory } from './soak-eligibility';
import { followUpCycle, type SoakFollowUp } from './soak-follow-ups';
import { loopRecurrenceDue } from './soak-loop-history';
import {
  CONFIRMATION_SOAK_REASON,
  contentFollowUps,
  EVENT_SOAK_REASON,
  eventSoakWindow,
  holdingScreenFollowUp,
  laneQuotas,
  lowBitrateSoakCandidates,
  makeKickDetector,
  minutesLeftInWindow,
  oneRoundBudgetMs,
  planSoaks,
  RECOVERY_SOAK_REASON,
  SCREENING_SOAK_SECONDS,
  SOAK_REASONS,
  type SoakCandidate,
  type SoakReason,
  soakLimits,
  soakWindowOpen,
  targetedSoakCheck,
  targetedSoakPriority,
} from './soak-plan';
import { describeSoakProgress, measuredSoakStalls } from './soak-progress';
import {
  describeSoakVideoCoverage,
  describeSoakVisual,
  emptySoakVideoCoverage,
} from './soak-visual';

// Re-exported: `statsPayload` lived here before the rule check needed it too,
// and the API route and tests that import it from here still can.
export { statsPayload } from './stats';

import {
  explainRanking,
  frameRate,
  isUsable,
  type RankEntry,
  type RankStrategy,
  rank,
  type Weights,
} from './scoring';
import type { Leg, StabilityRecord } from './stability';
import { statsPayload } from './stats';
import type { CatalogueRow, DeadStreamRow } from './store';
import {
  ALL_GROUPS,
  forcedAtFor,
  type Progress,
  type Store,
  type StoredSoakRequest,
  ttlFor,
} from './store';
import { type ChannelInput, checkRules, factsFor, type RuleInput } from './teamarr';
import { isMarkedTeamarrPenalty } from './teamarr-penalties';
import {
  buildVariants,
  drawVariant,
  POOLED_VARIANT,
  type ProviderLogin,
  pickBestVariant,
  probeTargetUrl,
  providerLogins,
  type StreamVariant,
  type VariantIssue,
  type VariantVerdict,
  verdictStatus,
} from './variants';

function classifyPassFailure(error: unknown): PassFailureReason {
  if (error instanceof DispatcharrError && error.status !== undefined) {
    if (error.status >= 500 && error.status < 600) return 'upstream-server';
    if (error.status === 401 || error.status === 403) return 'upstream-auth';
    if (error.status >= 400 && error.status < 500) return 'upstream-request';
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'cancelled';
    if (error.name === 'TimeoutError') return 'timeout';
  }
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  const code = failure?.cause?.code ?? failure?.code;
  if (typeof code === 'string') {
    if (/^(ETIMEDOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(code)) return 'timeout';
    if (
      /^(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_SOCKET)$/.test(
        code,
      )
    ) {
      return 'network';
    }
  }
  return 'unknown';
}

/** Whether a computed ordering is the one Dispatcharr already holds. */
export function sameOrder(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * The assignment policy `composeOrder` enforces. See PODIUM_AUTO_ASSIGN and
 * PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER.
 */
export interface AssignOptions {
  /** Streams this pass would be willing to put on the channel. */
  eligible: Set<number>;
  /** Per-channel ceiling on matched streams. 0 or less removes it. */
  max: number;
  /**
   * streamId -> provider (a Dispatcharr M3U account), for the per-provider
   * ceiling. Streams it cannot name are not per-provider capped.
   */
  providerOf?: Map<number, number>;
  /** Ceiling on how many matched streams each provider may contribute. */
  maxPerProvider?: number;
  /**
   * Also unassign the worst-ranked usable streams a provider holds beyond its
   * ceiling, rather than only stemming new additions from it.
   */
  prunePerProvider?: boolean;
  /** Optional order before preferences that must not affect pruning. */
  pruneOrder?: number[];
}

/** Decide which ranked streams may be added or pruned under the assignment policy. */
export function rankAssignment(
  config: Config,
  entries: RankEntry[],
  strategy: RankStrategy,
  audioOnly: boolean | undefined,
  blocked: Set<number>,
): AssignOptions {
  const assign: AssignOptions = {
    eligible: new Set(
      entries
        .filter((entry) => isUsable(entry.result, strategy.weights, audioOnly))
        .filter((entry) => !blocked.has(entry.streamId))
        .map((entry) => entry.streamId),
    ),
    max: config.PODIUM_AUTO_ASSIGN_MAX,
  };
  if (config.PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER > 0) {
    assign.providerOf = new Map(entries.map((entry) => [entry.streamId, entry.providerId]));
    assign.maxPerProvider = config.PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER;
    assign.prunePerProvider = config.PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER;
    if (assign.prunePerProvider && strategy.preferredAudioLanguage) {
      assign.pruneOrder = rank(
        entries,
        { ...strategy, preferredAudioLanguage: undefined },
        audioOnly,
      );
    }
  }
  return assign;
}

/**
 * The stream ids to write back to a channel, from a ranked list and the streams
 * it currently carries.
 *
 * By default podium reorders the streams already on a channel and never assigns
 * one the rule matched but the channel does not carry: a match across the whole
 * provider catalogue is a ranking candidate, not an assignment, and writing it
 * unasked would silently change the lineup. So `ranked` is intersected with
 * `assigned` and only streams already on the channel move.
 *
 * `assign` opts out of that intersection -- see PODIUM_AUTO_ASSIGN, which is the
 * feature the aliases exist for: one flat `ESPN` alias, a new provider, and its
 * streams join the channel on the next pass. Its `eligible` set is the caller's
 * judgement of what is fit to be on the channel -- probed, and usable -- which
 * is every stream with a verdict worth keeping, not only the ones being added;
 * `max` caps how many such streams the channel ends up carrying (0 removes the
 * cap). Passing only the additions there would read as a channel holding
 * nothing and hand out a full budget on every pass.
 *
 * The cap counts usable sources rather than stream links, so streams this pass
 * would refuse to assign do not hold it shut. That distinction is the whole
 * difference between a cap and a trap: count them, and a capped channel full of
 * dead or sub-floor streams can never acquire one that works, which would make
 * a resolution floor set on such a channel do nothing but reorder the junk.
 *
 * The cap only ever limits ADDITIONS. A channel already at or over `max` keeps
 * every stream it has and gains nothing -- truncating `ranked` would unassign
 * whatever fell off the end, and nothing here is allowed to remove a stream
 * that Dispatcharr, or a person, deliberately put on a channel.
 *
 * `maxPerProvider` subdivides that ceiling per provider -- a Dispatcharr M3U
 * account; the same upstream added twice as two accounts counts as two, because
 * an account is all the cap can see. It counts the same usable sources the
 * channel cap counts, so a provider whose candidates are all dead or sub-floor
 * holds no slot shut and earns none either: the ceiling is diversity among
 * sources a viewer can actually be failed over to, not spread for its own
 * sake. `max` stays the outer bound, and rank order still decides who gets the
 * room -- 6 with 1 per provider fills from up to six providers, best first.
 *
 * `prunePerProvider` opts the per-provider ceiling into removing what it would
 * otherwise only stem: a provider over it loses its worst-ranked usable
 * streams, down to the ceiling and never below it, and the room that releases
 * is budget other providers can fill on the same pass. It is the one
 * auto-assign behaviour that takes a stream off while nothing is wrong with it
 * -- it is only redundant with a better sibling from the same account -- which
 * is why it is off unless asked for, and why the removals it causes are named
 * in the pass log like dead ones are. Pruned ids are kept out of the stray
 * tails below, or the very composition that dropped them would append them
 * straight back.
 *
 * Streams on the channel the rule did not match are strays. Unless
 * `removeUnmatched` is set they are kept, after the ranked ones, so a reorder
 * never silently unassigns anything either.
 *
 * `protectedIds` is the exception to that exception: strays that removal is not
 * allowed to take this pass, kept exactly where an unmatched stream would be if
 * `removeUnmatched` were off. Two very different things end up in it -- a
 * stream the catalogue cannot currently rank (stale, or gone), and one whose
 * unclaimed grace period has not run out -- because from here they are the same
 * thing: absent from `ranked` for a reason that is not "no rule wants this".
 * Empty by default, so a caller that passes nothing gets the old behaviour.
 */
export function composeOrder(
  ranked: number[],
  assigned: number[] = [],
  removeUnmatched = false,
  assign?: AssignOptions,
  protectedIds?: Set<number>,
): number[] {
  const onChannel = new Set(assigned);
  let keep = (id: number): boolean => onChannel.has(id);
  const pruned = new Set<number>();

  if (assign) {
    // Budget is measured against what the channel already carries from this
    // rule, so a channel at the cap adds nothing and a nearly-full one tops up
    // to it. 0 or less removes the cap (unlimited). Never negative: `max`
    // lowered below a channel's current holding must read as "no room", not
    // as room to remove.
    //
    // Only streams this pass would still be willing to assign count against it.
    // Counting the rest makes the cap a tally of stream links rather than of
    // sources a viewer can use, and a channel already full of them can never
    // acquire one that works: put a 1080p floor on a capped channel carrying
    // nothing but 720p and the junk holds the whole budget, so the stream that
    // would actually satisfy the floor is never added and the setting does
    // nothing but reorder what was already there. The same arithmetic stranded
    // a channel full of dead streams.
    const capPerProvider = Math.floor(assign.maxPerProvider ?? 0);
    const providerOf = capPerProvider > 0 ? assign.providerOf : undefined;
    // How many usable streams each provider already has on the channel, the
    // per-provider form of the `held` count below.
    const heldBy = new Map<number, number>();
    if (providerOf) {
      for (const id of ranked) {
        if (!onChannel.has(id) || !assign.eligible.has(id)) continue;
        const provider = providerOf.get(id);
        if (provider === undefined) continue;
        heldBy.set(provider, (heldBy.get(provider) ?? 0) + 1);
      }
      // The prune pass runs worst-first (`ranked` is best-first), so the
      // streams a provider loses are its worst, and it stops at the ceiling:
      // N is a floor here, not a target to dig past. Ineligible streams are
      // never taken -- their removal is the dead/unmatched settings' job, not
      // this one's, and they never counted toward the ceiling either.
      if (assign.prunePerProvider) {
        for (const id of [...(assign.pruneOrder ?? ranked)].reverse()) {
          if (!onChannel.has(id) || !assign.eligible.has(id)) continue;
          const provider = providerOf.get(id);
          if (provider === undefined) continue;
          if ((heldBy.get(provider) ?? 0) <= capPerProvider) continue;
          pruned.add(id);
          heldBy.set(provider, (heldBy.get(provider) ?? 0) - 1);
        }
      }
    }
    // Pruned streams release their hold on the channel cap too, so a provider
    // sitting over its ceiling does not keep the channel full while the prune
    // empties it -- the room is the point.
    const held = ranked.filter(
      (id) => onChannel.has(id) && assign.eligible.has(id) && !pruned.has(id),
    ).length;
    let budget = assign.max <= 0 ? Number.POSITIVE_INFINITY : Math.max(0, assign.max - held);
    const adding = new Set<number>();
    // `ranked` is best-first, so the budget buys the best candidates. A
    // provider at its ceiling is skipped rather than priced into the budget:
    // the global cap may be off (Infinity never reaches 0), and the pass then
    // walks on to the best candidate from a provider that still has room.
    for (const id of ranked) {
      if (budget === 0) break;
      if (onChannel.has(id) || !assign.eligible.has(id)) continue;
      if (providerOf) {
        const provider = providerOf.get(id);
        if (provider !== undefined) {
          if ((heldBy.get(provider) ?? 0) >= capPerProvider) continue;
          heldBy.set(provider, (heldBy.get(provider) ?? 0) + 1);
        }
      }
      adding.add(id);
      budget -= 1;
    }
    keep = (id: number): boolean => (onChannel.has(id) && !pruned.has(id)) || adding.has(id);
  }

  const matched = ranked.filter(keep);
  const matchedSet = new Set(matched);
  if (removeUnmatched) {
    if (!protectedIds || protectedIds.size === 0) return matched;
    return [
      ...matched,
      ...assigned.filter((id) => !matchedSet.has(id) && protectedIds.has(id) && !pruned.has(id)),
    ];
  }
  return [...matched, ...assigned.filter((id) => !matchedSet.has(id) && !pruned.has(id))];
}

/**
 * The streams a composition dropped because their provider was over its
 * per-provider ceiling: on the baseline, ranked, eligible to assign, and left
 * out of the order. Nothing else removes that population -- unmatched removal
 * takes unranked ids, dead removal takes ineligible ones -- so membership is
 * exact, and it is how a prune gets named in the pass log and echoed to an
 * apply rather than passing silently.
 */
export function prunedByProvider(
  baseline: number[],
  order: number[],
  ranked: number[],
  eligible: Set<number> | undefined,
): number[] {
  if (!eligible) return [];
  const kept = new Set(order);
  const rankedSet = new Set(ranked);
  return baseline.filter((id) => !kept.has(id) && rankedSet.has(id) && eligible.has(id));
}

/**
 * The stream order the apply route writes, from the order a caller handed it
 * and what the channel carries live.
 *
 * `allowAssign` says the caller composed the order itself -- the check panel
 * sends what the check composed, assignments included -- so re-composing here
 * would strip every addition back out again, since composeOrder keeps only
 * what the channel already carries. The tail is still worth restoring: a
 * stream assigned to the channel between the check and the apply is in
 * `previous` and not in `order`, and writing `order` verbatim would unassign
 * it without anyone asking. That is what composeOrder's tail does, and it is
 * skipped only when the caller has explicitly asked to drop whatever the
 * order leaves out.
 *
 * `pruned` is the check's per-provider prune: the streams its composition
 * deliberately left out. The apply has no verdicts, so on its own it cannot
 * tell one of those from a stream somebody added in the meantime, and
 * restoring it would put straight back what the operator just took off.
 */
export function composeApplyOrder(
  order: number[],
  previous: number[],
  opts: { allowAssign: boolean; removeUnmatched: boolean; pruned?: Set<number> },
): number[] {
  if (!opts.allowAssign) return composeOrder(order, previous, opts.removeUnmatched);
  if (opts.removeUnmatched) return order;
  const sent = new Set(order);
  return [...order, ...previous.filter((id) => !sent.has(id) && !opts.pruned?.has(id))];
}

/**
 * The streams on a channel that removal must not take on this pass.
 *
 * Two populations, and only the second one is a matter of timing.
 *
 * A stream the catalogue cannot rank -- absent from it, or flagged `is_stale`
 * by Dispatcharr -- is protected outright, however long it stays that way.
 * `plan` drops both kinds before matching (they have no verdict and nothing to
 * rank on), which made them indistinguishable from a stream no rule claimed,
 * and `removeUnmatched` therefore unassigned them. That is what turns a
 * provider outage into permanent damage: the provider stops answering, its M3U
 * comes back empty, Dispatcharr marks that provider's entire catalogue stale,
 * and one pass strips every one of those streams off every channel it served.
 * Nothing puts them back when the provider returns, because an assignment is
 * not something a stream carries -- it is something a channel remembers.
 * Staleness is the provider's problem and Dispatcharr's to clean up; it is not
 * evidence about what the rule wants, so it is not grounds for removal.
 *
 * A stream that really is unclaimed is protected only until `graceMs` has
 * passed since it first went unclaimed -- see `unmatched_since`. `graceMs` of 0
 * removes that half entirely and restores instant removal.
 */
export function protectedFromRemoval(
  assigned: number[],
  ranked: number[],
  byId: Map<number, Stream>,
  unmatchedSince: Map<number, number>,
  now: number,
  graceMs: number,
): Set<number> {
  const rankedSet = new Set(ranked);
  const held = new Set<number>();
  for (const id of assigned) {
    if (rankedSet.has(id)) continue;
    const stream = byId.get(id);
    if (!stream || stream.is_stale) {
      held.add(id);
      continue;
    }
    if (graceMs <= 0) continue;
    // No row yet means this pass is the first to see it unclaimed, so its
    // clock starts now and it has the whole window ahead of it.
    const since = unmatchedSince.get(id) ?? now;
    if (now - since < graceMs) held.add(id);
  }
  return held;
}

/**
 * Which of a channel's streams are unclaimed in the sense the grace period
 * measures: on the channel, absent from the ranking, and not merely unrankable.
 *
 * Split out from `protectedFromRemoval` because it is what gets written to
 * `unmatched_since`, and a stale stream must never appear there -- it would
 * start a clock that expires into a removal the moment the provider's outage
 * outlasts the window, which is the exact failure this all exists to stop.
 */
export function unclaimedStreams(
  assigned: number[],
  ranked: number[],
  byId: Map<number, Stream>,
): number[] {
  const rankedSet = new Set(ranked);
  return assigned.filter((id) => {
    if (rankedSet.has(id)) return false;
    const stream = byId.get(id);
    return Boolean(stream && !stream.is_stale);
  });
}

/**
 * What a pass needs in order to unassign streams that have been dead for a
 * while: the threshold, and the providers whose managed streams have gone dark
 * together and must be left alone entirely.
 *
 * Deliberately no streak map. The counts are read per channel at the moment a
 * write is decided -- see `Store.deadStreaks` -- because a pass-start snapshot
 * is wrong in both directions by the time it is used: it still condemns a
 * stream the pass has since probed alive, and it still spares one that reached
 * the threshold while the pass ran. The outage judgement below is the opposite
 * case and *must* be a snapshot, because it has to be the same answer for
 * every channel a provider's streams appear on.
 */
export interface DeadRemoval {
  /** Consecutive dead checks before a stream may be taken off a channel. */
  after: number;
  /** Providers whose streams this pass must not remove -- see `providersInOutage`. */
  outages: Set<number>;
}

/** Above this share of a provider's *managed* streams reading dead, assume an outage. */
/**
 * The longest a single pass will spend soaking inside the window.
 *
 * Half an hour. A pass that soaks is a pass doing nothing else -- no re-probes,
 * no reorders -- so an unbounded one would let a busy sweep starve the ordinary
 * work for a whole night. Half an hour still fits ten rounds of a three-minute
 * soak per lane, which on eight lanes is eighty streams a pass, and the window
 * is walked across as many passes as it holds.
 *
 * Always taken as the *smaller* of this and what is left of the window, so the
 * sweep cannot run past its own closing time.
 */
/**
 * One soak's outcome as a line for the progress view.
 *
 * Failed connection attempts are separate from drops after media progress.
 */
export function describeSoak(result: SoakResult): string {
  const held = `${Math.round(result.heldMs / 1000)}s`;
  const failed =
    result.failedDials > 0
      ? `${result.failedDials} failed connection${result.failedDials === 1 ? '' : 's'}`
      : '';
  const parts: string[] = [];
  if (result.drops === 0 && result.heldMs === 0) {
    parts.push(failed ? `no usable stream (${failed})` : 'did not connect');
  } else {
    parts.push(
      result.drops > 0
        ? `${result.drops} drop${result.drops === 1 ? '' : 's'} in ${held}`
        : `held ${held} ${result.diagnostics ? 'without a drop' : 'clean'}`,
    );
    if (failed) parts.push(failed);
    if (result.unreachable) parts.push('gave up');
  }
  if (result.diagnostics?.accessDeniedStatus) {
    parts.push(describeSoakAccessDenial(result.diagnostics.accessDeniedStatus));
  }
  if (result.diagnostics?.progress) parts.push(describeSoakProgress(result.diagnostics.progress));
  if (result.diagnostics?.visual) parts.push(describeSoakVisual(result.diagnostics.visual));
  if (result.diagnostics?.videoCoverage) {
    parts.push(
      describeSoakVideoCoverage(result.diagnostics.videoCoverage, result.diagnostics.visual),
    );
  }
  if (result.diagnostics?.audio) parts.push(describeSoakAudio(result.diagnostics.audio));
  if (result.diagnostics?.blackout) {
    parts.push(describeSoakBlackout(result.diagnostics.blackout, result.heldMs));
  }
  if (result.diagnostics?.samplerFailed) {
    parts.push(describeSoakSamplerFailure(result.diagnostics.samplerFailed));
  }
  return parts.join(', ');
}

const SOAK_WINDOW_BUDGET_MS = 30 * 60_000;

/**
 * The most queued soak requests one pass reads.
 *
 * Far above any real queue -- a whole catalogue on the install this was built
 * against is under four thousand -- and there only so a runaway table cannot
 * turn a pass into an unbounded read.
 */
const SOAK_QUEUE_SCAN = 50_000;

const PROVIDER_OUTAGE_SHARE = 0.5;

/**
 * Below this many managed streams, a provider is not judged for an outage at
 * all: the share is too small a sample to mean anything, and a provider with
 * one managed stream would otherwise read 1/1 = a permanent outage and never
 * have that stream cleaned up however long it stayed dead.
 */
const PROVIDER_OUTAGE_MIN_SAMPLE = 4;

/**
 * Providers whose streams have mostly gone dead together, and whose streams
 * removal must therefore not touch.
 *
 * This is the failure that made unmatched removal dangerous, arriving by
 * another road: a provider goes down, every stream on the account stops
 * answering, and their dead streaks climb together until one pass strips the
 * lot off every channel they served. Permanently, because an assignment is
 * something a channel remembers, not something a stream carries -- and unlike
 * the `is_stale` case there is no flag to read, since the provider is still
 * listing the streams it can no longer serve.
 *
 * A streak alone cannot tell an outage from a channel's own feeds dying. The
 * shape can: a real outage takes the whole account with it.
 *
 * `probed` is what makes that shape measurable, and getting it wrong makes
 * this guard useless rather than merely blunt. The population is the streams
 * Podium *manages* on that provider -- the ones that can appear in the cache at
 * all, since `pruneOutside` deletes every row outside the candidate set. It is
 * emphatically not the provider's catalogue: `client.streams()` returns every
 * stream on the account, managed or not, and against that denominator a
 * provider with 400 managed streams out of 20,000 listed reads 2% dead in a
 * total blackout, which is nowhere near any threshold worth setting.
 *
 * Deliberately blunt and deliberately conservative -- it costs a slower cleanup
 * on a provider that is genuinely half dead, and saves every assignment on one
 * that is merely down.
 */
export function providersInOutage(
  byId: Map<number, Stream>,
  streaks: Map<number, number>,
  probed: Set<number>,
  share = PROVIDER_OUTAGE_SHARE,
  minSample = PROVIDER_OUTAGE_MIN_SAMPLE,
): Set<number> {
  const managed = new Map<number, number>();
  const dead = new Map<number, number>();
  for (const [streamId, stream] of byId) {
    if (!probed.has(streamId)) continue;
    managed.set(stream.providerId, (managed.get(stream.providerId) ?? 0) + 1);
    if (streaks.has(streamId)) {
      dead.set(stream.providerId, (dead.get(stream.providerId) ?? 0) + 1);
    }
  }
  const out = new Set<number>();
  for (const [providerId, count] of managed) {
    if (count < minSample) continue;
    if ((dead.get(providerId) ?? 0) / count > share) out.add(providerId);
  }
  return out;
}

/**
 * The pass's removal plan, or undefined when the setting is off.
 *
 * Floored *before* the guard, not after. `num()` accepts any finite number and
 * the settings form will persist one, so a threshold of 0.5 would otherwise
 * pass an `after <= 0` check and then floor to zero -- and a threshold of zero
 * condemns every dead stream on its first dead verdict, which is the accident
 * this setting being off by default exists to prevent.
 *
 * Only genuinely dead streams count toward the outage shape. `deadStreams`
 * reports black screens too, and those are *alive*: they sink in the ranking,
 * and any live verdict resets the streak in `Store.put`, so a slate can never
 * accumulate its way to being removed. The same goes for a stream under the
 * bitrate floor.
 */
export function deadRemovalPlan(
  after: number,
  rows: DeadStreamRow[],
  byId: Map<number, Stream>,
  probed: Set<number>,
): DeadRemoval | undefined {
  const threshold = Math.floor(after);
  if (!Number.isFinite(threshold) || threshold <= 0) return undefined;
  const streaks = new Map<number, number>();
  for (const row of rows) {
    if (verdictStatus(row.result) !== 'dead') continue;
    streaks.set(row.streamId, row.deadStreak);
  }
  return { after: threshold, outages: providersInOutage(byId, streaks, probed) };
}

/**
 * Take the long-dead streams out of a composed order.
 *
 * Applied to the order rather than to the channel's current streams so that it
 * reads the same list the write does -- and because the order is ranked, which
 * is what makes the rescue below pick the least-bad stream rather than an
 * arbitrary one.
 *
 * `streaks` must be read at the moment the write is decided rather than taken
 * from the pass-start plan; `Store.deadStreaks` says why, and only lists a
 * stream whose verdict is dead right now. `alive` is the same guarantee from
 * the other side: the verdicts this pass actually ranked on. A stream the pass
 * has just probed alive is exempt, full stop -- where those two could ever
 * disagree the one saying "do not remove it" wins, because that is the
 * direction that cannot be undone.
 *
 * Four streams are spared whatever their streak. One the pass found alive. One
 * the catalogue no longer carries, and one the provider has marked stale, for
 * exactly the reasons `protectedFromRemoval` spares them: neither is evidence
 * about this channel. And the last stream on a channel is never removed -- a
 * channel serving nothing is worse than one serving a dead stream, which at
 * least says what happened, and a channel ranked off its own assignment could
 * never get a stream back once its lineup was empty.
 */
export function dropDeadStreams(
  order: number[],
  byId: Map<number, Stream>,
  removal: DeadRemoval | undefined,
  streaks: Map<number, number> = new Map(),
  alive: Set<number> = new Set(),
): { order: number[]; dropped: number[] } {
  if (!removal) return { order, dropped: [] };
  const condemned = new Set<number>();
  for (const id of order) {
    const stream = byId.get(id);
    if (!stream || stream.is_stale) continue;
    if (alive.has(id)) continue;
    if (removal.outages.has(stream.providerId)) continue;
    const streak = streaks.get(id);
    if (streak === undefined || streak < removal.after) continue;
    condemned.add(id);
  }
  if (condemned.size === 0) return { order, dropped: [] };

  const kept = order.filter((id) => !condemned.has(id));
  if (kept.length > 0) return { order: kept, dropped: [...condemned] };

  const rescued = order[0];
  if (rescued === undefined) return { order: kept, dropped: [...condemned] };
  condemned.delete(rescued);
  return { order: [rescued], dropped: [...condemned] };
}

/**
 * Catalogue snapshot rows for one channel's streams in a given order. Exported
 * because the apply/unassign routes write orders too and their snapshots must
 * stay as current as the worker's. An id the fetched catalogue never returned
 * is skipped rather than guessed at: a row with no provider would say more
 * than the data does.
 */
export function catalogueRows(
  channel: { id: number; name: string },
  order: number[],
  byId: Map<number, Stream>,
  providerNames: Map<number, string>,
): CatalogueRow[] {
  const rows: CatalogueRow[] = [];
  order.forEach((streamId, slot) => {
    const stream = byId.get(streamId);
    if (!stream) return;
    rows.push({
      channelId: channel.id,
      channelName: channel.name,
      slot,
      streamId,
      providerId: stream.providerId,
      providerName: providerNames.get(stream.providerId) ?? String(stream.providerId),
      ...(stream.streamHash && { streamHash: stream.streamHash }),
    });
  });
  return rows;
}

/**
 * The order to write back when one stream is being taken off a channel.
 *
 * `live` has to be what Dispatcharr holds right now, not the list the caller is
 * looking at. The channel editor draws from a snapshot up to five minutes old,
 * so posting its copy back minus one id would also undo any reordering the
 * worker did in between and resurrect anything something else had already
 * unassigned. Filtering one id out of the live array changes exactly one thing,
 * and asking twice is the same as asking once.
 */
export function withoutStream(live: number[], streamId: number): number[] {
  return live.filter((id) => id !== streamId);
}

/** Streams on a channel, split by why they are missing from a ranked order. */
export interface AssignedSplit {
  /** Claimed by nothing. The only streams a drop may take. */
  unclaimed: number[];
  /** Claimed, but with no probe verdict this pass. */
  unprobed: number[];
}

/**
 * Why each assigned stream is absent from a ranking -- rule, or capacity.
 *
 * Two different answers that a ranked list alone cannot tell apart, because a
 * stream is missing from it either way. The on-demand check conflated them: it
 * read "not in the proposed order" as "the rule does not claim this", and
 * offered to unassign the result. On a provider whose `max_streams` is 1, every
 * stream is skipped for want of a slot the moment a viewer is reserved for, so
 * the offer was to delete streams the rule claims perfectly well -- with the
 * channel's own rule named as the justification.
 *
 * `unprobed` is therefore not a softer `unclaimed`; it is the signal that a drop
 * must not be offered at all, the same conclusion the worker reaches when it
 * refuses to reorder a channel it lacks a verdict for.
 */
export function splitAssigned(
  assigned: number[],
  claimed: Set<number>,
  probed: Set<number>,
): AssignedSplit {
  return {
    unclaimed: assigned.filter((id) => !claimed.has(id)),
    unprobed: assigned.filter((id) => claimed.has(id) && !probed.has(id)),
  };
}

/**
 * Candidates for a channel the rules file says nothing about.
 *
 * Another app creates channels as fixtures appear -- a whole `Auto | SPORT`
 * group that exists for one evening -- and assigns their streams itself. Nothing
 * in the rules file names them, so `matcher.rules` has no entry and the normal
 * path skips them before eligibility is ever consulted. For an
 * `after_epg_start` group that is backwards: the operator has already said
 * "probe this group once its programme starts", and a channel that carries its
 * own lineup needs no alias to say which streams that means. The assignment *is*
 * the rule. `assigned` is the same bargain without the kickoff clause, for
 * someone whose lineups are already curated and who wants only the ranking.
 *
 * Both are modes an operator set on a named group -- see `assignmentIsRule`.
 * Under `always`, the default every unconfigured group falls back to, this
 * would sweep every rule-less channel in the install into the backlog.
 *
 * Nothing is ever assigned from here -- `composeOrder` still intersects with
 * what the channel carries -- so this only ever reorders and probes streams
 * Dispatcharr already put on the channel.
 */
export function assignedCandidates(
  channel: Channel,
  byId: Map<number, Stream>,
  excludedGroups: Set<number>,
  groupNames?: Map<number, string>,
  filter?: ProviderGroupFilter,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const seen = new Set<number>();
  for (const streamId of channel.streams) {
    if (seen.has(streamId)) continue;
    const stream = byId.get(streamId);
    if (!stream) continue;
    // The one guard that still applies. An excluded provider group is the
    // operator saying those streams are not candidates for anything; the name
    // guards (region, timeshift, radio) exist to stop a rule *claiming* a
    // stream it was never meant to, and nothing is being claimed here.
    if (stream.groupId != null && excludedGroups.has(stream.groupId)) continue;
    if (
      filter &&
      !groupAllowed(stream.groupId == null ? undefined : groupNames?.get(stream.groupId), filter)
    )
      continue;
    seen.add(streamId);
    // Step order 0 for all of them, not the position in the channel's array.
    // Step order is a hard tier above quality in alias mode, so ranking by
    // assignment position would pin the existing order and leave the best
    // stream wherever the other app happened to put it -- which is the entire
    // thing being asked for here.
    out.push([streamId, 0]);
  }
  return out;
}

/**
 * What a pass worked out about one channel, computed once.
 *
 * Matching a rule against ~22,000 streams and reading a verdict per candidate
 * is the expensive half of planning, and it used to happen three times a pass:
 * once in `plan`, again in the cache-only reorder walk, and again per channel
 * as its probes came back. All three asked the same questions of the same
 * snapshot and could only ever get the same answers -- with one exception,
 * which was a bug rather than a feature: the cache-only walk read verdicts
 * without `PODIUM_UNKNOWN_BITRATE_TTL_MS`, so a stream the planner had already
 * booked for a re-probe still counted as a hit there, and the channel was
 * written twice in one pass on two different readings of the same row.
 */
export interface PlannedChannel {
  channel: Channel;
  /**
   * Matched streams the channel could actually be ranked on, in match order:
   * anything the catalogue no longer carries, or that the provider has marked
   * stale and is about to delete, is dropped here rather than at each use.
   */
  hits: Array<[number, number]>;
  /**
   * Cache-fresh variant verdicts, by stream, then by variant -- by login. A
   * stream whose verdict is only partly fresh appears here with the fresh
   * subset: a channel completing mid-pass ranks from these plus whatever its
   * probes just returned.
   */
  fresh: Map<number, Map<number, ProbeResult>>;
  /** Hits whose every variant was fresh -- nothing was queued for them. */
  settled: Set<number>;
  /** Every hit is settled, so this channel needs no probing. */
  cacheComplete: boolean;
  /**
   * The audio-only answer this channel ranks under: the group's toggle, or
   * Dispatcharr's own radio classification -- `channelIsAudioOnly` in `plan`,
   * the same value every probe job for the channel carries.
   */
  audioOnly?: boolean;
  /**
   * Probe this channel, rank it, and write nothing back -- see `measureOnly`
   * in `eligibility.ts`. Resolved in `plan` with the rest of the policy so the
   * two write paths cannot disagree about it.
   */
  measureOnly?: boolean;
  /**
   * The resolution floor this channel ranks under: its rule's, else its
   * group's. Resolved in `plan` for the same reason as `measureOnly`.
   */
  minResolution?: MinResolution;
  /** The ceiling this channel ranks under, resolved alongside the floor. */
  maxResolution?: MaxResolution;
  preferredAudioLanguage?: string;
  retentionRules?: string;
  measurementTimes?: Map<ProbeResult, number>;
}

/**
 * One re-check request as a pass tallied it: the instant it was armed at, and
 * how many of the verdicts it retired no probe has replaced yet. A group mark
 * (or the catalogue's, as `ALL_GROUPS`) carries `groupId`; a channel mark
 * carries `channelId`, because the two ids share a range and must not be
 * mistaken for one another.
 */
export type OutstandingMark =
  | { groupId: number; forcedAt: number; remaining: number }
  | { channelId: number; forcedAt: number; remaining: number };

export interface OpenJobItem {
  job: ProbeJob;
  age: number;
}

export function selectLaneSlice<T extends OpenJobItem>(
  openJobs: T[],
  totalSlice: number,
  limits: Map<string, number>,
): T[] {
  if (openJobs.length === 0 || totalSlice <= 0) return [];

  const byLane = new Map<string, T[]>();
  for (const item of openJobs) {
    const key = laneKey(item.job.providerId, item.job.profileId);
    const list = byLane.get(key) ?? [];
    list.push(item);
    byLane.set(key, list);
  }

  let totalCapacity = 0;
  for (const [key, list] of byLane) {
    if (list.length > 0) {
      const limit = limits.get(key) ?? 1;
      totalCapacity += limit;
    }
  }

  if (totalCapacity === 0) return [];

  const selected: T[] = [];
  const remainingByLane = new Map<string, T[]>();
  let remainingQuota = totalSlice;

  for (const [key, list] of byLane) {
    const limit = limits.get(key) ?? 1;
    const share = Math.ceil(totalSlice * (limit / totalCapacity));
    const count = Math.min(share, list.length, remainingQuota);
    selected.push(...list.slice(0, count));
    remainingQuota -= count;
    if (list.length > count) {
      remainingByLane.set(key, list.slice(count));
    }
  }

  if (remainingQuota > 0 && remainingByLane.size > 0) {
    const leftover: T[] = [];
    for (const list of remainingByLane.values()) {
      leftover.push(...list);
    }
    leftover.sort((a, b) => b.age - a.age);
    selected.push(...leftover.slice(0, remainingQuota));
  }

  return selected;
}

export interface LaneBudgets {
  /** Lane key -> that login's connection cap. */
  base: Map<string, number>;
  /** Lane key -> connections already spoken for by live viewers. */
  viewers: Map<string, number>;
  /**
   * Lane key -> viewers Dispatcharr actually named this login for, without the
   * `streamViewers` fallback folded in.
   *
   * `viewers` is deliberately generous: where nothing can be attributed it
   * hands a provider-wide count to the default lane, so capacity is never
   * over-spent. That makes it a good budget and a terrible identity. A watched
   * channel usually carries a stream from every provider, so the count behind
   * it says "one of these logins is serving this viewer" while reading exactly
   * like "all of them are". Anything deciding *which* provider somebody is on
   * has to use this instead -- see `Pacer.yieldedProviders`.
   */
  attributed: Map<string, number>;
  /**
   * Lane key -> provider id, so the per-lane bookkeeping can still be
   * displayed per provider: the progress bars were per provider before
   * profiles split the lanes, and one login is not a row anyone asked for.
   */
  provider: Map<string, number>;
}

/**
 * What each login may use this pass, before the pacer takes its reserve.
 *
 * The viewer arithmetic is the part worth explaining. There are three counts
 * of the same thing and they disagree in exactly the cases that matter.
 *
 * `viewersByProfile` is the good one: playback stats name the M3U profile
 * Dispatcharr chose for each session, so a viewer is charged to the lane
 * they are really occupying. `current_viewers` on the profile row claims to
 * say the same thing, but it is a database column rather than Dispatcharr's
 * live connection accounting -- on the builds checked it is never written, so
 * it reads zero while somebody is watching. Whichever reports more viewers for
 * a login wins, so an install where either is maintained is counted honestly
 * and one where neither is falls through to the third.
 *
 * That third is `streamViewers`, derived from the stream rows and the activity
 * probe. It is per provider, it is what this has always paced against, and it
 * sees viewers the other two miss. Whatever it counts beyond what the logins
 * claim goes to the default lane -- the login Dispatcharr tries first, and so
 * the one an unattributed viewer is most likely on. When nothing is attributed
 * at all that hands the whole provider-wide count to the default lane, which
 * is precisely the behaviour before profiles existed. A provider with no
 * default login (its default profile deactivated) has no lane to carry the
 * remainder, so it is spread over the logins it does have rather than dropped.
 */
export function laneBudgets(
  loginsByProvider: Map<number, ProviderLogin[]>,
  streamViewers: Map<number, number>,
  viewersByProfile?: Map<number, number>,
): LaneBudgets {
  const budgets: LaneBudgets = {
    base: new Map(),
    viewers: new Map(),
    attributed: new Map(),
    provider: new Map(),
  };
  for (const [providerId, logins] of loginsByProvider) {
    if (logins.length === 0) continue;
    // Per login, the larger of what the profile row claims and what the live
    // sessions show. Neither under-counts on an install that maintains it, and
    // a login named by no session simply keeps its own figure.
    const attributed = new Map<ProviderLogin, number>(
      logins.map((login) => [
        login,
        Math.max(
          login.currentViewers,
          (login.dispatcharrProfileId === null
            ? undefined
            : viewersByProfile?.get(login.dispatcharrProfileId)) ?? 0,
        ),
      ]),
    );
    const claimed = [...attributed.values()].reduce((sum, n) => sum + n, 0);
    const unattributed = Math.max(0, (streamViewers.get(providerId) ?? 0) - claimed);
    const fallback = logins.find((login) => login.isDefault) ?? null;
    // Spread over every login when there is no default to carry it, rounded
    // up: half a viewer still occupies a whole connection.
    const share = fallback ? 0 : Math.ceil(unattributed / logins.length);
    for (const login of logins) {
      const key = laneKey(providerId, login.id);
      budgets.provider.set(key, providerId);
      budgets.base.set(key, login.maxStreams);
      const named = attributed.get(login) ?? 0;
      budgets.attributed.set(key, named);
      budgets.viewers.set(key, named + (login === fallback ? unattributed : share));
    }
  }
  return budgets;
}

/** What `watchForViewers` needs to tell an arrival from the sitting tenant. */
export interface ViewerGuard {
  /** M3U profile id -> provider id, for placing a playback session on an account. */
  providerOfProfile: Map<number, number>;
  /** Providers this pass opened lanes on. Nothing else can be disturbed by it. */
  open: Set<number>;
  /** Sessions per provider when the pass started. See `blockingSession`. */
  baseline: Map<number, number>;
}

/**
 * The session, if any, that should stop this pass.
 *
 * Three answers, in the order they are cheap to be sure of. A session
 * Dispatcharr named no profile for, or named one no login here claims, blocks
 * unconditionally: the pacer fails closed on a viewer it cannot place and the
 * run has to agree with it, or the pass carries on under a decision the pacer
 * would not have made. A session on a provider this pass never opened is not
 * this pass's business. What is left is a session on a provider being probed,
 * and the count is what matters rather than the fact -- `probeWatchedProvider`
 * opens accounts that *already* have a viewer on them, so "somebody is on a
 * provider we are using" is the normal, deliberate state of that mode, and
 * only somebody *extra* is news.
 *
 * Sessions carry no identity of their own -- `/proxy/ts/status` gives a channel
 * and a profile, and the same viewer changing channel produces a different row
 * -- so counting per provider is the only handle there is. It behaves well
 * where identity would not: a viewer switching channels holds the count at
 * one, and a viewer who stops and restarts dips it to zero and back rather
 * than reading as an arrival.
 */
export function blockingSession(
  sessions: ActiveSession[],
  guard: ViewerGuard,
): ActiveSession | null {
  const onOpenProviders = new Map<number, ActiveSession[]>();
  for (const session of sessions) {
    if (session.profileId === null) return session;
    const provider = guard.providerOfProfile.get(session.profileId);
    if (provider === undefined) return session;
    if (!guard.open.has(provider)) continue;
    const seen = onOpenProviders.get(provider);
    if (seen) seen.push(session);
    else onOpenProviders.set(provider, [session]);
  }
  for (const [provider, live] of onOpenProviders) {
    if (live.length > (guard.baseline.get(provider) ?? 0)) return live.at(-1) ?? null;
  }
  return null;
}

export interface StreamSettler {
  /** Record one queued probe landing -- a verdict, or null when it never ran. */
  landed(job: ProbeJob, result: ProbeResult | null): void;
  /**
   * Settle every stream still waiting on a probe that will never land.
   *
   * The scheduler skips queued jobs outright once the run aborts, without ever
   * calling the probe, so a stream whose second login was skipped would sit
   * half-landed forever: its first login's verdict cached but never counted
   * and never published. Called after the run, it settles those on whatever
   * did land.
   */
  drain(): void;
}

export interface StreamSettlerDeps {
  weights: Weights;
  /**
   * Fires once per stream, when the last probe queued for it this pass lands.
   * A stream whose every queued probe failed or was skipped settles with no
   * verdict, exactly as a lone failed probe always did.
   */
  onSettled: (
    streamId: number,
    best: ProbeResult | null,
    /** Whether the stream was probed as a video-less feed. */
    audioOnly: boolean,
  ) => void;
}

/**
 * Collapses a pass's probe results into the one verdict per stream everything
 * downstream works on.
 *
 * Pooling queues one probe per stream, so this fires the moment that probe
 * returns. It stays general over several probes per stream because that is
 * what makes the guarantee it exists for -- one settlement, one stats write,
 * one ranking input per stream -- a property of this function rather than of
 * how the planner happens to queue work.
 */
export function makeStreamSettler(jobs: ProbeJob[], deps: StreamSettlerDeps): StreamSettler {
  const pending = new Map<
    number,
    { left: number; landed: VariantVerdict[]; audioOnly?: boolean }
  >();
  for (const job of jobs) {
    const entry = pending.get(job.streamId) ?? { left: 0, landed: [], audioOnly: job.audioOnly };
    entry.left += 1;
    if (job.audioOnly) entry.audioOnly = true;
    pending.set(job.streamId, entry);
  }
  return {
    landed(job: ProbeJob, result: ProbeResult | null): void {
      const entry = pending.get(job.streamId);
      if (!entry) return;
      entry.left -= 1;
      if (result !== null) entry.landed.push({ variantId: job.profileId, result });
      if (entry.left > 0) return;
      pending.delete(job.streamId);
      deps.onSettled(
        job.streamId,
        pickBestVariant(entry.landed, deps.weights, entry.audioOnly),
        Boolean(entry.audioOnly),
      );
    },
    drain(): void {
      for (const [streamId, entry] of pending) {
        deps.onSettled(
          streamId,
          pickBestVariant(entry.landed, deps.weights, entry.audioOnly),
          Boolean(entry.audioOnly),
        );
      }
      pending.clear();
    },
  };
}

export interface RunSummary {
  runId: string;
  contentObserved?: boolean;
  elapsedMs: number;
  channels: number;
  probed: number;
  cached: number;
  dead: number;
  reordered: number;
  /** Channels already in the ranked order, so nothing was written. */
  unchanged: number;
  /** Streams put onto a channel that did not carry them -- see PODIUM_AUTO_ASSIGN. */
  assigned: number;
  /**
   * Streams taken off a channel for being dead too long -- see
   * PODIUM_REMOVE_DEAD_AFTER_CHECKS. Counted apart from the reorder that
   * carried them, because removal is the one write here with no undo.
   */
  removed: number;
  skipped: number;
  /** Streams a saturated provider left for a later pass -- still real work. */
  deferred: number;
  /**
   * Channels probed under a measure-only policy, whose order was deliberately
   * not written.
   *
   * Reported rather than folded into `unchanged`, which means something else
   * entirely -- the channel was already in the ranked order. These were ranked
   * and the ranking was withheld, and an install whose fixture groups are all
   * measure-only would otherwise read as doing nothing every pass.
   */
  measured: number;
  /** Streams needing a probe when this pass planned, before the slice. */
  backlog: number;
  /**
   * When the earliest eligible cached verdict expires, or null when there is
   * nothing cached to expire. Only counts streams a pass could actually probe.
   */
  nextDueAt: number | null;
  /**
   * The earliest instant a channel this pass held back could be found eligible:
   * a kickoff the clock alone decides, or -- for everything the rows in hand
   * cannot date -- the next EPG grid landing. Null when neither applies, which
   * on a settled install means nothing was held back at all.
   *
   * An excluded group never appears here. Only an operator clears that one, and
   * waking for it would be the once-a-minute crawl all over again.
   */
  nextEligibleAt: number | null;
  /**
   * Streams still needing a probe that a provider lane actually existed for:
   * opened by the pass but not settled with a verdict -- the slice the pacer
   * left for later, plus anything skipped or failed. The subset of `backlog`
   * the loop may sleep on: jobs on a saturated provider are counted as
   * deferred work, and jobs on an inactive one can never run at all, but
   * anything left here is work this install could have done and must come
   * straight back to. Streams the pass served earned verdicts and no longer
   * count: keeping them made every productive pass look backlogged, which
   * held the catalogue-reuse gates shut after partial progress.
   */
  runnableBacklog: number;
  /**
   * Soak requests a pass could drain right now and has not yet.
   *
   * The soak half of `runnableBacklog`, and there for the same reason: work the
   * loop must come straight back to rather than idle-sleeping on. Without it a
   * pass that soaked one round of a group looked like a pass that did nothing
   * -- it probed nothing and reordered nothing -- so the loop slept for up to
   * PODIUM_IDLE_MAX_MS with the queue still full, which on a baseline run
   * roughly halved the rate the providers would have allowed.
   *
   * "Could drain right now" is the part that matters. Sweep-sourced rows only
   * count while the soak window is open: counting them outside it would keep
   * the loop crawling Dispatcharr once a minute all afternoon to learn, every
   * time, that it may not start them yet.
   */
  soakBacklog: number;
  /**
   * Least-recently probed eligible stream (the honest "Oldest check"), or null
   * when nothing managed has been probed yet. Excluded/unmatched/removed streams
   * never appear here, unlike the cache-wide MIN(probed_at).
   */
  oldestProbedAt: number | null;
  eligibleChannels: number;
  heldBack: Record<string, number>;
  lanes: Record<string, { limit: number; done: number; failed: number }>;
  paused: boolean;
}

export interface RunnerDeps {
  /**
   * Resolved per run, not captured once.
   *
   * Settings are editable at runtime, so holding a Config for the life of the
   * process would reintroduce exactly the staleness the rules reload fixed --
   * toggling dry run in the UI would appear to work and change nothing.
   */
  config: () => Config;
  store: Store;
  /**
   * Re-read at the start of every run, so a rule edited in the UI takes effect
   * on the next pass rather than on the next restart.
   */
  rules: RulesSource;
  /**
   * Outbound webhook notifications, when one is configured. Optional so a
   * Runner built without one -- most tests, and any tooling that ranks
   * without writing -- simply stays quiet. Only the fire-and-forget half is
   * needed here: a write never waits on a consumer. The URL is read from the
   * same live `config` above at send time, so a URL edited in the UI takes
   * effect on the next event rather than on the next restart.
   */
  notify?: { send: (event: WebhookEvent) => void };
  log?: (message: string) => void;
}

export class Runner {
  lastRun: RunSummary | null = null;
  private running = false;
  private serverGroupTurn = 0;
  private catalogueContext: {
    key: string;
    activityKey: string;
    rules: Rules;
    fetchedAt: number;
  } | null = null;
  private streamCatalogue: { key: string; fetchedAt: number; streams: Stream[] } | null = null;
  private progressWrittenAt = -Infinity;
  private progressFlush: ReturnType<typeof setTimeout> | null = null;
  private activeAbort: AbortFlag | null = null;
  /** The EPG grid is large and slow-changing; reuse it across passes. */
  private readonly epg = new EpgCache<unknown[]>();
  /**
   * Channel id -> start of the programme its "after kickoff" line was logged
   * for. One entry per channel at most: the next event replaces it.
   */
  private readonly kickoffLogged = new Map<number, number>();
  /**
   * The last reason a rules sync refused, so a refusal that holds for days is
   * logged when it starts rather than on every pass.
   */
  private ruleSyncRefusal = '';
  /**
   * The no-capacity line, once per episode rather than once per pass -- a
   * provider with viewers stays at capacity for the length of a game, and the
   * per-pass line buried everything else in the log across a viewing evening.
   */
  private readonly deferredLog = new DeferralLog();
  /** Channel orders written during this pass, flushed to catalogue.json once. */
  private catalogueOrdersPending = false;
  private progress: Omit<Progress, 'updatedAt'> = {
    runId: null,
    phase: 'idle',
    startedAt: null,
    probed: 0,
    total: 0,
    dead: 0,
    reordered: 0,
    unchanged: 0,
    cached: 0,
    deferred: 0,
    backlog: 0,
    dueAt: null,
    heldBack: {},
    lanes: [],
    message: '',
    nextRunAt: null,
    tickMs: 0,
    maxAgeMs: 0,
    oldestManagedProbedAt: null,
  };

  constructor(private readonly deps: RunnerDeps) {}

  /**
   * Publish when the next pass is due.
   *
   * The loop owns the timer, not the runner, so it has to hand the time over
   * for the UI to see it.
   */
  noteNextRun(at: number | null): void {
    this.emit({ nextRunAt: at });
  }

  /** Built per run so a changed freshness target takes effect immediately. */
  private pacerFor(config: Config): Pacer {
    const pacerConfig: PacerConfig = {
      maxAgeMs: config.PODIUM_MAX_AGE_MS,
      tickMs: config.PODIUM_TICK_MS,
      pauseWhenWatching: config.PODIUM_PAUSE_WHEN_WATCHING,
      probeIdleProviders: config.PODIUM_PROBE_IDLE_PROVIDERS,
      probeWatchedProvider: config.PODIUM_PROBE_WATCHED_PROVIDER,
      watchedFreeSlots: config.PODIUM_WATCHED_FREE_SLOTS,
      minFreeSlots: config.PODIUM_MIN_FREE_SLOTS,
      maxSlice: config.PODIUM_MAX_SLICE,
    };
    return new Pacer(pacerConfig);
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Stop the active pass after any in-flight probe finishes. */
  abort(): void {
    this.activeAbort?.abort();
  }

  /**
   * Publish progress for the UI.
   *
   * The worker and the web process are separate, so this goes through the
   * store rather than memory. In-flight probes coalesce writes over 250 ms;
   * phase changes flush immediately, including the final counters.
   */
  private emit(patch: Partial<Omit<Progress, 'updatedAt'>>): void {
    const previousPhase = this.progress.phase;
    this.progress = { ...this.progress, ...patch };
    const flush = () => {
      if (this.progressFlush) clearTimeout(this.progressFlush);
      this.progressFlush = null;
      try {
        this.deps.store.setProgress(this.progress);
        this.progressWrittenAt = Date.now();
      } catch {
        // Progress is diagnostics; never let it take a run down.
      }
    };
    const remaining = 250 - (Date.now() - this.progressWrittenAt);
    if (
      previousPhase === this.progress.phase &&
      this.progress.phase === 'probing' &&
      remaining > 0
    ) {
      if (!this.progressFlush) this.progressFlush = setTimeout(flush, remaining);
      return;
    }
    flush();
  }

  /**
   * Drop rules whose channel Dispatcharr has deleted -- see `pruneDeletedChannelRules`.
   *
   * Here because the channel listing is the one read every pass makes whether
   * or not it goes on to pause, so a deletion is noticed within a pass at no
   * extra crawl. Never allowed to fail the pass: a rule for a deleted channel
   * does no harm for one more.
   */
  private async syncRules(
    client: DispatcharrClient,
    channels: Channel[],
    rulesPath: string,
    log: (message: string) => void,
  ): Promise<void> {
    try {
      const outcome = await withRulesLock(() =>
        pruneDeletedChannelRules(
          rulesPath,
          channels.map((c) => c.id),
          async (id) => {
            if ((await client.channel(id)) !== null) return false;
            this.deps.store.clearDeletedChannelState(id);
            return true;
          },
        ),
      );
      if (outcome?.refused) {
        if (outcome.refused !== this.ruleSyncRefusal) log(`rules not synced: ${outcome.refused}`);
        this.ruleSyncRefusal = outcome.refused;
        return;
      }
      this.ruleSyncRefusal = '';
      if (!outcome) return;
      const n = outcome.removed.length;
      const named = outcome.removed.map((r) => (r.name ? `${r.id} (${r.name})` : String(r.id)));
      log(
        `removed ${n} rule${n === 1 ? '' : 's'} for channels deleted in Dispatcharr: ` +
          named.slice(0, 20).join(', ') +
          (n > 20 ? `, and ${n - 20} more` : '') +
          `; the previous file is at ${outcome.backup}`,
      );
    } catch (error) {
      log(`rules not synced: ${errorText(error)}`);
    }
  }

  async runOnce(): Promise<RunSummary> {
    // Two passes reordering the same channel would race each other into
    // Dispatcharr, so overlap is refused rather than queued.
    if (this.running) throw new Error('a run is already in progress');
    this.running = true;
    this.catalogueOrdersPending = false;

    const config = this.deps.config();

    // Nothing to authenticate with yet. A quiet no-op beats a stack trace every
    // tick: this is the expected state between first start and someone filling
    // in the settings page, and the config is re-read each pass, so the run
    // after they save picks the credentials up on its own.
    if (!config.hasCredentials) {
      this.running = false;
      this.emit({
        runId: '',
        phase: 'idle',
        startedAt: Date.now(),
        probed: 0,
        total: 0,
        dead: 0,
        reordered: 0,
        unchanged: 0,
        cached: 0,
        deferred: 0,
        backlog: 0,
        dueAt: null,
        heldBack: {},
        lanes: [],
        message: 'waiting for Dispatcharr credentials — add them in Settings',
        nextRunAt: null,
        tickMs: config.PODIUM_TICK_MS,
        maxAgeMs: config.PODIUM_MAX_AGE_MS,
      });
      return {
        runId: '',
        elapsedMs: 0,
        channels: 0,
        probed: 0,
        cached: 0,
        dead: 0,
        reordered: 0,
        unchanged: 0,
        assigned: 0,
        removed: 0,
        skipped: 0,
        deferred: 0,
        backlog: 0,
        measured: 0,
        nextDueAt: null,
        nextEligibleAt: null,
        runnableBacklog: 0,
        soakBacklog: 0,
        oldestProbedAt: null,
        eligibleChannels: 0,
        heldBack: { 'no credentials': 1 },
        lanes: {},
        paused: true,
      };
    }

    const pacer = this.pacerFor(config);
    const { store } = this.deps;
    const statsWrites = new Set<Promise<void>>();
    // Picked up fresh each run; the source only re-parses when the file moved.
    // plan() and reorderCachedOnly() fetch the matcher themselves, so only the
    // eligibility is needed at this level.
    const { eligibility } = this.deps.rules.get();
    const log = this.deps.log ?? (() => {});
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const started = Date.now();
    let runRecorded = false;
    delete this.progress.measured;
    delete this.progress.soaked;
    delete this.progress.soakTotal;
    delete this.progress.soakDrops;
    delete this.progress.soakVideo;
    delete this.progress.soakDeferred;
    delete this.progress.soakHolds;
    this.emit({
      runId,
      phase: 'fetching',
      startedAt: started,
      probed: 0,
      total: 0,
      dead: 0,
      reordered: 0,
      unchanged: 0,
      cached: 0,
      deferred: 0,
      backlog: 0,
      dueAt: null,
      heldBack: {},
      lanes: [],
      message: 'fetching channels and streams',
      // Republished every run so an interval or target changed in the UI shows
      // up in the schedule line rather than a value from boot.
      nextRunAt: null,
      tickMs: config.PODIUM_TICK_MS,
      maxAgeMs: config.PODIUM_MAX_AGE_MS,
    });

    const counters = {
      probed: 0,
      cached: 0,
      dead: 0,
      reordered: 0,
      unchanged: 0,
      /** Channels probed under a measure-only policy and deliberately not written. */
      measured: 0,
      /** Streams this pass put onto a channel that did not carry them. */
      assigned: 0,
      /** Streams this pass took off a channel for being dead too long. */
      removed: 0,
      skipped: 0,
      deferred: 0,
      backlog: 0,
      nextDueAt: null as number | null,
      nextEligibleAt: null as number | null,
      runnableBacklog: 0,
      oldestProbedAt: null as number | null,
    };
    const heldBack: Record<string, number> = {};

    try {
      const client = new DispatcharrClient(config.DISPATCHARR_URL, {
        apiKey: config.DISPATCHARR_API_KEY,
        username: config.DISPATCHARR_USERNAME,
        password: config.DISPATCHARR_PASSWORD,
      });
      const providerSource = reorderChannelKey(config.DISPATCHARR_URL, undefined);
      const providerProbeProxy = probeProxyBase(config);
      await client.login();

      // Settle the pass with a reason. Three different things pause a run and
      // they need different answers: the activity probe failed (check
      // Dispatcharr), somebody is watching (nothing to do), or nobody is
      // watching but viewers have consumed every provider's capacity anyway.
      // `idle` alone cannot tell the first two apart -- the fail-closed path
      // reports `idle: false` -- so each caller names its own cause.
      const pause = (msg: string): RunSummary => {
        log(msg);
        this.emit({ phase: 'paused', message: msg });
        return this.finish(runId, started, counters, heldBack, 0, {}, true);
      };

      // Channels and providers first, and deliberately *only* those.
      //
      // A pass that is about to pause because someone is watching never looks
      // at the stream catalogue it used to fetch first: `pausedByActivity` is
      // decided by the activity read alone, and the viewer counts derived from
      // `streams` are not consulted. Fetching 22,000 streams across 44 pages to
      // then discard them is pure load -- and it lands on Dispatcharr at
      // exactly the moment Dispatcharr is busy serving the viewer. Measured on
      // a live install, 53% of passes paused this way.
      const [channels, providers] = await Promise.all([client.channels(), client.providers()]);
      await this.syncRules(client, channels, config.rulesPath, log);

      const uuidMap = new Map<string, number>(
        channels.filter((c) => Boolean(c.uuid)).map((c) => [c.uuid!, c.id]),
      );
      const activity = await this.readActivity(client, log, uuidMap);

      if (pacer.pausedByActivity(activity)) {
        log(
          `fetched ${channels.length} channels; skipped the stream catalogue` +
            (activity.probeFailed ? ' (activity unknown)' : ' (viewers active)'),
        );
        return pause(
          activity.probeFailed
            ? 'paused: cannot reach Dispatcharr to check who is watching; assuming busy'
            : 'someone is watching; no spare provider capacity',
        );
      }

      const activityKey = JSON.stringify([
        [...activity.channelIds].sort((a, b) => a - b),
        [...activity.viewersByProfile].sort(([a], [b]) => a - b),
        activity.unplacedSessions,
      ]);
      const currentRules = this.deps.rules.get();
      const catalogueKey = () =>
        JSON.stringify([
          config,
          channels,
          providers,
          activityKey,
          store.refreshMarksVersion(),
          store.soakQueueVersion(),
        ]);
      const contextKey = catalogueKey();
      const previous = this.lastRun;
      const context = this.catalogueContext;
      const now = Date.now();
      // A changed viewer/profile map can make deferred work runnable, but it
      // does not change Dispatcharr's stream listing. Keep a recent stream
      // catalogue for that re-plan instead of downloading every stream page
      // again. Provider viewer counts are dynamic too, so leave them out of
      // this key; account and profile configuration still invalidate it.
      const streamCatalogueKey = JSON.stringify([
        config,
        channels,
        providers.map((provider) => [
          provider.id,
          provider.name,
          provider.maxStreams,
          provider.accountType,
          provider.serverGroupId,
          provider.profiles.map((profile) => [
            profile.id,
            profile.name,
            profile.isDefault,
            profile.isActive,
            profile.maxStreams,
            profile.searchPattern,
            profile.replacePattern,
          ]),
        ]),
        store.refreshMarksVersion(),
        store.soakQueueVersion(),
      ]);
      const maxCatalogueAge = Math.max(config.PODIUM_IDLE_MAX_MS, config.PODIUM_TICK_MS);
      const cachedStreams = this.streamCatalogue;
      if (
        cachedStreams &&
        (cachedStreams.key !== streamCatalogueKey ||
          now < cachedStreams.fetchedAt ||
          now - cachedStreams.fetchedAt >= maxCatalogueAge)
      ) {
        this.streamCatalogue = null;
      }
      // An unchanged pass may skip planning without invalidating the listing.
      const reusedCatalogue =
        previous !== null &&
        previous.deferred > 0 &&
        previous.runnableBacklog === 0 &&
        context !== null &&
        context.activityKey !== activityKey &&
        (previous.nextDueAt === null || previous.nextDueAt > now) &&
        (previous.nextEligibleAt === null || previous.nextEligibleAt > now)
          ? this.streamCatalogue
          : null;
      // The recent context is the catalogue freshness guard. Probing alone
      // does not make its stream list stale; remaining deferred work can wait
      // on the capacity already described by that unchanged context.
      const catalogueUnchanged =
        !activity.probeFailed &&
        previous !== null &&
        context !== null &&
        previous.runnableBacklog === 0 &&
        previous.reordered === 0 &&
        previous.assigned === 0 &&
        previous.removed === 0 &&
        previous.soakBacklog === 0 &&
        store.pendingSoakCount().total === 0 &&
        context.key === contextKey &&
        context.rules === currentRules &&
        now >= context.fetchedAt &&
        now - context.fetchedAt < maxCatalogueAge &&
        (previous.nextDueAt === null || previous.nextDueAt > now) &&
        (previous.nextEligibleAt === null || previous.nextEligibleAt > now);

      // Idle belongs in this pause too. When nobody is watching every lane
      // opens at its full cap -- `laneLimits` reserves nothing and subtracts
      // no viewers -- so capacity cannot defer anything, and a deferred-only
      // idle pass means the rate-limit back-off is holding a route until
      // `nextEligibleAt`, which the gate already honours: the pause ends
      // exactly when the recovery probe becomes due. Excluding idle used to
      // send those passes into a full catalogue crawl every tick for the
      // length of the incident -- the same once-a-minute crawl to defer the
      // same streams again that the unrunnable exclusion below exists to
      // prevent -- because the loop counts deferred work as `worked` and
      // never takes the idle sleep either. Nothing waits longer than it
      // would have: a viewer arriving changes activityKey, due and eligible
      // times end the pause by clock, and the freshness bound above caps it.
      if (catalogueUnchanged && previous.deferred > 0) {
        // The pause copies the previous summary, wake times included. A pass
        // that spent its recovery slot learned nothing about the retry it just
        // scheduled -- the new incident lands in the store after that summary
        // was written -- so its nextEligibleAt can be null while a route is
        // still held. Read the incidents back (one local query, no catalogue
        // fetch) and carry the earliest retry forward, or the episode would
        // keep pausing on a null wake and the recovery probe would never run.
        let wakeAt = previous.nextEligibleAt;
        // A retry the clock already passed is not a wake, it is a probe due
        // now: carrying it into the summary would pause on an eligible time
        // in the past and push the recovery attempt one tick. Planning spends
        // one slot on the route the moment it sees the past retry, so let the
        // pass run instead.
        let recoveryDue = false;
        try {
          for (const incident of providerIncidents(
            store.providerObservations(providerSource, now),
            now,
          )) {
            if (incident.nextProbeAt === null) continue;
            if (incident.nextProbeAt <= now) {
              recoveryDue = true;
            } else if (wakeAt === null || incident.nextProbeAt < wakeAt) {
              wakeAt = incident.nextProbeAt;
            }
          }
        } catch (error) {
          log(`could not read provider incidents: ${errorText(error)}`);
        }
        if (!recoveryDue) {
          this.emit({
            phase: 'paused',
            deferred: previous.deferred,
            backlog: previous.backlog,
            dueAt: previous.nextDueAt,
            message: 'waiting for deferred provider capacity; catalogue unchanged',
          });
          const summary = { ...previous, runId, elapsedMs: Date.now() - started, paused: true };
          if (wakeAt !== null) summary.nextEligibleAt = wakeAt;
          this.lastRun = summary;
          return summary;
        }
      }

      if (catalogueUnchanged && !previous.paused && previous.deferred === 0) {
        this.emit({
          phase: 'done',
          probed: 0,
          dead: previous.dead,
          reordered: 0,
          unchanged: previous.unchanged,
          measured: 0,
          message: 'nothing due; catalogue unchanged',
        });
        const summary = { ...previous, runId, elapsedMs: Date.now() - started, paused: false };
        this.lastRun = summary;
        return summary;
      }

      store.startRun(runId);
      runRecorded = true;
      const catalogueReadStarted = Date.now();
      let completeStreamIds: ReadonlySet<number> | undefined;
      const streamsPromise =
        reusedCatalogue?.streams ??
        client.streams((ids) => {
          completeStreamIds = ids;
        });
      const [streams, epg, groups] = await Promise.all([
        streamsPromise,
        this.epgRows(client, config),
        client.groups(),
      ]);
      if (!reusedCatalogue) {
        this.streamCatalogue = { key: streamCatalogueKey, fetchedAt: Date.now(), streams };
      }
      this.catalogueContext = {
        key: contextKey,
        activityKey,
        rules: currentRules,
        fetchedAt: Date.now(),
      };
      const profileUserAgents =
        config.PODIUM_DIRECT_PROFILE_USER_AGENT && !config.PODIUM_PROBE_VIA_DISPATCHARR
          ? await client.streamProfileUserAgents().catch((error) => {
              log(
                `could not resolve Dispatcharr stream-profile user agents; using Podium user agent: ${errorText(error)}`,
              );
              return new Map<number, string>();
            })
          : new Map<number, string>();
      const epgRows = epg.rows;
      const groupNames = new Map(groups.map((g) => [g.id, g.name]));
      // Built once here -- both the lane snapshot below and the ranking strategy
      // need provider names, and the strategy must be resolved before the
      // cache-only reorders run.
      const providerNames = new Map(providers.map((p) => [p.id, p.name]));
      const strategy = resolveOrdering(
        this.deps.rules.get().ordering,
        providerNames,
        config.PODIUM_MIN_BITRATE_KBPS,
      );
      if (!strategy.primaryRetention?.enabled && !config.PODIUM_DRY_RUN) store.clearPrimaryStates();
      const programmes = currentProgrammes(epgRows as never[]);
      // Derived from the same grid, in the same breath: what is airing decides
      // the verdict, what airs next decides how long the loop may sleep on it.
      const upcoming = nextProgrammeStarts(epgRows as never[]);

      const streamToChannels = new Map<number, number[]>();
      for (const channel of channels) {
        for (const streamId of channel.streams) {
          const list = streamToChannels.get(streamId);
          if (list) list.push(channel.id);
          else streamToChannels.set(streamId, [channel.id]);
        }
      }

      // Per-login lanes. A provider with one active login keeps exactly the
      // lane it always had -- the account cap, shrunk by the viewer count its
      // streams report. A provider with several gets one lane per login, each
      // capped by that login's own max_streams and shrunk by its own viewers:
      // the same pooling Dispatcharr itself does at playback.
      const streamViewers = viewersByProvider(
        streams.map((s) => ({
          providerId: s.providerId,
          // A reused listing predates the activity read. If nobody is watching
          // now, its old viewer counts must not keep provider slots occupied.
          currentViewers: reusedCatalogue && activity.idle ? 0 : s.currentViewers,
          channelIds: streamToChannels.get(s.id),
        })),
        activity,
      );
      const loginsByProvider = new Map(providers.map((p) => [p.id, providerLogins(p)]));
      const serverGroupOf = new Map(
        providers.flatMap((provider) =>
          provider.serverGroupId === undefined ? [] : [[provider.id, provider.serverGroupId]],
        ),
      );
      const {
        base: laneBase,
        viewers: laneViewers,
        attributed: laneAttributed,
        provider: laneProvider,
      } = laneBudgets(loginsByProvider, streamViewers, activity.viewersByProfile);
      // A viewer on a profile no login here claims is as unplaceable as one
      // with no profile at all -- a login deactivated in Dispatcharr between
      // the session starting and this read is enough to produce one.
      const knownProfiles = new Set(
        [...loginsByProvider.values()]
          .flat()
          .map((login) => login.dispatcharrProfileId)
          .filter((id): id is number => id !== null),
      );
      const yielding = {
        providerOf: laneProvider,
        attributedByLane: laneAttributed,
        serverGroupOf,
        serverGroupTurn: this.serverGroupTurn++,
        allSessionsPlaced:
          activity.unplacedSessions === 0 &&
          [...activity.viewersByProfile.keys()].every((id) => knownProfiles.has(id)),
      };
      const limits = pacer.laneLimits(laneBase, activity, laneViewers, yielding);

      // Every stream's probe target for the pass: exactly one, drawn from the
      // logins that reach a distinct URL and weighted by the free connections
      // each of them has left after the pacer took the viewers out. Two logins
      // at 3 and 2 therefore split the provider's streams 3:2 and get through
      // the catalogue five at a time -- see `drawVariant`.
      //
      // The counter is per provider and advances per stream, so the split is
      // exact rather than statistical. Which login draws a given stream is not
      // stable between passes and does not need to be: the verdict is cached
      // against the stream, not the login that fetched it.
      //
      // Where a login yields no target of its own the reason is folded by
      // profile and logged once below, rather than per stream. A pattern that
      // cannot be compiled or does not match is the failure mode where this
      // whole feature quietly does nothing, so it is worth a line each pass.
      const variantsByStream = new Map<number, StreamVariant[]>();
      const variantIssues = new Map<
        string,
        { providerId: number; name: string; issue: VariantIssue; count: number }
      >();
      const drawSeq = new Map<number, number>();
      for (const stream of streams) {
        const logins = loginsByProvider.get(stream.providerId);
        const menu = logins
          ? buildVariants(stream.url, logins, (login, issue) => {
              const key = `${stream.providerId}:${login.id}:${issue}`;
              const seen = variantIssues.get(key);
              if (seen) seen.count += 1;
              else
                variantIssues.set(key, {
                  providerId: stream.providerId,
                  name: login.name,
                  issue,
                  count: 1,
                });
            })
          : [{ variantId: POOLED_VARIANT, profileId: 0, url: stream.url }];
        const seq = drawSeq.get(stream.providerId) ?? 0;
        drawSeq.set(stream.providerId, seq + 1);
        variantsByStream.set(stream.id, [drawVariant(menu, stream.providerId, limits, seq)]);
      }
      for (const { providerId, name, issue, count } of variantIssues.values()) {
        const why =
          issue === 'unusable-pattern'
            ? 'its search/replace pattern is empty or not a regex Podium can compile'
            : 'its rewrite lands on a URL another login already probes ' +
              '(the pattern matched nothing, or two logins share an address)';
        log(
          `login "${name}" on provider ${providerId} contributed no probe target ` +
            `for ${count} stream(s): ${why}`,
        );
      }

      // Named, not just counted. "(viewers active)" next to an empty lane map
      // is the same line whether Podium stepped off one provider or gave up on
      // all of them, and telling those apart from the log was the whole
      // difficulty the first time this shipped.
      const yielded = pacer.yieldedProviders(activity, yielding);
      // Which of the watched accounts `probeWatchedProvider` kept open, read
      // back off the lanes rather than recomputed: the pacer's arithmetic
      // decides whether an account had anything to spare, and a second opinion
      // here is a second thing to keep in step with it.
      const shared =
        yielded === 'all' || yielded === 'none'
          ? new Set<number>()
          : new Set(
              [...limits.keys()]
                .map((lane) => laneProvider.get(lane))
                .filter((id): id is number => id !== undefined && yielded.has(id)),
            );
      const named = (ids: Iterable<number>) =>
        [...ids].map((id) => providerNames.get(id) ?? `provider ${id}`).join(', ');
      const yieldNote =
        yielded === 'all'
          ? ' (viewers active, provider unknown -- yielding everything)'
          : yielded === 'none'
            ? activity.probeFailed
              ? ' (activity unknown)'
              : activity.idle
                ? ''
                : ' (viewers active)'
            : ` (viewers on ${named(yielded)} -- ${[
                shared.size > 0 ? `sharing spare capacity on ${named(shared)}` : '',
                [...yielded].some((id) => !shared.has(id))
                  ? `yielded ${named([...yielded].filter((id) => !shared.has(id)))}`
                  : '',
              ]
                .filter(Boolean)
                .join(', ')}, others probing)`;

      const listingNote = reusedCatalogue
        ? `reused ${streams.length} streams from the catalogue fetched ${Math.round((now - reusedCatalogue.fetchedAt) / 1000)}s ago`
        : `fetched ${streams.length} streams`;
      log(
        `fetched ${channels.length} channels; ${listingNote}; ` +
          `lanes ${JSON.stringify(Object.fromEntries(limits))}${yieldNote}`,
      );

      if (limits.size === 0) {
        // Three ways to land here, and they send an operator to different
        // places. Idle-but-saturated is the old one. An activity probe that
        // failed reaches it whenever the plain pause is off, and deserves to be
        // named rather than blamed on capacity. And with `probeIdleProviders`
        // on a non-idle read gets this far by design -- the pacer failing
        // closed because no viewer could be charged to a provider, which reads
        // as "no spare capacity" while the real answer is that Podium could not
        // tell who was on what.
        return pause(
          activity.probeFailed
            ? 'paused: cannot reach Dispatcharr to check who is watching; assuming busy'
            : yielded === 'all'
              ? 'someone is watching, but Dispatcharr did not say which provider; pausing the pass'
              : 'paused: no spare provider capacity',
        );
      }

      const streamById = new Map(streams.map((s) => [s.id, s]));
      let cachedIndex: ReturnType<Matcher['buildIndex']> | null = null;
      let cachedMatcher: Matcher | null = null;
      const getIndex = () => {
        const currentMatcher = this.deps.rules.get().matcher;
        if (!cachedIndex || cachedMatcher !== currentMatcher) {
          cachedMatcher = currentMatcher;
          cachedIndex = currentMatcher.buildIndex(streams, groupNames);
        }
        return cachedIndex;
      };

      this.emit({ phase: 'planning', message: 'matching channels and checking the cache' });
      const {
        jobs,
        ages,
        nextDueAt,
        nextEligibleAt,
        oldestProbedAt,
        keepStreamIds,
        planned,
        outstandingMarks,
        managedChannels,
      } = this.plan(
        channels,
        streams,
        programmes,
        eligibility,
        counters,
        heldBack,
        groupNames,
        upcoming,
        epg.expiresAt,
        getIndex(),
        streamById,
        variantsByStream,
        profileUserAgents,
      );
      // Every later step reads this rather than matching the channel again.
      const plannedById = new Map(planned.map((entry) => [entry.channel.id, entry]));
      const queueInventory = soakInventory(
        streamById,
        loginsByProvider,
        new Set(managedChannels.flatMap((channel) => channel.streams)),
        completeStreamIds,
        reusedCatalogue ? undefined : catalogueReadStarted,
      );
      const obsolete = store
        .pendingSoaks(SOAK_QUEUE_SCAN)
        .filter((row) => queueInventory(row)?.obsolete);
      const retiredSoaks = store.retireObsoleteSoaks(obsolete);
      if (retiredSoaks > 0) log(`retired ${retiredSoaks} obsolete soak requests`);
      try {
        store.pruneProviderObservations(now);
      } catch (error) {
        log(`could not prune provider observations: ${errorText(error)}`);
      }
      // Read once for the pass rather than per channel: it is one grouped
      // query over a fortnight of legs, and the ranking wants the same view of
      // it for every channel it writes. A store that cannot answer leaves the
      // map empty, which scores every stream full marks on the term -- the
      // ledger being unreadable must not reorder anything.
      const stability = this.stabilityRecords();
      const eligibleChannels = new Set(jobs.map((j) => j.channelId)).size;
      // Counted per stream, which is also one per job under pooling. Kept as a
      // set rather than a length so a planner that ever queues a stream twice
      // cannot inflate the backlog a person reads.
      const backlogStreams = new Set(jobs.map((j) => j.streamId)).size;
      counters.backlog = backlogStreams;
      counters.nextDueAt = nextDueAt;
      counters.nextEligibleAt = nextEligibleAt;
      if (config.PODIUM_SOAK_EVENT_CHECKS) {
        const followUpEvents: Array<{
          streams: number[];
          event: ReturnType<typeof eventSoakWindow>;
          content: string;
        }> = [];
        for (const channel of managedChannels) {
          const groupName = channel.groupId === null ? undefined : groupNames.get(channel.groupId);
          const policy = eligibility.policyFor(channel.groupId, groupName);
          if (channelIsAudioOnly(policy, channel)) continue;
          const grace = (policy.mode === AFTER_EPG_START ? policy.graceMinutes : 0) * 60_000;
          const live = programmes.get(channel.tvgId);
          const nextLive = upcoming.nextLive.get(channel.tvgId);
          const event = live?.isLive ? eventSoakWindow(live, grace / 60_000) : undefined;
          const wake = Math.min(
            nextLive === undefined ? Infinity : nextLive + grace,
            event && now < event.screeningEnd
              ? Math.max(event.start, Math.min(event.screeningEnd, now + SOAK_CONTENT_RETRY_MS))
              : Infinity,
          );
          if (live && event && now >= event.screeningEnd && now < event.end) {
            followUpEvents.push({
              streams: channel.streams.slice(0, 2),
              event,
              content: eventContentContext(live),
            });
          }
          if (Number.isFinite(wake)) {
            counters.nextEligibleAt = Math.min(counters.nextEligibleAt ?? Infinity, wake);
          }
        }
        if (followUpEvents.length > 0) {
          try {
            const ids = [...new Set(followUpEvents.flatMap(({ streams }) => streams))];
            const soaks = store.soakResults(ids, streamById);
            for (const { streams, event, content } of followUpEvents) {
              for (const id of streams) {
                const last = soaks.get(id);
                if (!last) continue;
                const savedContext = last.diagnostics?.contentContext;
                if (savedContext !== undefined && savedContext !== content) continue;
                const holding = holdingScreenFollowUp(last, event.start);
                const findings = contentFollowUps(last, now, event.start);
                for (const finding of holding ? [...findings, holding] : findings) {
                  const wake = Math.max(
                    now,
                    finding.retryAt,
                    last.completedAt + SOAK_CONTENT_RETRY_MS,
                  );
                  if (
                    wake + TARGETED_SOAK_SECONDS * 1_000 <=
                    Math.min(event.end, finding.expiresAt)
                  ) {
                    counters.nextEligibleAt = Math.min(counters.nextEligibleAt ?? Infinity, wake);
                  }
                }
              }
            }
          } catch (error) {
            log(`content-health follow-up wakes could not plan: ${errorText(error)}`);
          }
        }
      }
      counters.oldestProbedAt = oldestProbedAt;
      // Here rather than at the end of the pass because satisfaction cannot
      // un-do itself mid-run: probes only ever stamp later verdicts, and a
      // viewer abort must not strand a request that had already finished.
      const retired = this.retireSatisfiedMarks(outstandingMarks);

      // Persist the managed catalogue as fetched, before any probing or
      // reordering changes it: this is the join the probe cache cannot express
      // (stream -> provider -> channel slot), and the reorder paths patch it
      // per channel as their writes land. Rows resolve here rather than inside
      // plan() because providerNames is this scope's, not plan()'s.
      store.replaceCatalogue(
        managedChannels.flatMap((channel) =>
          catalogueRows(channel, channel.streams, streamById, providerNames),
        ),
        runId,
      );

      // Verdicts for streams the worker no longer manages -- excluded, unmatched,
      // or pulled from every lineup -- would otherwise age here forever, dragging
      // the freshness numbers past the target for work the pacer never does.
      const pruned = store.pruneOutside(keepStreamIds, undefined, log);
      if (pruned > 0) log(`pruned ${pruned} orphan cache rows`);

      // The same sweep along the other axis: rows for a login that has been
      // deleted or deactivated in Dispatcharr. `variantsByStream` is the live
      // set by construction -- every login the catalogue can still be probed
      // through -- so anything outside it is a verdict nothing will refresh,
      // and the per-stream readers would go on folding it in as though it
      // were current.
      //
      // Guarded on the provider list, not just the stream list: a catalogue
      // that came back with no accounts at all leaves every stream falling
      // back to the stored URL, and sweeping on that reading would delete
      // every second login's history over one bad fetch.
      if (providers.length > 0 && streams.length > 0) {
        const liveVariants = new Set<number>();
        for (const variants of variantsByStream.values()) {
          for (const variant of variants) liveVariants.add(variant.variantId);
        }
        const staleLogins = store.pruneVariants(liveVariants);
        if (staleLogins > 0)
          log(`pruned ${staleLogins} cache rows for logins that no longer exist`);
      }

      // Read once for the pass rather than per channel: `deadStreams` scans the
      // cache, and the provider-outage judgement has to be the same for every
      // channel a provider's streams appear on or removal would be arbitrary.
      const removal =
        config.PODIUM_REMOVE_DEAD_AFTER_CHECKS > 0
          ? deadRemovalPlan(
              config.PODIUM_REMOVE_DEAD_AFTER_CHECKS,
              store.deadStreams(),
              streamById,
              store.probedStreamIds(),
            )
          : undefined;
      if (removal && removal.outages.size > 0) {
        log(
          `not removing dead streams on provider(s) ${[...removal.outages].join(', ')}: ` +
            'most of their catalogue is dead, which is what an outage looks like',
        );
      }

      // Cache-only channels never enter the scheduler, so they are reordered
      // here or they would be skipped entirely.
      await this.reorderCachedOnly(
        client,
        planned,
        counters,
        strategy,
        stability,
        streamById,
        providerNames,
        removal,
        groupNames,
      );

      // A lane the pacer left out has no spare capacity this pass. Its jobs
      // must be dropped, not merely unbounded -- the scheduler falls back to
      // DEFAULT_LANE_LIMIT for an unknown lane, so leaving them in would
      // quietly probe a saturated login at 1 concurrent instead of skipping
      // it. They stay in the backlog and are picked up on a later tick.
      //
      // A provider that is not in the catalogue at all is a different case and
      // must not be counted as deferred. Dispatcharr's inactive accounts are
      // filtered out of `providers()`, but their streams are still in the
      // catalogue and still match rules, so they generate jobs no pass can ever
      // run. Counting those as deferred makes every pass look like it did work,
      // which stops the loop ever taking its idle sleep -- a permanent
      // once-a-minute full crawl of Dispatcharr to defer the same streams again.
      //
      // All three counts are per stream. The draw already steers streams to
      // the logins with room, so what reaches here deferred is a provider with
      // no open lane at all -- see `drawVariant`, which hands back an
      // unrunnable target precisely so the stream is counted here.
      const knownProviders = new Set(providers.map((p) => p.id));
      const open: ProbeJob[] = [];
      const openAges: number[] = [];
      const openStreams = new Set<number>();
      const deferredStreams = new Set<number>();
      const unrunnableStreams = new Set<number>();
      const noCapacity = new Set<number>();
      const unknownProviders = new Set<number>();
      const incidentRetries = new Map<string, number>();
      try {
        const plannedAt = Date.now();
        for (const incident of providerIncidents(
          store.providerObservations(providerSource, plannedAt),
          plannedAt,
        )) {
          if (incident.nextProbeAt !== null) {
            incidentRetries.set(providerRouteKey(incident), incident.nextProbeAt);
          }
        }
      } catch (error) {
        log(`could not read provider incidents: ${errorText(error)}`);
      }
      const probeRoute = (job: ProbeJob) =>
        providerProbeRoute(
          job.providerId,
          job.profileId,
          Boolean(providerProbeProxy && streamById.get(job.streamId)?.streamHash?.trim()),
        );
      const incidentDeferred = new Set<number>();
      const recoverySlots = new Set<string>();
      const selectionAt = Date.now();
      for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        const age = ages[i];
        // `ages` is built in lockstep with `jobs`, so a defined job means a
        // defined age; guard both to satisfy the index-access check together.
        if (job === undefined || age === undefined) continue;
        if (limits.has(laneKey(job.providerId, job.profileId))) {
          if (incidentRetries.size > 0) {
            const route = providerRouteKey(probeRoute(job));
            const retryAt = incidentRetries.get(route);
            if (retryAt !== undefined) {
              if (retryAt > selectionAt || recoverySlots.has(route)) {
                incidentDeferred.add(job.streamId);
                if (retryAt > selectionAt) {
                  counters.nextEligibleAt = Math.min(counters.nextEligibleAt ?? Infinity, retryAt);
                }
                continue;
              }
              // Spend at most one normal job across all lanes on this route.
              // The next pass reads the persisted result before opening another.
              recoverySlots.add(route);
            }
          }
          open.push(job);
          openAges.push(age);
          openStreams.add(job.streamId);
        } else if (knownProviders.has(job.providerId)) {
          noCapacity.add(job.providerId);
          deferredStreams.add(job.streamId);
        } else {
          unrunnableStreams.add(job.streamId);
          unknownProviders.add(job.providerId);
        }
      }
      for (const streamId of openStreams) deferredStreams.delete(streamId);
      counters.deferred = deferredStreams.size;
      // Coarse for now, refined once the probes settle. Every opened stream
      // is work this install could do right now, and a pass that dies
      // mid-probing must still report how much of it stood open.
      counters.runnableBacklog = openStreams.size;
      if (counters.deferred > 0) {
        // Sorted so the same provider set always produces the same key: the
        // episode is "which providers are at capacity", not what order a Set
        // happened to iterate them in.
        const line = this.deferredLog.note(
          [...noCapacity].sort((a, b) => a - b).join(', '),
          counters.deferred,
          Date.now(),
        );
        if (line) log(line);
      } else {
        const line = this.deferredLog.cleared(Date.now());
        if (line) log(line);
      }
      for (const streamId of incidentDeferred) {
        if (!openStreams.has(streamId)) deferredStreams.add(streamId);
      }
      counters.deferred = deferredStreams.size;
      if (unrunnableStreams.size > 0) {
        log(
          `ignoring ${unrunnableStreams.size} streams on inactive or unknown provider(s) ` +
            `${[...unknownProviders].join(', ')}: no lane exists for them`,
        );
      }

      // Size the slice off the real oldest age of what is open this pass: a
      // never-probed stream (MAX) or anything past the target means "now", and
      // anything with time to spare is paced across the remaining window.
      // Passing a constant here used to disable that pacing and fire the ceiling
      // every tick, so the pacer's "grow the slice as the deadline nears" shape
      // was dead code.
      const oldestOpenAge = openAges.length
        ? openAges.reduce((max, age) => Math.max(max, age), 0)
        : 0;
      // Paced against the freshness target, deliberately *not* against the TTL
      // that made an item due. Those are different questions: a dead verdict
      // expires at its own backed-off TTL so it gets *reconsidered* on that
      // cadence, but the deadline it must not breach is still PODIUM_MAX_AGE_MS.
      //
      // Passing the dead TTL here collapses the whole thing: a job only reaches
      // `open` once its verdict already expired, so its age is always at least
      // the dead TTL, `remaining` is never positive, and every pass fires the
      // ceiling -- which is not pacing, it is the batch behaviour the pacer
      // exists to replace, and it makes PODIUM_MAX_AGE_MS decorative.
      //
      // The dead-TTL problem this replaced was real, but it was the *floor*:
      // `Math.max(1, ...)` meant a small backlog trickled one stream per tick,
      // each tick paying a full catalogue fetch. Pacer.sliceSize now floors at
      // a batch instead, which fixes that without discarding the shape.
      const slice = pacer.sliceSize(open.length, oldestOpenAge);
      const openItems = open.map((job, i) => ({ job, age: openAges[i] ?? 0 }));
      const selectedItems = selectLaneSlice(openItems, Math.max(slice, 0), limits);
      const selected = selectedItems.map((item) => item.job);
      const selectedStreams = new Set(selected.map((job) => job.streamId)).size;
      log(
        `${backlogStreams} streams need probing (${jobs.length} probe targets), ` +
          `taking ${selected.length} this pass (${counters.cached} served from cache)`,
      );

      const queued = new Map<string, number>();
      for (const job of selected) {
        const key = laneKey(job.providerId, job.profileId);
        queued.set(key, (queued.get(key) ?? 0) + 1);
      }
      // Tracked here rather than read from RunStats: the scheduler only hands
      // those back once the whole run is over, and the lane bars are the part
      // of the progress view worth watching *during* a run.
      const laneDone = new Map<string, number>();
      // `done` counts every probe that returned a verdict -- alive or dead -- so
      // it reads as progress. `dead` is the subset that came back dead, surfaced
      // on its own because a dead stream is information, not a failure. `failed`
      // is the probe itself blowing up, which is the only thing worth calling one.
      const laneDead = new Map<string, number>();
      const laneFailed = new Map<string, number>();
      // In-flight channel names per lane. A lane at limit=5 can have five at
      // once, and seeing them side by side is the clearest evidence that the
      // providers really are running independently. Keyed per lane, because
      // two logins of one provider can probe the same stream at once.
      const laneCurrent = new Map<string, Map<number, string>>();
      const channelNames = new Map(channels.map((c) => [c.id, c.name]));
      // Aggregated per provider, not per login: the bars were per provider
      // before profiles split the lanes, and one login is not a row anyone
      // asked for. The limit shown is the provider's capacity across its
      // logins -- several lanes' worth.
      const laneSnapshot = () => {
        const rows = new Map<
          number,
          {
            id: number;
            name: string;
            limit: number;
            done: number;
            dead: number;
            failed: number;
            queued: number;
            current: string[];
          }
        >();
        for (const key of queued.keys()) {
          const pid = laneProvider.get(key);
          if (pid === undefined) continue;
          let row = rows.get(pid);
          if (!row) {
            row = {
              id: pid,
              name: providerNames.get(pid) ?? String(pid),
              limit: 0,
              done: 0,
              dead: 0,
              failed: 0,
              queued: 0,
              current: [],
            };
            rows.set(pid, row);
          }
          row.limit += limits.get(key) ?? 0;
          row.queued += queued.get(key) ?? 0;
          row.done += laneDone.get(key) ?? 0;
          row.dead += laneDead.get(key) ?? 0;
          row.failed += laneFailed.get(key) ?? 0;
          for (const name of laneCurrent.get(key)?.values() ?? []) {
            if (!row.current.includes(name)) row.current.push(name);
          }
        }
        return [...rows.values()];
      };
      // The pass's own side of the same snapshot: streams held open per lane,
      // keyed `provider:profile`. The manual check reads this from the progress
      // row and charges it before offering slots, so a lane this pass is
      // working is not offered to the check at its paper cap. Zero-width holds
      // are kept out rather than written as zeros, so "absent" always means
      // "not held" and an idle pass publishes nothing here.
      const laneHoldsSnapshot = (): Record<string, number> => {
        const holds: Record<string, number> = {};
        for (const [key, inflight] of laneCurrent) {
          if (inflight.size > 0) holds[key] = inflight.size;
        }
        return holds;
      };
      this.emit({
        phase: 'probing',
        total: selectedStreams,
        cached: counters.cached,
        unchanged: counters.unchanged,
        deferred: counters.deferred,
        backlog: backlogStreams,
        // Deliberately not reset by the fetching/planning emits: those run
        // before the new count is known, and the banner reading zero for the
        // length of a fetch is the exact lie this field exists to retire.
        retired,
        dueAt: nextDueAt,
        oldestManagedProbedAt: oldestProbedAt,
        heldBack,
        message: `probing ${selectedStreams} streams`,
        lanes: laneSnapshot(),
        laneHolds: laneHoldsSnapshot(),
      });

      // The pass's per-stream verdicts: counters and the stats published to
      // Dispatcharr speak per stream, so they wait for the stream's last
      // queued variant to land rather than firing per probe. For a stream
      // with one login -- most of them -- that is the moment the probe returns.
      // Which channel each probe was run *for*, and under which policy. A
      // stream claimed by several channels queues once -- see `seenVariants` --
      // so this is the channel that put it in the queue, which is the one whose
      // ranking the verdict is about to feed. Built from the jobs rather than
      // from `streamToChannel`, because that map is last-write-wins over the
      // whole catalogue and would attribute a probe to a channel this pass
      // never considered.
      const jobChannel = new Map<number, number>();
      for (const job of selected) {
        if (!jobChannel.has(job.streamId)) jobChannel.set(job.streamId, job.channelId);
      }
      // Streams that settled with a verdict this pass. The settler fires once
      // per stream, when its last queued probe lands -- a stream whose every
      // probe failed or was skipped settles with no verdict and stays out of
      // this set. The runnable backlog is refined against this once the lanes
      // drain: a stream with a verdict was served, not left runnable.
      const verdictStreams = new Set<number>();
      const channelById = new Map(channels.map((c) => [c.id, c]));
      const settler = makeStreamSettler(selected, {
        weights: strategy.weights,
        onSettled: (streamId, best, audioOnly) => {
          if (!best) return;
          verdictStreams.add(streamId);
          counters.probed += 1;
          if (!best.alive) counters.dead += 1;
          // Tag the verdict with the provenance that will outlive its stream,
          // before anything gets the chance to sweep it. Unconditional on
          // dry-run and on WRITE_STATS: neither of those is about Podium's own
          // records, and an install left in dry-run for a month is exactly the
          // one whose history is worth having when it comes out.
          const source = streamById.get(streamId);
          if (source) {
            try {
              // The channel's group and its policy, resolved the same way
              // `plan` resolved it to admit this probe in the first place. It
              // is what says whether the sample describes a fixture or a film
              // library, which is the difference between a prior Teamarr can
              // use and one measured on a population its rules never meet.
              const channel = channelById.get(jobChannel.get(streamId) ?? -1);
              const channelGroupId = channel?.groupId ?? null;
              const channelGroupName =
                channelGroupId === null ? '' : (groupNames.get(channelGroupId) ?? '');
              store.recordQuality({
                providerId: source.providerId,
                providerName: providerNames.get(source.providerId) ?? String(source.providerId),
                tier: tierOf(source.name),
                streamName: source.name,
                groupId: source.groupId,
                groupName: source.groupId === null ? '' : (groupNames.get(source.groupId) ?? ''),
                channelGroupId,
                channelGroupName,
                policyMode: channel
                  ? eligibility.policyFor(channelGroupId, channelGroupName || undefined).mode
                  : '',
                audioOnly,
                alive: best.alive,
                black: Boolean(best.black),
                bitrateKbps: best.bitrateKbps,
                measured: Boolean(best.bitrateMeasured),
                height: best.height,
                // The rate the ranking used, so a sample cannot disagree with
                // the score computed from the same verdict. Rows written before
                // interlacing was detected hold the raw reading, which for a
                // field-coded feed is double -- they age out with the cache.
                fps: frameRate(best),
                // The measured codec, not the claimed one. Bitrate only
                // compares within a codec, so this is what lets a later fit
                // hold it constant instead of charging HEVC's efficiency to
                // whichever name token happened to travel with it.
                videoCodec: best.videoCodec ?? '',
              });
            } catch (err) {
              log(`quality sample failed for stream ${streamId}: ${String(err)}`);
            }
          }
          if (config.PODIUM_WRITE_STATS && !config.PODIUM_DRY_RUN) {
            // Best-effort: publishing stats must never fail a probe. The same
            // ledger view the ranking below scores against, so the published
            // score and the order it explains cannot disagree.
            const write = publishProbeStats(
              client,
              store,
              config.DISPATCHARR_URL,
              streamId,
              source?.streamHash,
              statsPayload(best, strategy.weights, stability.get(streamId)),
            )
              .catch((err) => {
                log(`stats publish failed for stream ${streamId}: ${String(err)}`);
              })
              .finally(() => statsWrites.delete(write));
            statsWrites.add(write);
          }
        },
      });

      const abort = new AbortFlag();
      this.activeAbort = abort;
      // While yielding per provider, only a viewer arriving on a provider this
      // pass is actually using has to stop it -- the whole point of the mode is
      // that someone watching provider B does not interrupt work on A and C.
      // With `probeWatchedProvider` an open provider may be one somebody is
      // already on, so "arriving" has to be counted rather than spotted; the
      // baseline below is what makes that difference.
      const providerOfProfile = new Map(
        [...loginsByProvider].flatMap(([providerId, logins]) =>
          logins
            .filter((login) => login.dispatcharrProfileId !== null)
            .map((login) => [login.dispatcharrProfileId as number, providerId] as const),
        ),
      );
      // Sessions already running when the pass started, per provider. Only
      // `probeWatchedProvider` makes this anything but zeroes -- every other
      // mode yields an account the moment it carries a viewer, so no provider
      // with a session on it is ever open -- and for that mode it is the whole
      // difference between working and not: the viewer this pass deliberately
      // decided to share a provider with is on that provider for as long as
      // the game lasts, and a watcher that cannot tell them from an arrival
      // aborts every pass on its first poll.
      const sessionBaseline = new Map<number, number>();
      for (const [profileId, viewers] of activity.viewersByProfile) {
        const provider = providerOfProfile.get(profileId);
        if (provider === undefined) continue;
        sessionBaseline.set(provider, (sessionBaseline.get(provider) ?? 0) + viewers);
      }
      const guard =
        config.PODIUM_PAUSE_WHEN_WATCHING && config.PODIUM_PROBE_IDLE_PROVIDERS
          ? {
              providerOfProfile,
              baseline: sessionBaseline,
              open: expandServerGroups(
                new Set(
                  [...limits.keys()]
                    .map((lane) => laneProvider.get(lane))
                    .filter((id): id is number => id !== undefined),
                ),
                serverGroupOf,
              ),
            }
          : undefined;
      const watcher = this.watchForViewers(client, abort, log, uuidMap, guard);
      const freshMeasurements = new WeakMap<ProbeResult, number>();
      let claimants: Map<number, number[]> | undefined;
      const landed = new Map<number, Array<[ProbeJob, ProbeResult]>>();
      const recheck = new Set<number>();
      const completed = new Set<number>();
      const reassigned = new Set<ProbeJob>();
      let stats: Awaited<ReturnType<typeof runLanes<ProbeResult>>>;
      try {
        const options: Parameters<typeof runLanes<ProbeResult>>[1] = {
          limits,
          abort,
          maxConcurrent: config.PODIUM_MAX_CONCURRENT_PROBES,
          staggerMs: config.PODIUM_LANE_STAGGER_MS,
          log,
          probe: async (queued) => {
            let job = queued;
            if (store.isChannelPaused(queued.channelId)) {
              if (!claimants) {
                claimants = new Map();
                for (const entry of planned) {
                  for (const [id] of entry.hits) {
                    if (entry.settled.has(id)) continue;
                    const owners = claimants.get(id);
                    if (owners) owners.push(entry.channel.id);
                    else claimants.set(id, [entry.channel.id]);
                  }
                }
              }
              const paused = store.channelPauses();
              const owners = claimants.get(job.streamId)?.filter((id) => !paused.has(id));
              const owner = owners?.[0];
              if (owner === undefined) {
                settler.landed(job, null);
                return null;
              }
              // The scheduler counts the original jobs before any probe starts.
              // Keep that job intact and rank the active claimants after the lanes drain.
              job = { ...queued, channelId: owner, audioOnly: plannedById.get(owner)?.audioOnly };
              reassigned.add(queued);
              jobChannel.set(job.streamId, owner);
              for (const id of owners ?? []) recheck.add(id);
            }
            const key = laneKey(job.providerId, job.profileId);
            let inflight = laneCurrent.get(key);
            if (!inflight) {
              inflight = new Map();
              laneCurrent.set(key, inflight);
            }
            inflight.set(job.streamId, channelNames.get(job.channelId) ?? `#${job.channelId}`);
            this.emit({ lanes: laneSnapshot(), laneHolds: laneHoldsSnapshot() });

            const stream = streamById.get(job.streamId);
            let result: ProbeResult;
            try {
              result = await probe(job.url, {
                timeoutMs: config.PODIUM_PROBE_TIMEOUT_MS,
                analyzeSeconds: config.PODIUM_ANALYZE_SECONDS,
                userAgent: probeUserAgent(config, job.userAgent),
                measureBitrate: config.PODIUM_MEASURE_BITRATE,
                measureSeconds: config.PODIUM_MEASURE_SECONDS,
                detectBlack: config.PODIUM_DETECT_BLACK,
                blackRatio: config.PODIUM_BLACK_RATIO,
                audioOnly: job.audioOnly,
                // Debug context for the "probe failed" line below: the last
                // few stderr lines, already redacted by probe. The stored
                // verdict keeps the last line alone, so `deadReason`
                // classification never varies with the debug flag.
                onStderrTail: config.PODIUM_DEBUG
                  ? (tail) =>
                      log(
                        `probe stderr: ${stream?.name ?? `stream ${job.streamId}`} (${providerNames.get(job.providerId) ?? `provider ${job.providerId}`}): ${tail}`,
                      )
                  : undefined,
              });
            } catch (error) {
              // probe() returns DEAD rather than throwing, so this is defensive
              // -- but if it ever does, count it as a failure (a dead stream is
              // not one) and let the scheduler settle the channel without it.
              // The stream settles without this variant too, or its verdict
              // would wait on a probe that already gave up.
              laneFailed.set(key, (laneFailed.get(key) ?? 0) + 1);
              this.emit({ lanes: laneSnapshot(), laneHolds: laneHoldsSnapshot() });
              settler.landed(job, null);
              const prov = providerNames.get(job.providerId) ?? `provider ${job.providerId}`;
              const name = stream?.name ?? `stream ${job.streamId}`;
              log(`probe error: ${name} (${prov}): ${errorText(error)}`);
              throw error;
            } finally {
              inflight.delete(job.streamId);
            }
            this.noteProviderObservation(
              providerSource,
              {
                ...probeRoute(job),
                streamId: job.streamId,
                channelId: job.channelId,
                at: Date.now(),
                outcome: result.alive ? 'playable' : providerFailure(result.error),
              },
              log,
            );
            if (stream?.streamHash) {
              // Keyed on the stream, not on `job.profileId`: the login that
              // drew this stream is a scheduling detail, and keying on it would
              // split one stream's freshness across as many rows as the account
              // has logins -- each expiring on its own clock and each costing a
              // probe to refresh. See `StreamVariant`.
              const at = store.put(
                job.streamId,
                stream.streamHash,
                result,
                POOLED_VARIANT,
                job.audioOnly === true,
              );
              if (strategy.primaryRetention?.enabled) {
                freshMeasurements.set(result, at);
              }
            }
            // `done` advances for every verdict (alive or dead); `dead` is the
            // breakdown of the ones that came back dead.
            laneDone.set(key, (laneDone.get(key) ?? 0) + 1);
            if (!result.alive) {
              laneDead.set(key, (laneDead.get(key) ?? 0) + 1);
              const prov = providerNames.get(job.providerId) ?? `provider ${job.providerId}`;
              const name = stream?.name ?? `stream ${job.streamId}`;
              const reason = deadReason(result.error);
              // Through deadDetail, like the dead list: ffmpeg's stderr often
              // echoes the input URL, and probe URLs carry credentials -- the
              // raw line would put them in the container log.
              const detail = result.error ? `: ${deadDetail(result.error)}` : '';
              log(
                `probe failed: ${name} (${prov}) [${reason}]${detail} (${(result.elapsedMs / 1000).toFixed(1)}s)`,
              );
            } else if (config.PODIUM_DEBUG) {
              const prov = providerNames.get(job.providerId) ?? `provider ${job.providerId}`;
              const name = stream?.name ?? `stream ${job.streamId}`;
              const blackInfo = result.black ? ' [black]' : '';
              log(
                `probe ok: ${name} (${prov}) ${result.width}x${result.height}@${result.fps}fps ${result.bitrateKbps}kbps${blackInfo} (${(result.elapsedMs / 1000).toFixed(1)}s)`,
              );
            }
            const prior = landed.get(job.streamId);
            if (prior) prior.push([job, result]);
            else landed.set(job.streamId, [[job, result]]);
            settler.landed(job, result);
            this.emit({
              probed: counters.probed,
              dead: counters.dead,
              reordered: counters.reordered,
              unchanged: counters.unchanged,
              lanes: laneSnapshot(),
              laneHolds: laneHoldsSnapshot(),
              message: `${providerNames.get(job.providerId) ?? job.providerId}: ${
                stream?.name?.slice(0, 60) ?? job.streamId
              }`,
            });
            return result;
          },
          onChannelComplete: async (channelId, results) => {
            // Everything about which streams this channel ranks on, and what
            // was already known about them, was settled in `plan`. A channel
            // absent from it was never eligible and has nothing to write.
            const entry = plannedById.get(channelId);
            if (!entry || completed.has(channelId) || store.isChannelPaused(channelId)) return;

            // Per stream: the variants this pass just probed, plus those that
            // were fresh when the pass planned and were not re-probed. A
            // stream has a verdict when any of its variants does -- the same
            // single-stream view Dispatcharr holds.
            const probedByStream = new Map<number, VariantVerdict[]>();
            const probedVariants = new Map<number, Set<number>>();
            for (const [job, result] of results) {
              if (result === null || reassigned.has(job)) continue;
              const list = probedByStream.get(job.streamId) ?? [];
              list.push({ variantId: job.profileId, result });
              probedByStream.set(job.streamId, list);
              const variants = probedVariants.get(job.streamId) ?? new Set<number>();
              variants.add(job.profileId);
              probedVariants.set(job.streamId, variants);
            }

            const channelStrategy = withChannelRanking(strategy, entry);
            const entries: RankEntry[] = [];
            let complete = true;
            for (const [streamId, stepOrder] of entry.hits) {
              const verdicts: VariantVerdict[] = [...(probedByStream.get(streamId) ?? [])];
              const seen = probedVariants.get(streamId);
              for (const [variantId, result] of entry.fresh.get(streamId) ?? []) {
                if (!seen?.has(variantId)) verdicts.push({ variantId, result });
              }
              const best = pickBestVariant(verdicts, channelStrategy.weights, entry.audioOnly);
              if (best) {
                const freshAt = freshMeasurements.get(best);
                const at = freshAt ?? entry.measurementTimes?.get(best);
                entries.push({
                  streamId,
                  stepOrder,
                  providerId: streamById.get(streamId)?.providerId ?? 0,
                  result: best,
                  stability: stability.get(streamId),
                  ...(at === undefined
                    ? {}
                    : { measurement: { at, fresh: freshAt !== undefined } }),
                });
                continue;
              }

              // No variant of this stream returned anything, which means its
              // probes were deferred. The channel cannot be ranked until every
              // stream on it has a verdict.
              complete = false;
              break;
            }

            // Measured, ranked, and deliberately not written: the verdicts and
            // the quality sample are already recorded by the time this runs,
            // which is the entire reason the channel was probed.
            if (complete && entry.measureOnly) {
              completed.add(channelId);
              counters.measured += 1;
              log(`${entry.channel.name}: measured, not written (measure-only group)`);
              return;
            }

            if (complete && entries.length > 0) {
              completed.add(channelId);
              await this.reorder(
                client,
                channelId,
                entries,
                counters,
                log,
                entry.channel.streams,
                channelStrategy,
                {
                  channelName: entry.channel.name,
                  byId: streamById,
                  providerNames,
                  audioOnly: entry.audioOnly,
                  retentionRules: entry.retentionRules,
                  removal,
                  channel: entry.channel,
                  groupName: groupNames.get(entry.channel.groupId ?? -1),
                },
              );
            }
          },
        };
        stats = await runLanes<ProbeResult>(selected, options);
        for (const id of recheck) {
          const entry = plannedById.get(id);
          if (entry && !completed.has(id)) {
            const results = entry.hits.flatMap(([streamId]) =>
              (landed.get(streamId) ?? []).filter(
                ([job]) => Boolean(job.audioOnly) === Boolean(entry.audioOnly),
              ),
            );
            try {
              await options.onChannelComplete(id, results);
            } catch (error) {
              log(`channel completion failed: channel=${id}: ${errorText(error)}`);
            }
          }
        }
      } finally {
        clearInterval(watcher);
        // Streams the abort left half-probed settle on what did land, so a
        // verdict already written to the cache is still counted and published.
        settler.drain();
      }
      counters.skipped = stats.skipped;
      // Settled streams earned verdicts and are no longer runnable work.
      // Counting them kept `runnableBacklog` positive after every productive
      // pass, which held both catalogue-reuse gates shut -- they read
      // `previous.runnableBacklog === 0` -- and sent the next pass back to a
      // full catalogue crawl after partial progress. What is left is the
      // slice the pacer held back plus anything skipped or failed: exactly
      // the work the loop must come straight back to.
      counters.runnableBacklog = openStreams.size - verdictStreams.size;

      // After the probing, on whatever capacity it left, and never when a
      // viewer aborted the pass. Best-effort: a soak is extra information, and
      // a failure to gather it must not fail a pass that already did its job.
      let contentObserved = false;
      try {
        const { videoObserved } = await this.soakPhase(
          {
            abort,
            limits,
            loginsByProvider,
            streamById,
            providerNames,
            log,
            client,
            uuidMap,
            guard,
            channels,
            managedChannels,
            groupNames,
            eligibility,
            epgRows,
            gridExpiresAt: epg.expiresAt,
            queueInventory,
            wakeForRecovery: (at) => {
              counters.nextEligibleAt = Math.min(counters.nextEligibleAt ?? Infinity, at);
            },
          },
          config,
        );
        contentObserved = videoObserved;
        if (config.PODIUM_DEMOTE_CONTENT_FAULTS && videoObserved) {
          // Ordering ran before these samples completed. Revisit the result
          // before an idle sleep can carry us past confirmation or recovery.
          counters.nextEligibleAt = Math.min(counters.nextEligibleAt ?? Infinity, Date.now());
        }
      } catch (error) {
        log(`soak phase failed: ${errorText(error)}`);
      }

      this.emit({
        phase: 'done',
        probed: counters.probed,
        dead: counters.dead,
        reordered: counters.reordered,
        unchanged: counters.unchanged,
        measured: counters.measured,
        oldestManagedProbedAt: oldestProbedAt,
        retired,
        message: `finished in ${((Date.now() - started) / 1000).toFixed(1)}s`,
        // laneSnapshot() carries the same done/dead/failed counts the mid-run
        // snapshots did, so the lane bars no longer flip meaning at completion.
        // `current` is empty: the run is over and nothing is in flight -- and
        // the holds say the same thing, so a manual check reading this row
        // sees every lane free.
        lanes: laneSnapshot(),
        laneHolds: laneHoldsSnapshot(),
      });

      // Check the Teamarr rules against what this pass just measured, before
      // anything can sweep it. A fixture's streams exist for one afternoon, so
      // this is the only moment the comparison can be made at all: by tomorrow
      // the verdicts are gone with the streams and "did my rules serve the
      // right stream on Saturday" has no answer anywhere. Best-effort and last,
      // because it is a report and a report must never fail a pass.
      try {
        this.checkTeamarrRules(
          runId,
          channels,
          streamById,
          groupNames,
          providerNames,
          strategy,
          stability,
          {
            audioOnly: (channel, groupName) =>
              channelIsAudioOnly(eligibility.policyFor(channel.groupId, groupName), channel),
            minResolution: (channelId, groupId, groupName) =>
              channelResolutionFloor(
                this.deps.rules.get().channelFloors,
                channelId,
                eligibility.policyFor(groupId, groupName).minResolution,
              ),
            maxResolution: (channelId, groupId, groupName) =>
              channelResolutionCeiling(
                this.deps.rules.get().channelCeilings,
                channelId,
                eligibility.policyFor(groupId, groupName).maxResolution,
              ),
            preferredAudioLanguage: (groupId, groupName) =>
              eligibility.policyFor(groupId, groupName).preferredAudioLanguage,
            // Teamarr orders the channels it creates, which are the ones an
            // operator has marked measure-only or ranked off their own
            // assignment. Its rules are never evaluated anywhere else, so a
            // disagreement anywhere else is measuring the wrong population.
            managed: (groupId, groupName) => {
              const resolved = eligibility.policyFor(groupId, groupName);
              return Boolean(resolved.measureOnly) || assignmentIsRule(resolved.mode);
            },
          },
        );
      } catch (err) {
        log(`rule check failed: ${String(err)}`);
      }

      const lanes: RunSummary['lanes'] = {};
      for (const [key, lane] of stats.lanes) {
        // Aggregated per provider, on the same rule the progress bars use.
        const id = String(laneProvider.get(key) ?? key);
        const row = lanes[id] ?? { limit: 0, done: 0, failed: 0 };
        lanes[id] = {
          limit: row.limit + lane.limit,
          done: row.done + lane.done,
          failed: row.failed + lane.failed,
        };
      }
      const soakGate = soakEligibility(
        channels,
        groupNames,
        eligibility,
        epgRows as never[],
        new Date(),
        epg.expiresAt,
        store.channelPauses(),
      );
      const soakBacklog = this.summarizeSoakQueue(soakGate, queueInventory, retiredSoaks, counters);
      this.catalogueContext = {
        key: catalogueKey(),
        activityKey,
        rules: this.deps.rules.get(),
        fetchedAt: Date.now(),
      };
      const summary = this.finish(
        runId,
        started,
        counters,
        heldBack,
        eligibleChannels,
        lanes,
        false,
        soakBacklog,
      );
      return contentObserved ? { ...summary, contentObserved } : summary;
    } catch (error) {
      this.catalogueContext = null;
      if (!runRecorded) store.startRun(runId);
      const failureReason = classifyPassFailure(error);
      store.finishRun(runId, { ...counters, error: errorText(error).slice(0, 500), failureReason });
      this.emit({ phase: 'failed', message: PASS_FAILURE_LABELS[failureReason] });
      throw error;
    } finally {
      await Promise.all(statsWrites);
      this.flushCatalogueOrders(config.cataloguePath);
      this.activeAbort = null;
      this.running = false;
    }
  }

  /**
   * The EPG grid, cached for PODIUM_EPG_TTL_MS so a pass-per-minute worker does
   * not hammer Dispatcharr for data that changes by the hour. An empty result
   * (a transient outage, or genuinely nothing airing right now) falls back to
   * the last good rows, since stale EPG still informs the after_epg_start call.
   */
  private async epgRows(
    client: DispatcharrClient,
    config: Config,
  ): Promise<{ rows: unknown[]; expiresAt: number | null }> {
    const source = config.DISPATCHARR_URL;
    // Read after the fetch below, so a grid refreshed by this pass reports its
    // own expiry rather than the one it replaced.
    const expiry = () => this.epg.expiresAt(source, config.PODIUM_EPG_TTL_MS);
    const fresh = this.epg.fresh(source, config.PODIUM_EPG_TTL_MS);
    if (fresh) return { rows: fresh, expiresAt: expiry() };

    let rows: Array<Record<string, unknown>>;
    try {
      rows = await client.epgWindow();
    } catch (error) {
      // A fetch that throws -- connection refused, a timeout -- is the same
      // Dispatcharr hiccup an empty grid is, and the fallback below is the
      // one built for it. The throw used to propagate instead: the stale-grid
      // resilience stopped exactly at the most common hiccup shape, and the
      // whole pass failed, discarding the cached grid it was written to
      // serve.
      this.deps.log?.(`epg fetch failed; will serve last good rows: ${errorText(error)}`);
      rows = [];
    }
    if (rows.length > 0) {
      this.epg.set(source, rows);
      return { rows, expiresAt: expiry() };
    }
    // An empty fetch serves the last good rows rather than clearing the cache,
    // so a Dispatcharr hiccup cannot blank out the eligibility decision. Its
    // expiry is already in the past, which is the right answer: the next pass
    // should try the fetch again rather than sleep on rows nobody refreshed.
    const stale = this.epg.stale(source);
    if (stale) this.deps.log?.('epg grid returned no rows; serving last good rows');
    return { rows: stale ?? rows, expiresAt: expiry() };
  }

  /**
   * Failing closed: if we cannot tell whether anyone is watching, assume yes.
   *
   * `probeFailed` is carried out separately because the fail-closed verdict is
   * indistinguishable from a real viewer once it is a bare `idle: false` -- both
   * say "busy". Telling an operator "someone is watching" when Dispatcharr is
   * actually unreachable sends them looking in the wrong place.
   */
  private async readActivity(
    client: DispatcharrClient,
    log: (m: string) => void,
    uuidMap?: Map<string, number>,
  ): Promise<{
    channelIds: Set<number>;
    idle: boolean;
    probeFailed: boolean;
    /** Playback sessions per M3U profile id, for the lanes to charge them to. */
    viewersByProfile: Map<number, number>;
    /**
     * Playback sessions Dispatcharr named no M3U profile for.
     *
     * Only `probeIdleProviders` cares. Everything else treats the viewer
     * counts as a budget, where an unplaceable session is absorbed by the
     * provider-wide fallback; that mode treats them as identity, and one
     * session it cannot place is one provider it cannot rule out.
     */
    unplacedSessions: number;
  }> {
    try {
      const sessions = await client.activeSessions(uuidMap, activityOptions(this.deps.config()));
      const viewersByProfile = new Map<number, number>();
      let unplacedSessions = 0;
      for (const session of sessions) {
        if (session.profileId === null) {
          unplacedSessions += 1;
          continue;
        }
        viewersByProfile.set(session.profileId, (viewersByProfile.get(session.profileId) ?? 0) + 1);
      }
      return {
        channelIds: new Set(
          sessions.flatMap((session) => (session.channelId === null ? [] : [session.channelId])),
        ),
        idle: sessions.length === 0,
        probeFailed: false,
        viewersByProfile,
        unplacedSessions,
      };
    } catch (error) {
      log(`activity probe failed (${errorText(error)}) -- assuming busy`);
      return {
        channelIds: new Set([-1]),
        idle: false,
        probeFailed: true,
        viewersByProfile: new Map(),
        // The viewer this reports is a placeholder for "somebody, somewhere".
        // Counting it as unplaced is not bookkeeping, it is the literal truth.
        unplacedSessions: 1,
      };
    }
  }

  /**
   * Poll for viewers during the run and abort the moment one appears.
   * A probe already in flight is allowed to finish -- it holds a provider slot
   * either way, so killing it frees nothing.
   *
   * `guard` narrows "one appears" to the providers this pass is probing, for
   * `probeIdleProviders`. Without it the mode would open the other providers'
   * lanes and then have the very viewer it deliberately yielded to abort the
   * pass anyway, which is the same stall by a longer route. A session
   * Dispatcharr named no profile for still aborts: the pacer fails closed on
   * an unattributable viewer and the run must agree with it, or the pass keeps
   * probing on a decision the pacer would not have made. `blockingSession`
   * holds the rest of the rule, including the baseline that lets a shared
   * account keep the viewer it was opened alongside.
   */
  private watchForViewers(
    client: DispatcharrClient,
    abort: AbortFlag,
    log: (m: string) => void,
    uuidMap?: Map<string, number>,
    guard?: ViewerGuard,
  ): NodeJS.Timeout {
    const config = this.deps.config();
    if (!config.PODIUM_PAUSE_WHEN_WATCHING) {
      return setInterval(() => {}, 1 << 30);
    }
    let checking = false;
    return setInterval(
      async () => {
        if (checking) return;
        checking = true;
        try {
          const sessions = await client.activeSessions(uuidMap, activityOptions(config));
          const first = guard ? blockingSession(sessions, guard) : sessions[0];
          if (first && !abort.aborted) {
            const playback = first.kind ?? `channel ${first.channelId}`;
            log(`viewer started on ${playback} -- stopping this pass`);
            abort.abort();
          }
        } catch {
          // A transient failure should not abort a healthy run; the next tick's
          // fail-closed activity read will catch a real outage.
        } finally {
          checking = false;
        }
        // Deliberately not the tick interval: how promptly we get out of a
        // viewer's way is not the same question as how often a pass starts, and
        // tying them meant raising the interval also made Podium slower to
        // notice somebody had tuned in.
      },
      Math.min(config.PODIUM_TICK_MS, 15_000),
    );
  }

  /**
   * Decide what to probe, staleest first, honouring group policy.
   *
   * Three things come out of here, each restricted to the streams the worker
   * actually manages -- matched by a rule on a channel whose group is not
   * excluded -- because the cache as a whole is the wrong denominator:
   *
   *   - `jobs`: the cache misses to probe, oldest first (with `ages` parallel,
   *     so the pacer can size the slice off the real oldest age).
   *   - `nextDueAt`: when the earliest *eligible* cached verdict expires. The
   *     loop sleeps on this, and it must come from here rather than the cache:
   *     a verdict on an excluded channel expires like any other and is never
   *     probed, so a cache-wide answer would wake the loop for work that does
   *     not exist.
   *   - `oldestProbedAt`: the least-recently probed eligible stream. This is the
   *     honest "Oldest check" -- the cache-wide MIN(probed_at) counts excluded,
   *     unmatched, and removed streams the pacer never rechecks, so it drifts
   *     past the target whatever the real freshness.
   *
   * `keepStreamIds` is the complement the run uses to prune: every stream on a
   * channel whose policy is not `never`. A channel held back only by time
   * (`after_epg_start`, before kickoff) is still managed, so its streams are
   * kept; only permanently excluded, unmatched, or removed streams are dropped.
   */
  private plan(
    channels: Channel[],
    streams: Stream[],
    programmes: Map<string, Programme>,
    eligibility: Eligibility,
    counters: { cached: number },
    heldBack: Record<string, number>,
    groupNames: Map<number, string>,
    upcoming: UpcomingStarts,
    gridExpiresAt: number | null,
    passedIndex?: StreamIndex,
    passedById?: Map<number, Stream>,
    variantsByStream?: Map<number, StreamVariant[]>,
    profileUserAgents = new Map<number, string>(),
  ): {
    jobs: ProbeJob[];
    ages: number[];
    nextDueAt: number | null;
    nextEligibleAt: number | null;
    oldestProbedAt: number | null;
    keepStreamIds: Set<number>;
    planned: PlannedChannel[];
    /** Every mark this pass read, with the verdicts it still holds retired. */
    outstandingMarks: OutstandingMark[];
    /**
     * Every channel this pass considers itself the steward of -- the exact
     * population the loop below iterates, held back channels included. The
     * caller persists it as the catalogue snapshot; collecting it here means
     * the snapshot and the pass can never disagree about what is managed.
     */
    managedChannels: Channel[];
  } {
    const config = this.deps.config();
    const { store } = this.deps;
    const log = this.deps.log ?? (() => {});
    // Where the probes go, settled once for the pass. Null is the default --
    // straight at the provider, at the URL the drawn login plays. See
    // `probeTargetUrl` for why this is applied here, after the draw, rather
    // than folded into the variant menu.
    const proxyBase = probeProxyBase(config);
    // Read once for the pass, not per channel: a mark is a handful of rows and
    // the answer cannot change under us mid-plan without making the pass
    // inconsistent with itself.
    const marks = store.refreshMarks();
    const pauses = store.channelPauses();
    // What each outstanding re-check request still holds: the verdicts it
    // retired that no later probe has replaced. A request whose count reaches
    // zero is finished, and `retireSatisfiedMarks` drops it. Kept per mark
    // rather than folded into one number because the marks cover different
    // sets of channels and finish independently.
    const outstandingMarks = new Map<number, { forcedAt: number; remaining: number }>();
    if (marks.all !== null) outstandingMarks.set(ALL_GROUPS, { forcedAt: marks.all, remaining: 0 });
    for (const [groupId, forcedAt] of marks.byGroup) {
      outstandingMarks.set(groupId, { forcedAt, remaining: 0 });
    }
    // Channel marks in a map of their own: a channel id and a group id are both
    // Dispatcharr's positive integers, and one key space would let the tally
    // for channel 7 land on group 7.
    const outstandingChannelMarks = new Map<number, { forcedAt: number; remaining: number }>();
    for (const [channelId, forcedAt] of marks.byChannel) {
      outstandingChannelMarks.set(channelId, { forcedAt, remaining: 0 });
    }
    // Counted only while a request is outstanding: a settled install must not
    // pay for this, and the held-back channels below only read their cache
    // entries when there is a mark to count them against.
    const marked = outstandingMarks.size > 0 || outstandingChannelMarks.size > 0;
    const countRetired = (
      groupId: number | null | undefined,
      channelId: number,
      probedAt: number,
    ): void => {
      const all = outstandingMarks.get(ALL_GROUPS);
      if (all && probedAt <= all.forcedAt) all.remaining += 1;
      const group =
        groupId === null || groupId === undefined ? undefined : outstandingMarks.get(groupId);
      if (group && probedAt <= group.forcedAt) group.remaining += 1;
      const own = outstandingChannelMarks.get(channelId);
      if (own && probedAt <= own.forcedAt) own.remaining += 1;
    };
    const { matcher, channelFloors, channelCeilings, ordering } = this.deps.rules.get();
    const index = passedIndex ?? matcher.buildIndex(streams, groupNames);
    const byId = passedById ?? new Map(streams.map((s) => [s.id, s]));
    // Read matching hash rows in one batch instead of one query per candidate
    // (including repeated reads when several channels claim a stream). The
    // catalogue is larger, but SQLite discards non-cached and stale-hash rows.
    const cachedVariants = store.variantsForStreams(streams);
    // A stream's probe targets: the stored URL, plus a rewritten one per extra
    // login. Absent (a caller with no providers to hand), the stored URL alone
    // -- the one target a stream had before profiles existed.
    const variantsOf = (stream: Stream): StreamVariant[] =>
      variantsByStream?.get(stream.id) ?? [{ variantId: 0, profileId: 0, url: stream.url }];
    const scored: Array<{ job: ProbeJob; age: number }> = [];
    const planned: PlannedChannel[] = [];
    const keepStreamIds = new Set<number>();
    const managedChannels: Channel[] = [];
    // Per (stream, variant): a stream claimed by several channels queues each
    // of its variants once, not once per claim.
    const seenVariants = new Set<string>();
    let nextDueAt: number | null = null;
    let nextEligibleAt: number | null = null;
    let oldestProbedAt: number | null = null;

    for (const channel of channels) {
      if (channel.hidden_from_output) continue;
      const rule = matcher.rules.get(channel.id);
      const groupName = channel.groupId === null ? undefined : groupNames.get(channel.groupId);
      const policy = eligibility.policyFor(channel.groupId, groupName);
      // One answer per channel: the group toggle, or Dispatcharr's own radio
      // classification -- see `channelIsAudioOnly`. Everything downstream of
      // this line (which variants count as fresh, what the probe jobs expect,
      // how the pass ranks) reads the same boolean, so a channel cannot be
      // probed under one assumption and ranked under another.
      const audioOnly = channelIsAudioOnly(policy, channel);
      // A channel with no rule is normally not ours to touch. The exceptions are
      // the groups set to `after_epg_start` or `assigned`, where the channel's
      // own assignment stands in for the rule -- see `assignedCandidates`.
      if (!rule && !assignmentIsRule(policy.mode)) continue;
      // Never groups are excluded outright below whatever their rules say, so
      // they are not managed either; everything reaching this line is.
      if (policy.mode !== NEVER) managedChannels.push(channel);
      // Lazily, because matching is the expensive part of the pass and an
      // excluded channel must not pay for it.
      const candidates = (): Array<[number, number]> =>
        rule
          ? matcher.match(rule, index, policy.groupFilter)
          : assignedCandidates(
              channel,
              byId,
              index.excludedGroups,
              index.groupNames,
              policy.groupFilter,
            );

      const verdict = eligibility.allows(
        channel.groupId,
        channel.tvgId,
        programmes,
        new Date(),
        groupName,
        upcoming,
      );
      const pausedUntil = pauses.get(channel.id);
      if (!verdict.allowed || pausedUntil !== undefined) {
        const reason = pausedUntil !== undefined ? 'channel paused' : verdict.reason;
        heldBack[reason] = (heldBack[reason] ?? 0) + 1;
        // Held back only by the clock (waiting for kickoff) is still managed:
        // keep its verdicts so they are not pruned, and leave them out of the
        // freshness number until the channel is actually probeable.
        if (policy.mode !== NEVER) {
          for (const [streamId] of candidates()) {
            keepStreamIds.add(streamId);
            // A verdict waiting on the gate is as retired as any other, and the
            // request that retired it cannot finish until the gate opens and a
            // pass replaces it -- so it is counted here, where the channel is
            // held back, not where jobs are scored, because a held-back channel
            // never gets that far. This is the population `backlog` cannot see.
            if (!marked) continue;
            const stream = byId.get(streamId);
            if (!stream || stream.is_stale) continue;
            // Once per stream, and as old as its oldest cached verdict --
            // which is the stream's own under pooling, and the oldest of the
            // per-login rows on a cache the sweep has not reached yet. Either
            // way the oldest is the verdict any mark covers.
            let oldest: number | null = null;
            for (const entry of cachedVariants.get(streamId)?.values() ?? []) {
              if (oldest === null || entry.probedAt < oldest) oldest = entry.probedAt;
            }
            if (oldest !== null) countRetired(channel.groupId, channel.id, oldest);
          }
          // When the gate opens, or -- for the channels the current rows cannot
          // date, which is most of them against a grid of what is airing now --
          // when this pass will have rows it has not already seen. Re-running
          // before either instant re-reads the same rows and reaches the same
          // answer, at the cost of a full catalogue fetch. The earliest across
          // every held-back channel is when the loop has to be awake again.
          const opensAt =
            pausedUntil === undefined ? (verdict.eligibleAt ?? gridExpiresAt) : pausedUntil;
          if (opensAt !== null && (nextEligibleAt === null || opensAt < nextEligibleAt)) {
            nextEligibleAt = opensAt;
          }
        }
        continue;
      }

      // Whatever an operator has asked to re-check covers this channel from
      // here on: any verdict older than this instant is out of service.
      const forcedAt = forcedAtFor(marks, channel.groupId, channel.id);
      const hits: Array<[number, number]> = [];
      const freshEntries = new Map<number, Map<number, ProbeResult>>();
      const measurementTimes = ordering.primaryRetention?.enabled
        ? new Map<ProbeResult, number>()
        : undefined;
      const settledStreams = new Set<number>();
      const queuedBefore = scored.length;

      for (const [streamId, stepOrder] of candidates()) {
        const stream = byId.get(streamId);
        if (!stream || stream.is_stale) continue;
        keepStreamIds.add(stream.id);
        hits.push([stream.id, stepOrder]);

        // One read for everything this needs from the cache: the ages that
        // pace the slice, the verdicts themselves, and the dead streaks that
        // decide how long each is trusted for. Pooling makes that one row and
        // one job per stream; the loop stays written over the set so a cache
        // still holding per-login rows dates the stream by the oldest of them
        // rather than by whichever came back first.
        const streamVariants = variantsOf(stream);
        const streamCache = cachedVariants.get(stream.id);
        const freshVariants = new Map<number, ProbeResult>();
        // As old as its least-recently-checked login: the honest freshness,
        // and the verdict any re-check mark covers.
        let oldest: number | null = null;
        for (const variant of streamVariants) {
          const cached = streamCache?.get(variant.variantId);
          if (!cached) continue;
          if (oldest === null || cached.probedAt < oldest) oldest = cached.probedAt;
          // A verdict answers the question it was asked. Taken video-strict,
          // it says nothing about the audio-only read -- the dead verdict a
          // radio stream earns under the old assumption is the exact
          // mis-scoring the classification exists to fix -- and taken
          // audio-only, it skipped the video checks a video channel needs. So
          // a mismatch is stale in both directions, however fresh the row:
          // its age still paces this stream above, but the verdict itself
          // waits for the re-probe. The first pass after a channel flips --
          // Dispatcharr reclassified it, or an operator toggled the group --
          // replaces these; nothing waits out a TTL that could back off for
          // days.
          //
          // A stream one radio and one video channel both claim alternates
          // instead of settling: whichever channel the deduped job ran for
          // wrote its assumption, so the other one mismatches next pass and
          // re-probes. One extra probe a pass, in exchange for neither
          // channel silently ranking on the other's answer -- which is what
          // the cache served both of them before the assumption was recorded.
          if (cached.audioOnly !== audioOnly) continue;
          const ttl = ttlFor(
            cached,
            config.PODIUM_LIVE_TTL_MS,
            config.PODIUM_DEAD_TTL_MS,
            config.PODIUM_DEAD_TTL_MAX_MS,
            config.PODIUM_UNKNOWN_BITRATE_TTL_MS,
          );
          // The freshness test and the unreadable-result check mirror
          // `Store.get`, which this deliberately no longer calls: a second read
          // of the same row could only disagree with the age and TTL taken here.
          //
          // Retired by an explicit re-check request rather than by its own
          // age, and inclusive for the same reason it always was: the request
          // means "re-check what you measured before I asked", and a verdict
          // stamped the same millisecond as the request was not taken in
          // response to it. The verdict itself is untouched -- it goes on
          // ranking the channel until a new one lands, and cancelling the
          // request puts it straight back in service.
          if (cached.result && Date.now() - cached.probedAt < ttl && cached.probedAt > forcedAt) {
            freshVariants.set(variant.variantId, cached.result);
            measurementTimes?.set(cached.result, cached.probedAt);
            const due = cached.probedAt + ttl;
            if (nextDueAt === null || due < nextDueAt) nextDueAt = due;
          }
        }

        if (oldest !== null && (oldestProbedAt === null || oldest < oldestProbedAt)) {
          oldestProbedAt = oldest;
        }
        // Counted per request rather than against the folded instant above: a
        // channel covered by both a group mark and a catalogue-wide one keeps
        // each of them open independently -- and once per stream, whatever the
        // cache holds for it, because a stream is one thing still to go.
        if (marked && oldest !== null) countRetired(channel.groupId, channel.id, oldest);
        const forcedOut = oldest !== null && oldest <= forcedAt;

        if (freshVariants.size > 0) freshEntries.set(stream.id, freshVariants);
        if (freshVariants.size === streamVariants.length) {
          counters.cached += 1;
          settledStreams.add(stream.id);
          continue;
        }

        const age = oldest === null ? null : Date.now() - oldest;
        for (const variant of streamVariants) {
          if (freshVariants.has(variant.variantId)) continue;
          const dedupe = `${stream.id}:${variant.variantId}`;
          if (seenVariants.has(dedupe)) continue;
          seenVariants.add(dedupe);
          scored.push({
            job: {
              streamId: stream.id,
              channelId: channel.id,
              url: probeTargetUrl(variant, stream.streamHash, proxyBase),
              providerId: stream.providerId,
              profileId: variant.profileId,
              userAgent:
                stream.streamProfileId === null || stream.streamProfileId === undefined
                  ? undefined
                  : profileUserAgents.get(stream.streamProfileId),
              stepOrder,
              audioOnly,
            },
            // Never-probed sorts first, and a stream somebody has explicitly
            // asked to re-check goes with it -- the request means "now", not
            // "at its usual turn". That also decides the pace: `sliceSize`
            // reads the oldest open age, so a requested re-check runs at the
            // ceiling instead of trickling MIN_BATCH a tick against a deadline
            // 24 hours out, which for a stream probed an hour ago is what its
            // real age would ask for.
            age: forcedOut ? Number.MAX_SAFE_INTEGER : (age ?? Number.MAX_SAFE_INTEGER),
          });
        }
      }

      // An event channel opening is the moment somebody using after-kickoff is
      // waiting for, and the pass line only counts probes. Logged once per
      // programme, not whenever the channel has streams due: streams on a
      // provider yielded to a viewer stay due for as long as the viewer stays,
      // and on a live install that repeated the line on every pass -- 21 times
      // in 23 minutes per channel, and it would have gone on for the whole game.
      if (policy.mode === AFTER_EPG_START && scored.length > queuedBefore) {
        const programme = programmes.get(channel.tvgId);
        const opened = programme?.start.getTime();
        if (opened === undefined || this.kickoffLogged.get(channel.id) !== opened) {
          if (opened !== undefined) this.kickoffLogged.set(channel.id, opened);
          const started = programme
            ? ` -- started ${programme.start.toISOString().slice(11, 16)}Z` +
              (programme.title ? ` "${programme.title}"` : '')
            : '';
          log(
            `channel ${channel.id} (${channel.name}): after kickoff, ` +
              `${scored.length - queuedBefore} stream(s) due${started}`,
          );
        }
      }

      if (hits.length > 0) {
        planned.push({
          channel,
          hits,
          fresh: freshEntries,
          settled: settledStreams,
          cacheComplete: settledStreams.size === hits.length,
          audioOnly,
          measureOnly: policy.measureOnly,
          minResolution: channelResolutionFloor(channelFloors, channel.id, policy.minResolution),
          maxResolution: channelResolutionCeiling(
            channelCeilings,
            channel.id,
            policy.maxResolution,
          ),
          preferredAudioLanguage: policy.preferredAudioLanguage,
          ...(measurementTimes
            ? {
                measurementTimes,
                retentionRules: primaryRulesKey(config, matcher, channel, policy),
              }
            : {}),
        });
      }
    }

    scored.sort((a, b) => b.age - a.age);
    return {
      jobs: scored.map((entry) => entry.job),
      ages: scored.map((entry) => entry.age),
      nextDueAt,
      nextEligibleAt,
      oldestProbedAt,
      keepStreamIds,
      planned,
      outstandingMarks: [
        ...[...outstandingMarks].map(([groupId, mark]) => ({ groupId, ...mark })),
        ...[...outstandingChannelMarks].map(([channelId, mark]) => ({ channelId, ...mark })),
      ],
      managedChannels,
    };
  }

  /**
   * Drop the re-check requests this pass found satisfied, and return what the
   * survivors still hold, for the progress page's "still to go".
   *
   * The delete compares the instant as well as the scope: a request queued
   * while this pass was planning retires verdicts the tally never counted, and
   * dropping it would declare finished a re-check that has not started. A
   * failed clear (changes = 0) is that case, or somebody already cancelled --
   * either way there is nothing to announce.
   */
  private retireSatisfiedMarks(marks: OutstandingMark[]): number {
    const log = this.deps.log ?? (() => {});
    const { store } = this.deps;
    let remaining = 0;
    for (const mark of marks) {
      if (mark.remaining > 0) {
        remaining += mark.remaining;
        continue;
      }
      let label: string;
      let cleared: number;
      if ('channelId' in mark) {
        label = `channel ${mark.channelId}`;
        cleared = store.clearChannelRefreshMark(mark.channelId, mark.forcedAt);
      } else {
        label = mark.groupId === ALL_GROUPS ? 'the whole catalogue' : `group ${mark.groupId}`;
        cleared = store.clearRefreshMark(mark.groupId, mark.forcedAt);
      }
      if (cleared > 0) log(`re-check of ${label} finished`);
    }
    return remaining;
  }

  /**
   * Reorder channels whose streams were entirely cache hits.
   *
   * These produce no probe jobs, so without this they would never be written
   * back and a freshly-imported install would appear to do nothing.
   */
  /**
   * Write the channels a pass found nothing to probe on.
   *
   * These produce no probe jobs, so without this they would never be written
   * back and a freshly-imported install would appear to do nothing.
   *
   * Takes what `plan` already worked out rather than deriving it again. Beyond
   * the duplicated matching, the old version ran over *every* eligible channel
   * including the ones with probes pending, so a channel could be composed and
   * PATCHed here and then PATCHed again from `onChannelComplete` in the same
   * pass, off two different readings of the cache. `cacheComplete` is exactly
   * the set with nothing pending, which is the set this was always meant to be.
   */
  /**
   * Score the stored Teamarr rule set against this pass's verdicts.
   *
   * Nothing happens until a rule set has been uploaded -- there is no way to
   * read one out of Teamarr, so an install that has never uploaded is one that
   * has not asked for this.
   *
   * Only the disagreements are stored. An agreeing channel is fully described
   * by the counts, and writing every channel every pass would put the whole
   * catalogue on disk hourly to record that nothing was wrong.
   */
  private checkTeamarrRules(
    runId: string,
    channels: Channel[],
    streamById: Map<number, Stream>,
    groupNames: Map<number, string>,
    providerNames: Map<number, string>,
    strategy: RankStrategy,
    /** The pass's one stability read, shared rather than queried again. */
    stability: Map<number, StabilityRecord>,
    policy: {
      /** The audio-only answer this channel ranks under: group toggle or radio flag. */
      audioOnly: (channel: Channel, groupName?: string) => boolean;
      /** Whether another app owns this channel's ordering. */
      managed: (groupId: number | null, groupName?: string) => boolean;
      /** The floor the channel ranks under, as `plan` resolves it. */
      minResolution: (
        channelId: number,
        groupId: number | null,
        groupName?: string,
      ) => MinResolution | undefined;
      /** The ceiling the channel ranks under, as `plan` resolves it. */
      maxResolution: (
        channelId: number,
        groupId: number | null,
        groupName?: string,
      ) => MaxResolution | undefined;
      preferredAudioLanguage: (groupId: number | null, groupName?: string) => string | undefined;
    },
  ): void {
    const { store } = this.deps;
    const stored = store.teamarrRules();
    if (!stored) return;

    const verdicts = store.verdicts([...new Set(channels.flatMap((c) => c.streams))]);
    const inputs: ChannelInput[] = [];
    for (const channel of channels) {
      if (channel.hidden_from_output) continue;
      const groupName = channel.groupId === null ? undefined : groupNames.get(channel.groupId);
      const streams: ChannelInput['streams'] = [];
      channel.streams.forEach((streamId, position) => {
        const stream = streamById.get(streamId);
        const verdict = verdicts.get(streamId);
        // A stream nobody has probed cannot disagree with anything, and
        // including it would manufacture findings out of what Podium has said
        // least about.
        if (!stream || !verdict) return;
        streams.push({
          facts: factsFor(
            {
              id: streamId,
              name: stream.name,
              providerName: providerNames.get(stream.providerId) ?? '',
              groupName: stream.groupId === null ? '' : (groupNames.get(stream.groupId) ?? ''),
            },
            verdict.result,
            strategy,
            stability.get(streamId),
          ),
          stepOrder: position,
          providerId: stream.providerId,
          stability: stability.get(streamId),
        });
      });
      if (streams.length < 2) continue;
      inputs.push({
        channelId: channel.id,
        channelName: channel.name,
        audioOnly: policy.audioOnly(channel, groupName),
        managed: policy.managed(channel.groupId, groupName),
        minResolution: policy.minResolution(channel.id, channel.groupId, groupName),
        maxResolution: policy.maxResolution(channel.id, channel.groupId, groupName),
        preferredAudioLanguage: policy.preferredAudioLanguage(channel.groupId, groupName),
        streams,
      });
    }
    if (inputs.length === 0) return;

    const baseline = (stored.rules as RuleInput[]).filter((rule) => !isMarkedTeamarrPenalty(rule));
    const check = checkRules(inputs, baseline, strategy);
    store.recordRuleCheck({
      checkedAt: Date.now(),
      runId,
      channels: check.summary.channels,
      agreed: check.summary.agreed,
      disagreed: check.summary.disagreed,
      ambiguous: check.summary.ambiguous,
      deadFirst: check.summary.deadFirst,
      gapKbps: check.summary.gapKbps,
      managedChannels: check.summary.managedChannels,
      managedAgreed: check.summary.managedAgreed,
      managedDeadFirst: check.summary.managedDeadFirst,
      managedGapKbps: check.summary.managedGapKbps,
      approximate: check.summary.approximate,
      rulesEvaluated: check.rules.evaluated,
      rulesSkipped: check.rules.skipped.length,
      misses: check.channels
        .filter((row) => !row.agree)
        .map((row) => ({
          channelId: row.channelId,
          channelName: row.channelName,
          managed: row.managed,
          teamarrStream: row.teamarr.streamId,
          teamarrName: row.teamarr.name,
          teamarrProvider: row.teamarr.providerName,
          teamarrPoints: row.teamarr.points,
          teamarrBitrate: row.teamarr.bitrateKbps,
          teamarrAlive: row.teamarr.alive,
          teamarrBlack: row.teamarr.black,
          teamarrMatched: row.teamarr.matched,
          podiumStream: row.podium.streamId,
          podiumName: row.podium.name,
          podiumProvider: row.podium.providerName,
          podiumBitrate: row.podium.bitrateKbps,
          gapKbps: row.gapKbps,
        })),
    });
  }

  /**
   * Spend spare provider capacity finding out how long streams actually hold.
   *
   * Runs at the end of a pass, on what the probe lanes left behind, and is the
   * *only* place a soak ever happens unattended. Deliberately inside the pass
   * rather than on a timer of its own: everything that makes a soak safe --
   * lane limits, the abort the moment a viewer appears, the concurrency cap
   * that keeps the container alive -- already exists here, and a soak
   * scheduler beside the probe scheduler would have to reimplement all of it
   * and would get it wrong. Same argument as `refresh_marks`.
   *
   * Two sources, drained in this order:
   *
   *   - what somebody asked for by pressing a button, oldest request first.
   *     Honoured whatever the hour, because a request is an instruction; it
   *     still waits for spare capacity and still stops for a viewer.
   *   - the nightly sweep, but only inside `PODIUM_SOAK_WINDOW`, topping up
   *     whatever room the requests left.
   *
   * Bounded by wall clock either way. Inside the window a pass may spend up to
   * `SOAK_WINDOW_BUDGET_MS`, or whatever is left of the window if that is less
   * -- never more, so the sweep cannot run on into the morning holding
   * connections somebody now wants. Outside it a pass spends one round per
   * lane, which drains a queued channel over a few passes instead of stalling
   * the loop for an hour on one button press.
   */
  private async soakPhase(
    context: {
      abort: AbortFlag;
      limits: Map<string, number>;
      loginsByProvider: Map<number, ProviderLogin[]>;
      streamById: Map<number, Stream>;
      /** Only for the lane bars, which are drawn per provider. */
      providerNames: Map<number, string>;
      log: (m: string) => void;
      /** For this phase's own viewer watcher -- see below. */
      client: DispatcharrClient;
      uuidMap: Map<string, number>;
      guard: ViewerGuard | undefined;
      channels: Channel[];
      managedChannels: Channel[];
      groupNames: Map<number, string>;
      eligibility: Eligibility;
      epgRows: unknown[];
      gridExpiresAt: number | null;
      queueInventory: ReturnType<typeof soakInventory>;
      wakeForRecovery: (at: number) => void;
    },
    config: Config,
  ): Promise<{ soaked: number; drops: number; videoObserved: boolean }> {
    const { abort, limits, loginsByProvider, streamById, providerNames, log } = context;
    const none = { soaked: 0, drops: 0, videoObserved: false };
    // A viewer arrived during the probe lanes. Whatever capacity looked free a
    // moment ago is not, and a soak is the least interruptible work here.
    if (abort.aborted) return none;

    const store = this.deps.store;
    const proxyBase = soakProxyBase(config);
    const soakSeconds = Math.max(10, config.PODIUM_SOAK_SECONDS);
    // Slots, not lanes: a login with three free connections runs three soaks at
    // once, and counting it as one would leave two thirds of the window unused.
    // `runLanes` enforces the real per-lane limit regardless, so this only ever
    // decides how much work to queue.
    const slots = [...limits.values()].reduce((sum, free) => sum + Math.max(0, free), 0);

    const phaseStart = new Date();
    const screenProgrammes = config.PODIUM_SOAK_SCREEN_REVIEW
      ? currentProgrammes(context.epgRows as Parameters<typeof currentProgrammes>[0], phaseStart)
      : undefined;
    const contentSource = reorderChannelKey(config.DISPATCHARR_URL, undefined);
    const baseline = new SoakBaseline();
    const saveBaseline = () => {
      try {
        store.recordSoakBaseline(phaseStart.getTime(), baseline, contentSource);
      } catch (error) {
        log(`could not save soak baseline: ${errorText(error)}`);
      }
    };
    baseline.add('routine', 'passes');
    baseline.add('routine', 'free_slots', slots);
    baseline.add('routine', 'available_memory_bytes', process.availableMemory());
    if (slots === 0) {
      baseline.add('routine', 'passes_no_capacity');
      saveBaseline();
      return none;
    }
    const holds = store.attentionHolds(phaseStart.getTime());
    const contentScope = contentScopes(
      config.DISPATCHARR_URL,
      context.channels,
      context.groupNames,
      context.eligibility,
      holds,
    );
    const windowOpen = soakWindowOpen(config.PODIUM_SOAK_WINDOW, phaseStart);
    // A whole-catalogue run someone asked to start *now* gets the same generous
    // per-pass budget a window sweep gets, and is the only thing that overrides
    // the clock. Everything that protects a viewer is decided by `laneLimits`
    // long before this and is untouched by it.
    let urgent = false;
    try {
      urgent = store.pendingSoakCount().now > 0;
    } catch {
      // An unreadable queue is handled below, where it can be reported.
    }
    // Two shapes of pass. Inside the window, or on a baseline run, the phase
    // may spend a long stretch and is sized by how many soaks fit in it.
    // Otherwise it runs exactly one round -- one soak per free slot -- so a
    // button press drains over a few passes rather than stalling the loop.
    const generous = windowOpen || urgent;
    let budgetMs = generous
      ? windowOpen
        ? Math.min(
            minutesLeftInWindow(config.PODIUM_SOAK_WINDOW, phaseStart) * 60_000 -
              (phaseStart.getSeconds() * 1_000 + phaseStart.getMilliseconds()),
            SOAK_WINDOW_BUDGET_MS,
          )
        : SOAK_WINDOW_BUDGET_MS
      : 0;
    // How many soaks each lane may take. Per lane rather than one total: the
    // queue is in stream-id order, and one account's run of low ids used to
    // fill every batch while the other accounts' connections sat idle.
    // What a soak may use: the pass's free slots, less the spare every account
    // keeps. Everything below -- quotas, the login draw, the lanes -- runs on
    // this rather than on `limits`, so a soak never holds an account at its
    // exact limit for minutes. See `soakLimits`.
    const gentle = soakLimits(limits, config.PODIUM_SOAK_SPARE_SLOTS);
    baseline.add(
      'routine',
      'usable_slots',
      [...gentle.values()].reduce((sum, n) => sum + n, 0),
    );
    const cooldownMs = Math.max(0, config.PODIUM_SOAK_COOLDOWN_MS);
    const staggerMs = Math.max(0, config.PODIUM_LANE_STAGGER_MS);
    const targetedMs = TARGETED_SOAK_SECONDS * 1_000 + cooldownMs + staggerMs;
    const kicks = makeKickDetector();
    const warned = new Set<number>();

    // The catalogue includes event channels while they are held back from
    // probing. A soak must not mistake their pregame placeholder (or missing
    // EPG) for evidence that the actual event feed drops. Re-evaluate at soak
    // time: probes may have taken long enough for the gate to change.
    const soakGate = soakEligibility(
      context.channels,
      context.groupNames,
      context.eligibility,
      context.epgRows as never[],
      phaseStart,
      context.gridExpiresAt,
      store.channelPauses(phaseStart.getTime()),
    );

    // The rest before each soak comes out of the round, so it is counted in.
    const screeningSeconds = Math.min(SCREENING_SOAK_SECONDS, soakSeconds);
    const rounds = generous
      ? Math.max(
          Math.floor(budgetMs / (soakSeconds * 1_000 + cooldownMs)),
          Number(windowOpen && budgetMs >= screeningSeconds * 1_000 + cooldownMs),
        )
      : 1;
    const quotas = laneQuotas(gentle, rounds);
    const capacity = [...quotas.values()].reduce((sum, n) => sum + n, 0);
    if (capacity <= 0) {
      baseline.add('routine', 'passes_no_capacity');
      saveBaseline();
      return none;
    }

    let requested: StoredSoakRequest[];
    try {
      // Outside the window only the manual rows are drained. A request about
      // one stream, channel or group is an instruction and runs whenever there
      // is capacity; "soak everything" is queued as a sweep, because hours of
      // connection time draining through a weekday afternoon is exactly the
      // runaway the window exists to prevent.
      //
      // The whole queue rather than the first `capacity` rows, because which
      // rows this pass can use depends on their account, and the first rows
      // may all be one account's. A few thousand small rows is cheap.
      requested = store.pendingSoaks(SOAK_QUEUE_SCAN, { excludeSweep: !windowOpen });
    } catch (error) {
      log(`could not read the soak queue: ${errorText(error)}`);
      saveBaseline();
      return none;
    }

    if (!generous) {
      // Plus the rest every soak takes before it connects.
      budgetMs =
        oneRoundBudgetMs(
          soakSeconds,
          requested.map((row) => row.seconds),
        ) +
        cooldownMs +
        staggerMs;
    }

    const pauseNotices = new Set<number | 'shared'>();
    const noteSoakPause = (channelId: number | null) => {
      const key = channelId ?? 'shared';
      if (pauseNotices.has(key)) return;
      pauseNotices.add(key);
      const message =
        channelId === null
          ? 'Soak checks deferred for streams on paused channels.'
          : `Soak checks deferred for paused channel #${channelId}.`;
      log(message);
      this.emit({ soakDeferred: message });
    };
    const contexts = new Map<number, { content: string | null; end: number }>();
    const due = requested.filter((row) => {
      if (context.queueInventory(row)) return false;
      const gate = soakGate.request(row);
      if ('reason' in gate) {
        if (gate.reason === 'channel paused') noteSoakPause(row.channelId);
        return false;
      }
      contexts.set(row.streamId, gate);
      return true;
    });
    const asked = new Set(requested.map((row) => row.streamId));
    const wanted = due.map((row) => row.streamId);
    const deferVideo = (message: string) => {
      log(message);
      this.emit({ soakDeferred: message });
    };
    const requestFor = new Map(due.map((row) => [row.streamId, row]));
    const plannedReasons = new Map<number, SoakReason>();
    const plannedSoakChannels = new Map<number, number>();
    const screening = new Set<number>();
    type Target = {
      channelId: number;
      reason: string;
      end: number;
      content: string | null;
      dueAt: number;
      followUp?: SoakFollowUp;
    };
    const targeted = new Map<number, Target>();
    const followUps = new Map<string, SoakFollowUp>();
    const recoveryWakes = new Map<number, number>();
    const publishRecoveryWakes = () => {
      for (const at of recoveryWakes.values()) context.wakeForRecovery(at);
    };
    try {
      const now = phaseStart.getTime();
      const eventWindows = new Map<
        number,
        ReturnType<typeof eventSoakWindow> & { content: string }
      >();
      const managed = new Set<number>();
      const recentLoops = store.recentSoakLoopStreams(contentSource, now);
      const demotions = new Map<number, { streamId: number; holdKey: string; expiresAt: number }>();
      for (const channel of context.managedChannels) {
        const groupName =
          channel.groupId === null ? undefined : context.groupNames.get(channel.groupId);
        const policy = context.eligibility.policyFor(channel.groupId, groupName);
        const gate = soakGate.channel(channel.id);
        if ('reason' in gate || channelIsAudioOnly(policy, channel)) continue;
        managed.add(channel.id);
        if (
          config.PODIUM_DEMOTE_CONTENT_FAULTS &&
          !policy.measureOnly &&
          !channel.hidden_from_output &&
          channel.streams.length > 1
        ) {
          const history = store.latestReorderForChannel(
            channel.id,
            reorderChannelKey(config.DISPATCHARR_URL, channel.uuid),
          );
          if (
            history?.cause?.kind === 'content' &&
            !history.cause.resolved &&
            history.restoredAt === null &&
            sameOrder(history.after, channel.streams)
          ) {
            demotions.set(channel.id, {
              streamId: history.cause.decision.demotedId,
              expiresAt: history.cause.decision.expiresAt,
              holdKey: reorderChannelKey(
                config.DISPATCHARR_URL,
                channel.uuid || `id:${channel.id}`,
              ),
            });
          }
        }
        const programme = soakGate.programmes.get(channel.tvgId);
        if (!programme?.isLive) continue;
        const event = eventSoakWindow(
          programme,
          policy.mode === AFTER_EPG_START ? policy.graceMinutes : 0,
        );
        event.end = Math.min(event.end, gate.end);
        event.screeningEnd = Math.min(event.screeningEnd, event.end);
        if (event.start <= now && now < event.end)
          eventWindows.set(channel.id, { ...event, content: eventContentContext(programme) });
      }
      if (windowOpen || eventWindows.size > 0 || demotions.size > 0 || recentLoops.size > 0) {
        const rows = store
          .catalogue()
          .rows.filter(
            (row) =>
              managed.has(row.channelId) &&
              !requestFor.get(row.streamId)?.reportedLoop &&
              (windowOpen ||
                (row.slot <= 1 && eventWindows.has(row.channelId)) ||
                recentLoops.has(row.streamId) ||
                demotions.get(row.channelId)?.streamId === row.streamId),
          );
        const ids = [...new Set(rows.map((row) => row.streamId))];
        const previous = store.soakResults(ids, streamById, { now });
        const recoveryVideo = store.verdicts(
          [...new Set([...demotions.values()].map(({ streamId }) => streamId))],
          streamById,
        );
        let eventChecksDeferred = false;
        const candidates = rows.flatMap((row) => {
          const event = row.slot <= 1 ? eventWindows.get(row.channelId) : undefined;
          const gate = soakGate.channel(row.channelId);
          if ('reason' in gate) return [];
          const content = event?.content ?? gate.content;
          const saved = previous.get(row.streamId);
          const savedContext = saved?.diagnostics?.contentContext;
          const last = savedContext === undefined || savedContext === content ? saved : undefined;
          const demotion = demotions.get(row.channelId);
          const stream = streamById.get(row.streamId);
          const verdict = recoveryVideo.get(row.streamId);
          const noteFollowUp = (work: 'confirmation' | 'recovery', dueAt: number, end: number) => {
            if (!stream?.streamHash || !last || !Number.isFinite(end)) return undefined;
            const faults = last.contentHealth;
            const relevant = [faults?.loop, faults?.freeze].map((finding) =>
              finding &&
              (work === 'confirmation'
                ? finding.state === 'suspected'
                : finding.state !== 'suspected')
                ? finding.observedAt
                : null,
            );
            const evidence = relevant.some((at) => at !== null)
              ? relevant
              : [last.previousVideo?.observationId ?? last.observationId];
            if (!evidence.some((item) => item !== undefined && item !== null)) return undefined;
            const cycle = followUpCycle(
              work,
              [contentSource, row.channelId, row.streamId],
              [stream.streamHash, content, evidence],
              dueAt,
              end,
            );
            followUps.set(cycle.key, cycle);
            return cycle;
          };
          let recoveryEnd = Infinity;
          let recoveryDueAt = Infinity;
          if (
            demotion?.streamId === row.streamId &&
            last &&
            (savedContext ?? null) === content &&
            stream?.streamHash &&
            !stream.is_stale &&
            !holds.has(`${demotion.holdKey}:${intentionalLoopKey(stream)}`) &&
            verdict?.alive &&
            !verdict.audioOnly &&
            verdict.result.height
          ) {
            // History identifies the demotion. The current evidence and
            // programme determine whether there is still time to recheck.
            for (const kind of ['loop', 'freeze'] as const) {
              const fault = last?.contentHealth?.[kind];
              if (
                !fault ||
                fault.state === 'suspected' ||
                fault.observedAt > now ||
                holds.has(`${demotion.holdKey}:${kind}`)
              ) {
                continue;
              }
              const dueAt = Math.max(
                fault.retryAt,
                last.diagnostics?.selection?.reason === RECOVERY_SOAK_REASON
                  ? last.completedAt + SOAK_CONTENT_RETRY_MS
                  : 0,
              );
              const wake = Math.max(now, dueAt);
              const end = Math.min(gate.end, fault.expiresAt, demotion.expiresAt);
              if (wake + targetedMs > end) {
                if (dueAt <= now) {
                  baseline.add('recovery', 'eligible');
                  baseline.blocked('recovery', 'deadline');
                  noteFollowUp('recovery', dueAt, end);
                }
                continue;
              }
              recoveryWakes.set(
                row.streamId,
                Math.min(
                  recoveryWakes.get(row.streamId) ?? Infinity,
                  wake === now ? now + SOAK_CONTENT_RETRY_MS : wake,
                ),
              );
              if (wake === now) {
                recoveryEnd = Math.min(recoveryEnd, end);
                recoveryDueAt = Math.min(recoveryDueAt, dueAt);
              }
            }
          }
          const recovery = Number.isFinite(recoveryEnd);
          const loop = last?.contentHealth?.loop;
          const recurrenceDue =
            loop?.state === 'suspected' &&
            recentLoops.has(row.streamId) &&
            stream?.streamHash &&
            !stream.is_stale &&
            (windowOpen || content === null || config.PODIUM_SOAK_EVENT_CHECKS)
              ? loopRecurrenceDue(
                  store.soakLoopHistory(
                    contentSource,
                    row.streamId,
                    stream.streamHash,
                    content,
                    now,
                  ),
                  last?.contentHealth?.lastObservationId,
                )
              : undefined;
          const recurrenceRetry =
            recurrenceDue === undefined
              ? Infinity
              : Math.max(
                  recurrenceDue,
                  loop?.retryAt ?? Infinity,
                  last?.diagnostics?.selection?.reason === CONFIRMATION_SOAK_REASON
                    ? last.completedAt + SOAK_CONTENT_RETRY_MS
                    : 0,
                );
          const recurrenceEnd = Math.min(gate.end, loop?.expiresAt ?? Infinity);
          const recurrenceFits =
            Number.isFinite(recurrenceRetry) &&
            Math.max(recurrenceRetry, now) + targetedMs <= recurrenceEnd;
          if (recurrenceFits) {
            const wake = recurrenceRetry > now ? recurrenceRetry : now + SOAK_CONTENT_RETRY_MS;
            recoveryWakes.set(
              row.streamId,
              Math.min(recoveryWakes.get(row.streamId) ?? Infinity, wake),
            );
          }
          const recurrence = recurrenceFits && recurrenceRetry <= now;
          if (!recovery && !recurrence && !windowOpen && !event) return [];
          const check = recovery
            ? { reason: RECOVERY_SOAK_REASON, dueAt: recoveryDueAt, expiresAt: recoveryEnd }
            : recurrence
              ? {
                  reason: CONFIRMATION_SOAK_REASON,
                  dueAt: recurrenceRetry,
                  expiresAt: recurrenceEnd,
                }
              : targetedSoakCheck(
                  last,
                  now,
                  event?.start,
                  windowOpen,
                  event !== undefined && now < event.screeningEnd,
                );
          if (!check) return [];
          const { reason, dueAt } = check;
          if (!recovery && !recurrence && !windowOpen && !config.PODIUM_SOAK_EVENT_CHECKS) {
            eventChecksDeferred = true;
            return [];
          }
          if (reason === EVENT_SOAK_REASON && content) baseline.programme(content, 'eligible');
          const end = reason === EVENT_SOAK_REASON ? event?.screeningEnd : event?.end;
          const deadline = Math.min(end ?? gate.end, gate.end, check.expiresAt ?? Infinity);
          const followUp =
            reason === EVENT_SOAK_REASON
              ? undefined
              : noteFollowUp(
                  reason === RECOVERY_SOAK_REASON ? 'recovery' : 'confirmation',
                  dueAt,
                  deadline,
                );
          return [
            {
              ...row,
              reason,
              end: deadline,
              content,
              last,
              dueAt,
              followUp,
              activeDemotion: recovery,
            },
          ];
        });
        if (eventChecksDeferred) {
          deferVideo('Automatic live event video checks are disabled outside the soak window.');
        }
        if (candidates.length) {
          const video = store.verdicts(ids, streamById);
          const outliers = lowBitrateSoakCandidates(video);
          const promotions = store.recentPrimaryChanges(now - 24 * 60 * 60_000);
          const risk = (row: (typeof candidates)[number]) => {
            const promotion = promotions.get(row.channelId);
            const newlyPromoted =
              row.slot === 0 &&
              promotion?.streamId === row.streamId &&
              promotion.at > (row.last?.completedAt ?? 0);
            return (
              2 * Number(newlyPromoted) +
              Number(Boolean(measuredSoakStalls(row.last?.diagnostics?.progress))) +
              Number(outliers.has(row.streamId))
            );
          };
          const urgentEnd = now + 2 * targetedMs;
          const urgency = (row: (typeof candidates)[number]) =>
            row.end <= urgentEnd ? row.end : Infinity;
          candidates.sort(
            (a, b) =>
              urgency(a) - urgency(b) ||
              targetedSoakPriority(a.reason, a.activeDemotion) -
                targetedSoakPriority(b.reason, b.activeDemotion) ||
              a.dueAt - b.dueAt ||
              a.slot - b.slot ||
              risk(b) - risk(a) ||
              a.end - b.end ||
              (a.last?.completedAt ?? 0) - (b.last?.completedAt ?? 0) ||
              a.streamId - b.streamId,
          );
          for (const candidate of candidates) {
            const verdict = video.get(candidate.streamId);
            if (targeted.has(candidate.streamId)) continue;
            if (!verdict?.alive || verdict.audioOnly || !verdict.result.height) {
              const work = soakWork(candidate.reason);
              baseline.add(work, 'eligible');
              baseline.blocked(work, 'no_known_video');
              continue;
            }
            targeted.set(candidate.streamId, candidate);
          }
        }
      }
    } catch (error) {
      log(`targeted video checks could not plan: ${errorText(error)}`);
    }
    try {
      store.recordSoakFollowUps(followUps.values(), phaseStart.getTime());
    } catch (error) {
      log(`could not record due soak follow-ups: ${errorText(error)}`);
    }
    if (windowOpen) {
      try {
        const maxDepth = Math.max(0, config.PODIUM_SOAK_MAX_PER_CHANNEL);
        const catalogue = store
          .catalogue()
          .rows.filter(
            (row) =>
              !asked.has(row.streamId) &&
              !('reason' in soakGate.channel(row.channelId)) &&
              (maxDepth === 0 || row.slot < maxDepth),
          );
        const now = Date.now();
        const lastSoaks = store.soakResults(catalogue.map((row) => row.streamId));
        const promotions = store.recentPrimaryChanges(now - 24 * 60 * 60_000);
        const upcoming = soakGate.upcoming.nextLive;
        const live = new Map((context.channels ?? []).map((channel) => [channel.id, channel]));
        const records = store.stabilityRecords();
        const candidates = new Map<number, SoakCandidate>();
        for (const row of catalogue) {
          const channel = live.get(row.channelId);
          const recent = promotions.get(row.channelId);
          const lastSoakAt = lastSoaks.get(row.streamId)?.completedAt;
          const promotedAt =
            row.slot === 0 && recent?.streamId === row.streamId ? recent.at : undefined;
          const record = records.get(row.streamId);
          const event = upcoming.get(channel?.tvgId ?? '');
          const reason: SoakReason =
            promotedAt && promotedAt > (lastSoakAt ?? 0)
              ? 'Recently promoted primary'
              : row.slot === 0 && record && (record.breaks > 0 || record.stalls > 0)
                ? 'Reliability problems on primary'
                : row.slot === 0 && channel?.streams.length === 1
                  ? 'Primary without a backup'
                  : row.slot <= 1 && event !== undefined && event - now <= 2 * 60 * 60_000
                    ? 'Upcoming live event'
                    : row.slot === 1
                      ? 'First backup'
                      : 'Routine coverage';
          const previous = candidates.get(row.streamId);
          if (
            previous?.reason &&
            SOAK_REASONS.indexOf(previous.reason) <= SOAK_REASONS.indexOf(reason)
          ) {
            continue;
          }
          candidates.set(row.streamId, { ...row, lastSoakAt, promotedAt, reason });
        }
        const fitting = [...candidates.values()].filter(
          (row) =>
            budgetMs >= (row.slot === 0 ? soakSeconds : screeningSeconds) * 1_000 + cooldownMs,
        );
        const planned = planSoaks({
          candidates: fitting,
          records,
          maxPerChannel: maxDepth,
          maxAgeMs: Math.max(0, config.PODIUM_SOAK_MAX_AGE_MS),
          now,
          // The per-lane cut decides what runs; a global cap can fill with
          // one provider's streams and leave the other lanes empty.
          limit: fitting.length,
        });
        for (const id of planned) {
          const candidate = candidates.get(id)!;
          const gate = soakGate.channel(candidate.channelId);
          if ('reason' in gate) continue;
          contexts.set(id, gate);
          plannedSoakChannels.set(id, candidate.channelId);
          plannedReasons.set(id, candidate.reason!);
        }
        wanted.push(...planned);
        for (const id of planned) {
          if (candidates.get(id)!.slot > 0) screening.add(id);
        }
      } catch (error) {
        // The sweep is the optional half. A catalogue or ledger that cannot be
        // read leaves the requested soaks to run on their own.
        log(`soak sweep could not plan: ${errorText(error)}`);
      }
    }
    if (!generous && targeted.size > 0) {
      budgetMs = Math.max(
        budgetMs,
        oneRoundBudgetMs(TARGETED_SOAK_SECONDS, []) + cooldownMs + staggerMs,
      );
    }
    if (wanted.length === 0 && targeted.size === 0) {
      publishRecoveryWakes();
      saveBaseline();
      return none;
    }

    const regular = wanted.map((streamId) => ({ streamId, target: undefined }));
    const afterReports = wanted.findIndex((id) => requestFor.get(id)?.source !== 'diagnostic');
    const urgentTarget = [...targeted.values()].some(
      ({ end }) => end <= phaseStart.getTime() + 2 * targetedMs,
    );
    // Preserve the single-slot routine turn unless a target is about to expire.
    const index =
      afterReports < 0
        ? wanted.length
        : afterReports +
          Number(
            capacity === 1 &&
              !urgentTarget &&
              plannedReasons.get(wanted[afterReports]!) === 'Routine coverage',
          );
    const schedule = [
      ...regular.slice(0, index),
      ...[...targeted].map(([streamId, target]) => ({ streamId, target })),
      ...regular.slice(index),
    ];

    // Per stream, because a row may carry its own length: a baseline run of a
    // whole catalogue at sixty seconds and a routine three-minute soak can sit
    // in the queue together.
    const secondsFor = new Map<number, number>();
    for (const row of requested) {
      if (row.seconds && row.seconds > 0) secondsFor.set(row.streamId, Math.max(10, row.seconds));
    }
    for (const id of screening) secondsFor.set(id, screeningSeconds);

    const deadline = (windowOpen ? phaseStart.getTime() : Date.now()) + budgetMs;

    // The same variant machinery the probe jobs use, so a soak occupies the
    // login it would really have occupied and an Xtream account's URL is
    // rewritten the way playback rewrites it.
    const drawSeq = new Map<number, number>();
    const providerQuotas = new Map<number, number>();
    for (const [lane, quota] of quotas) {
      const providerId = Number(lane.split(':')[0]);
      providerQuotas.set(providerId, (providerQuotas.get(providerId) ?? 0) + quota);
    }
    const seen = new Set<number>();
    let reservedMs = 0;
    const activeTargets = new Map<number, Target>();
    const serialJobs = new Set<ProbeJob>();
    const jobs: ProbeJob[] = [];
    for (const { streamId, target } of schedule) {
      if (seen.has(streamId)) continue;
      const queuedRequest = requestFor.get(streamId);
      const request =
        target &&
        (contexts.get(streamId)?.content !== target.content ||
          (secondsFor.get(streamId) ?? soakSeconds) > TARGETED_SOAK_SECONDS)
          ? undefined
          : queuedRequest;
      const work = soakWork(target?.reason ?? '', request?.reportedLoop);
      baseline.add(work, 'eligible');
      if (jobs.length === capacity) {
        baseline.blocked(work, 'capacity');
        continue;
      }
      const stream = streamById.get(streamId);
      const logins = stream ? loginsByProvider.get(stream.providerId) : undefined;
      if (!stream || !logins) {
        baseline.blocked(work, 'provider');
        continue;
      }
      const reportedLoop = request?.reportedLoop;
      const serial = Boolean(target || reportedLoop);
      const duration =
        (target ? TARGETED_SOAK_SECONDS : (secondsFor.get(streamId) ?? soakSeconds)) * 1_000 +
        cooldownMs +
        staggerMs;
      const requestEnd = contexts.get(streamId)?.end ?? Infinity;
      const contextEnd = target
        ? Math.min(target.end, request ? requestEnd : Infinity)
        : requestEnd;
      const now = Date.now();
      if (now + duration > Math.min(deadline, contextEnd)) {
        baseline.blocked(work, 'deadline');
        continue;
      }
      if (serial && now + reservedMs + duration > contextEnd) {
        baseline.blocked(work, 'deadline');
        continue;
      }
      if (serial && now + reservedMs + duration > deadline) {
        baseline.blocked(work, 'sampler_reserved');
        continue;
      }
      const providerQuota = providerQuotas.get(stream.providerId) ?? 0;
      if (!providerQuota) {
        baseline.blocked(work, 'lane_quota');
        continue;
      }
      const menu =
        logins.length > 0
          ? buildVariants(stream.url, logins)
          : [{ variantId: POOLED_VARIANT, profileId: 0, url: stream.url }];
      const seq = drawSeq.get(stream.providerId) ?? 0;
      drawSeq.set(stream.providerId, seq + 1);
      let variant = drawVariant(menu, stream.providerId, gentle, seq);
      if (!quotas.get(laneKey(stream.providerId, variant.profileId))) {
        variant = drawVariant(menu, stream.providerId, quotas, seq);
      }
      const lane = laneKey(stream.providerId, variant.profileId);
      const remaining = quotas.get(lane) ?? 0;
      if (!remaining) {
        baseline.blocked(work, 'lane_quota');
        continue;
      }
      quotas.set(lane, remaining - 1);
      providerQuotas.set(stream.providerId, providerQuota - 1);
      seen.add(streamId);
      if (target) {
        activeTargets.set(streamId, { ...target, end: contextEnd });
        secondsFor.set(streamId, TARGETED_SOAK_SECONDS);
        if (!request) requestFor.delete(streamId);
      }
      const job = {
        streamId,
        channelId: 0,
        url: probeTargetUrl(variant, stream.streamHash, proxyBase),
        providerId: stream.providerId,
        profileId: variant.profileId,
        stepOrder: 0,
      };
      jobs.push(job);
      if (serial) {
        reservedMs += duration;
        serialJobs.add(job);
      }
    }
    if (targeted.size > activeTargets.size) {
      deferVideo(
        'Targeted video checks deferred: waiting for soak time, the video sampler or provider capacity.',
      );
    }

    if (jobs.length === 0) {
      publishRecoveryWakes();
      saveBaseline();
      return none;
    }

    let cachedVideo: ReturnType<Store['verdicts']> = new Map();
    try {
      cachedVideo = store.verdicts(
        jobs.map((job) => job.streamId),
        streamById,
      );
    } catch {
      // Visual sampling is optional when the probe cache is unavailable.
    }
    const exemptGroups = new Set(
      config.PODIUM_SOAK_AUDIO_EXEMPT_GROUP_IDS.split(',')
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    );
    const exemptAudio = new Set<number>();
    const expectedAudio = new Set<number>();
    for (const channel of context.channels ?? []) {
      const streams =
        channel.groupId !== null && exemptGroups.has(channel.groupId) ? exemptAudio : expectedAudio;
      for (const id of channel.streams) streams.add(id);
    }
    let reservedVideoChecks = serialJobs.size;
    let spent = 0;
    let drops = 0;
    let videoObserved = false;
    const soakVideo = { checked: 0, suspected: 0, incomplete: 0 };

    /**
     * The lane bars, built from the soak jobs rather than the probe run's.
     *
     * Its own snapshot rather than reusing the pass's `laneSnapshot`: that one
     * counts probes, so reusing it would draw soak names into bars whose totals
     * describe different work. The shape is identical, so the progress view
     * needs no second renderer.
     *
     * These are the useful part of watching a soak. Its wall clock is set by
     * the narrowest provider rather than by the total -- accounts soak in
     * parallel, so one login with a few hundred streams behind it paces the
     * whole run however idle the others are -- and the bars are where that
     * shows.
     */
    const soakQueued = new Map<string, number>();
    const soakDone = new Map<string, number>();
    const soakCurrent = new Map<string, Map<number, string>>();
    for (const job of jobs) {
      const key = laneKey(job.providerId, job.profileId);
      soakQueued.set(key, (soakQueued.get(key) ?? 0) + 1);
    }
    const soakLanes = (): Progress['lanes'] => {
      const rows = new Map<number, Progress['lanes'][number]>();
      for (const [key, queuedOnLane] of soakQueued) {
        const pid = Number(key.split(':')[0]);
        if (!Number.isFinite(pid)) continue;
        const row = rows.get(pid) ?? {
          id: pid,
          name: providerNames.get(pid) ?? String(pid),
          limit: 0,
          done: 0,
          dead: 0,
          failed: 0,
          queued: 0,
          current: [] as string[],
        };
        row.limit += gentle.get(key) ?? 0;
        row.queued += queuedOnLane;
        row.done += soakDone.get(key) ?? 0;
        row.current.push(...(soakCurrent.get(key)?.values() ?? []));
        rows.set(pid, row);
      }
      return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
    };

    const label = windowOpen ? ' (inside the soak window)' : urgent ? ' (baseline run)' : '';
    log(`soaking ${jobs.length} stream(s)${label}`);
    this.emit({
      phase: 'soaking',
      soaked: 0,
      soakTotal: jobs.length,
      soakDrops: 0,
      soakVideo: { ...soakVideo },
      lanes: soakLanes(),
      message: `holding ${jobs.length} stream(s) open${label}`,
    });

    // Its own watcher, because the probe run's was cleared when it finished
    // and this phase is the longest thing a pass does -- up to
    // SOAK_WINDOW_BUDGET_MS. Without one the single least interruptible piece
    // of work here would be the only piece nobody was watching over, which is
    // exactly backwards: a viewer arriving during a half-hour sweep would find
    // every lane occupied until it chose to finish.
    const watcher = this.watchForViewers(
      context.client,
      abort,
      log,
      context.uuidMap,
      context.guard,
    );
    const pending = new Set(jobs.map((job) => job.streamId));
    try {
      await runLanes<SoakResult>(jobs, {
        limits: gentle,
        abort,
        maxConcurrent: config.PODIUM_MAX_CONCURRENT_PROBES,
        staggerMs,
        serialJobs,
        log,
        probe: async (job) => {
          pending.delete(job.streamId);
          try {
            const skipped: SoakResult = {
              legs: [],
              heldMs: 0,
              drops: 0,
              failedDials: 0,
              unreachable: false,
              stopped: true,
            };
            // An account that has been closing soaks as fast as Podium opens
            // them gets no more this pass. The request stays queued.
            const work = soakWork(
              activeTargets.get(job.streamId)?.reason ?? '',
              requestFor.get(job.streamId)?.reportedLoop,
            );
            if (kicks.tripped(job.providerId)) {
              baseline.blocked(work, 'provider');
              return skipped;
            }

            // Re-checked per job rather than only up front: the queue was sized
            // against an estimate, and a soak that would cross the deadline is
            // better skipped than truncated into a leg that reads as a drop. The
            // rest before dialling is part of what has to fit.
            const jobSeconds = secondsFor.get(job.streamId) ?? soakSeconds;
            const request = requestFor.get(job.streamId);
            const target = activeTargets.get(job.streamId);
            const selected = target ?? contexts.get(job.streamId);
            const jobDeadline = Math.min(deadline, selected?.end ?? Infinity);
            const reason =
              target?.reason ??
              (request?.reportedLoop
                ? 'Targeted video diagnostic'
                : request?.source === 'viewer_failure'
                  ? 'Dispatcharr viewer failure'
                  : request?.source === 'diagnostic'
                    ? 'Playback problem report'
                    : request
                      ? 'Operator request'
                      : (plannedReasons.get(job.streamId) ?? 'Routine coverage'));
            const left = jobDeadline - Date.now();
            if (left < jobSeconds * 1_000 + cooldownMs) {
              baseline.blocked(work, 'deadline');
              return skipped;
            }

            // Rest before connecting. The slot this job holds was, moments ago,
            // either a probe or another soak, and a provider still counting that
            // closed connection would see this one as one too many. Resting
            // before rather than after also covers the first soak of a phase,
            // whose slot the probe lanes were using a second earlier.
            if (cooldownMs > 0) {
              const until = Date.now() + cooldownMs;
              while (Date.now() < until) {
                if (abort.aborted || kicks.tripped(job.providerId)) {
                  baseline.blocked(work, abort.aborted ? 'viewer_or_stop' : 'provider');
                  return skipped;
                }
                await new Promise((resolve) =>
                  setTimeout(resolve, Math.min(500, until - Date.now())),
                );
              }
            }
            if (abort.aborted || Date.now() + jobSeconds * 1_000 > jobDeadline) {
              baseline.blocked(work, abort.aborted ? 'viewer_or_stop' : 'deadline');
              return skipped;
            }
            const channelId =
              target?.channelId ?? request?.channelId ?? plannedSoakChannels.get(job.streamId);
            if (channelId != null) {
              if (store.isChannelPaused(channelId)) {
                noteSoakPause(channelId);
                return skipped;
              }
            } else {
              const pauses = store.channelPauses();
              if (pauses.size > 0) {
                const attachments = context.channels.filter((c) =>
                  c.streams.includes(job.streamId),
                );
                if (attachments.length > 0 && attachments.every((c) => pauses.has(c.id))) {
                  noteSoakPause(null);
                  return skipped;
                }
              }
            }

            if (target && process.availableMemory() < SOAK_VIDEO_MEMORY_RESERVE) {
              baseline.blocked(work, 'memory_pressure');
              return skipped;
            }
            if (request && !store.markSoakRunning(request, true)) return skipped;
            const laneId = laneKey(job.providerId, job.profileId);
            let inflight = soakCurrent.get(laneId);
            if (!inflight) {
              inflight = new Map();
              soakCurrent.set(laneId, inflight);
            }
            const name = streamById.get(job.streamId)?.name ?? `#${job.streamId}`;
            inflight.set(job.streamId, `${name} · ${reason} · ${jobSeconds}s`);
            this.emit({ lanes: soakLanes() });
            const verdict = cachedVideo.get(job.streamId);
            const audioExpected = !exemptAudio.has(job.streamId) || expectedAudio.has(job.streamId);
            const cachedProbe = verdict?.result;
            const preferredTrack = cachedProbe?.audioTracks?.findIndex(
              (track) =>
                track.language === cachedProbe.audioLanguage &&
                track.channels === cachedProbe.audioChannels,
            );
            const knownVideo = verdict?.alive && !verdict.audioOnly && verdict.result.height;
            const samplerReserved = reservedVideoChecks > 0 && !serialJobs.has(job);
            const stream = streamById.get(job.streamId);
            const result = await soakStream(job.url, {
              seconds: jobSeconds,
              userAgent: soakUserAgent(config),
              sampleVideo: knownVideo && !samplerReserved ? verdict.result : false,
              captureHoldingSample:
                Boolean(knownVideo && !samplerReserved) && store.needsHoldingSample(job.streamId),
              captureScreen: config.PODIUM_SOAK_SCREEN_REVIEW,
              // Audio and video take the same sampler slot in soakStream.
              audioTrack:
                audioExpected && !samplerReserved ? Math.max(0, preferredTrack ?? 0) : undefined,
              onSamplerFailure: (detail) => {
                log(`${name}: media sampling unavailable${detail ? `: ${detail}` : ''}`);
              },
              minGapMs: cooldownMs,
              onConnect: (at, retryAfter) => {
                kicks.opened(job.providerId, job.streamId, at);
                baseline.add(work, 'opens');
                if (retryAfter) {
                  baseline.add(work, 'reopens');
                  baseline.add(work, `reopens_after_${retryAfter}`);
                } else {
                  if (target?.followUp) {
                    try {
                      store.startSoakFollowUp(target.followUp.key, at);
                    } catch (error) {
                      log(`could not record soak follow-up start: ${errorText(error)}`);
                    }
                  }
                  baseline.add(work, 'attempted');
                  if (work === 'event' && target?.content)
                    baseline.programme(target.content, 'attempted');
                  baseline.delay(
                    work,
                    at - (target?.dueAt ?? request?.queuedAt ?? phaseStart.getTime()),
                  );
                }
              },
              onDisconnect: (heldMs) => baseline.add(work, 'connection_ms', heldMs),
              // Killed mid-connection rather than left to finish. runLanes stops
              // *dispatching* on an abort, which is right for a ten-second probe
              // and wrong for a three-minute soak: without this, a viewer
              // arriving would wait out every soak already in flight before
              // getting the connections back. An account that trips the kick
              // detector is let go of the same way.
              stop: () => abort.aborted || kicks.tripped(job.providerId),
            }).finally(() => {
              if (request) store.markSoakRunning(request, false);
            });
            baseline.add(work, 'failed_dials', result.failedDials);
            if (result.diagnostics?.accessDeniedStatus) baseline.add(work, 'access_denied');
            if (samplerReserved && knownVideo) {
              result.diagnostics = {
                ...result.diagnostics,
                videoCoverage: emptySoakVideoCoverage('sampler_reserved'),
              };
            }
            inflight.delete(job.streamId);

            const jobLegs: Leg[] = [];
            let recordedDrops = 0;
            let suspect = 0;
            for (const leg of result.legs) {
              // A failed dial served nothing, so it is neither clean watching
              // nor a break -- it is recorded in the result and the progress
              // line, and kept out of the ledger. Written as a leg it would be
              // charged as a drop, which is how one refused reconnect after
              // another turned a single failure into four.
              if (leg.failedDial) continue;
              // A drop landing just as another soak on the same account
              // connected is the account making room, not the stream failing.
              // Recording it would charge the stream for Podium's own crowding.
              if (
                leg.dropped &&
                kicks.isSuspect(job.providerId, job.streamId, leg.startedAt + leg.heldMs)
              ) {
                suspect += 1;
                if (kicks.noteSuspect(job.providerId) && !warned.has(job.providerId)) {
                  warned.add(job.providerId);
                  const account = providerNames.get(job.providerId) ?? `#${job.providerId}`;
                  log(
                    `${account}: soaks are being closed as fast as new ones open -- stopped ` +
                      'soaking this account for this pass. Its connection limit may be lower ' +
                      'than Dispatcharr has it, or the provider counts closed connections for ' +
                      'longer than PODIUM_SOAK_COOLDOWN_MS.',
                  );
                  this.emit({
                    message:
                      `${account}: soaks were being cut off by the provider -- ` +
                      'stopped soaking this account for this pass',
                  });
                }
                continue;
              }
              if (leg.dropped) recordedDrops += 1;
              jobLegs.push({
                channelKey: `soak:${job.streamId}`,
                channelId: null,
                streamId: job.streamId,
                // The leg's own start, not a running sum of durations: there are
                // backoff waits between legs now, and a summed cursor would
                // place every later leg too early.
                startedAt: leg.startedAt,
                endedAt: leg.startedAt + leg.heldMs,
                watchedMs: leg.heldMs,
                stalledMs: 0,
                stalls: 0,
                // A soak that ran its budget out is this process stopping the
                // watching, which is charged to nobody -- the same reading a
                // viewer switching off gets.
                ended: leg.dropped ? 'dropped' : 'gone',
              });
            }

            // A soak that was cut off by its own account even once is not a
            // measurement of the stream, clean legs included: for some of it the
            // connection was living on borrowed room. Nothing is written and the
            // request stays queued for a quieter pass. Waiting for the account to
            // trip before doing this spent the first few such soaks with nothing
            // recorded -- marked done, unmeasured.
            if (suspect > 0 || kicks.tripped(job.providerId)) {
              baseline.blocked(work, 'provider');
              this.emit({
                lanes: soakLanes(),
                message: `${name}: cut off by its account, left in the queue`,
              });
              return { ...result, stopped: true };
            }

            // The aggregate counts the same drops the ledger records: legs this
            // soak ended as dropped, after the failed-dial and account-crowding
            // filters above. Without it, a review comparing phase counts with
            // the wall-clock ledger has to reconstruct drops from legs.
            baseline.add(work, 'drops', recordedDrops);
            const observedChannel =
              target?.channelId ?? request?.channelId ?? plannedSoakChannels.get(job.streamId);
            if (
              !result.stopped &&
              observedChannel &&
              (result.heldMs > 0 || result.failedDials > 0)
            ) {
              const proxied = Boolean(proxyBase && stream?.streamHash?.trim());
              this.noteProviderObservation(
                contentSource,
                {
                  providerId: job.providerId,
                  profileId: proxied ? 0 : job.profileId,
                  route: proxied ? 'proxy_soak' : 'direct_soak',
                  streamId: job.streamId,
                  channelId: observedChannel,
                  at: Date.now(),
                  outcome:
                    result.heldMs > 0
                      ? 'playable'
                      : result.diagnostics?.accessDeniedStatus
                        ? 'access_denied'
                        : providerFailure(result.legs.at(-1)?.error ?? ''),
                },
                log,
              );
            }

            const adequate = baseline.result(work, result);
            if (adequate && work === 'event' && target?.content)
              baseline.programme(target.content, 'adequate');
            drops += recordedDrops;
            // Written the moment this soak lands, not at the end of the phase.
            // A phase can run for half an hour, and batching the writes meant a
            // restart -- a deploy, say -- threw away every result it had
            // gathered, and put every one of those streams back to be soaked
            // again. Now a restart loses only what was still in flight.
            const spend = !result.stopped;
            try {
              if (
                (!target || request) &&
                request?.source !== 'diagnostic' &&
                request?.source !== 'viewer_failure'
              ) {
                store.recordLegs(
                  screening.has(job.streamId)
                    ? jobLegs.filter((leg) => leg.ended === 'dropped')
                    : jobLegs,
                );
              }
              if (spend) {
                // A soak that was denied the video sampler must not spend a
                // request that answers a viewer report: the verdict would
                // close the report without ever having watched. sampler_busy
                // covers both a serial reported-loop lane held by another
                // soak's sampler and an ordinary leg that lost the sampler to
                // a concurrent soak; sampler_reserved covers a row planned
                // while a serial lane held it. Either way the row stays
                // queued to run again once it can have the sampler. The same
                // holds when the sampler was never configured at all -- no
                // cached verdict to set it up from: a stream that still
                // served media would close the viewer's complaint on audio
                // alone. But only while the silence about video is still an
                // open question. An audio-only verdict has answered it: video
                // will never be sampled on that stream, the audio soak is its
                // complete evidence, and holding would re-soak the row every
                // pass forever on the serial lane. A parsed dead verdict
                // answers it the same way on an unclassified channel, whose
                // probes can never carry the audio-only flag. Served media is
                // what separates an open question from the dead address,
                // whose failed dial is an honest answer and still spends.
                const servedMedia =
                  (result.diagnostics?.audio?.observedSeconds ?? 0) > 0 ||
                  (result.diagnostics?.progress?.observedMs ?? 0) > 0;
                // An unclassified channel can never carry an audio-only
                // verdict: the flag is the assumption a probe ran under, and
                // a video-less stream probed video-strict parses as plain
                // dead -- parsePayload short-circuits to DEAD, zeroing even
                // the audio fields. A dead verdict with no error is that
                // completed parse -- ffprobe ran to the end, looked for
                // video, and found none -- the same answer an audio-only
                // verdict carries, so it ends the hold too. A dead verdict
                // with an error is a probe that never spoke (refused, timed
                // out) and leaves the question open -- but a timeout is not
                // a probe that never spoke so much as one whose ceiling the
                // soak outlasts: the diagnostic watched longer than the
                // probe was given, and every re-probe hits the same ceiling,
                // so that question never reopens. Its hold is capped at one
                // backed-off dead TTL, past which the probe has had every
                // chance to rewrite the verdict.
                const probeFoundNoVideo =
                  verdict !== undefined && !verdict.alive && verdict.result.error === '';
                const screen = result.contentObservation?.screenCapture;
                const screenChannel = screen
                  ? context.channels.find((channel) =>
                      channelId != null
                        ? channel.id === channelId
                        : channel.streams.includes(job.streamId),
                    )
                  : undefined;
                const programme = screenProgrammes?.get(screenChannel?.tvgId ?? '');
                store.finishSoak(
                  job.streamId,
                  {
                    ...result,
                    drops: recordedDrops,
                    diagnostics: {
                      ...result.diagnostics,
                      contentContext: selected?.content ?? null,
                      selection: { reason, scheduledSeconds: jobSeconds },
                    },
                  },
                  (request?.reportedLoop || request?.pendingReport) &&
                    (result.diagnostics?.videoCoverage?.reason === 'sampler_busy' ||
                      result.diagnostics?.videoCoverage?.reason === 'sampler_reserved' ||
                      (!knownVideo &&
                        servedMedia &&
                        !verdict?.audioOnly &&
                        !probeFoundNoVideo &&
                        Date.now() - (request?.queuedAt ?? 0) < config.PODIUM_DEAD_TTL_MAX_MS))
                    ? undefined
                    : request,
                  stream?.streamHash,
                  {
                    contentSource,
                    followUp: target?.followUp,
                    contentScope: stream && contentScope(stream, selected?.content ?? null),
                    screenSource: screen && {
                      channel: screenChannel?.name ?? null,
                      programme:
                        programme && screen.capturedAt < programme.end.getTime()
                          ? programme.title
                          : null,
                      stream: name,
                      provider: providerNames.get(job.providerId) ?? `#${job.providerId}`,
                    },
                    reportMatches: (channelId) => {
                      const gate = soakGate.channel(channelId);
                      return !('reason' in gate) && gate.content === (selected?.content ?? null);
                    },
                  },
                );
                if (reason === RECOVERY_SOAK_REASON) {
                  // The saved attempt starts the retry cooldown, even if the
                  // sampler produced no observation. Keep other streams' wakes.
                  recoveryWakes.set(job.streamId, Date.now() + SOAK_CONTENT_RETRY_MS);
                }
                if (stream?.streamHash && result.contentObservation?.candidates.loop) {
                  const programme = selected?.content ?? null;
                  const next = loopRecurrenceDue(
                    store.soakLoopHistory(
                      contentSource,
                      job.streamId,
                      stream.streamHash,
                      programme,
                    ),
                    result.contentObservation.id,
                  );
                  if (
                    next !== undefined &&
                    (programme === null || windowOpen || config.PODIUM_SOAK_EVENT_CHECKS)
                  ) {
                    recoveryWakes.set(job.streamId, next);
                  }
                }
                if (result.contentObservation) videoObserved = true;
              }
            } catch (error) {
              log(`could not record the soak of ${name}: ${errorText(error)}`);
            }
            if (result.stopped) {
              // A viewer arrived and the soak was cut short. Whatever legs had
              // already finished are genuine and are kept above, but the request
              // is *not* spent: it was never measured, and marking it done is how
              // a stream used to vanish from the queue unmeasured the moment
              // somebody turned the television on. It runs again on a later pass.
              this.emit({
                lanes: soakLanes(),
                message: `${name}: stopped for a viewer, left in the queue`,
              });
              return result;
            }
            // Spent whatever it found, including nothing: a stream that would not
            // connect has said what it had to say, and leaving the request would
            // have the sweep redial the same dead address every night.
            spent += 1;
            soakDone.set(laneId, (soakDone.get(laneId) ?? 0) + 1);
            const reported: SoakResult = { ...result, drops: recordedDrops };
            const coverage = result.diagnostics?.videoCoverage;
            if (result.diagnostics?.visual && coverage?.usableFrames) soakVideo.suspected += 1;
            else if (coverage && !coverage.reason) soakVideo.checked += 1;
            else soakVideo.incomplete += 1;
            this.emit({
              soaked: spent,
              soakDrops: drops,
              soakVideo: { ...soakVideo },
              lanes: soakLanes(),
              // Named rather than only counted: on a run measured in hours, the
              // question somebody actually has is "what is it doing right now".
              message: `${name} (${reason}, ${jobSeconds}s planned): ${describeSoak(reported)}`,
            });
            return result;
          } finally {
            if (serialJobs.has(job)) reservedVideoChecks -= 1;
          }
        },
        onChannelComplete: async () => {
          // Soaks are per stream; there is no channel to settle.
        },
      });
    } finally {
      clearInterval(watcher);
      for (const id of pending) {
        baseline.blocked(
          soakWork(activeTargets.get(id)?.reason ?? '', requestFor.get(id)?.reportedLoop),
          'viewer_or_stop',
        );
      }
      saveBaseline();
      publishRecoveryWakes();
    }

    if (spent > 0) {
      log(
        `soaked ${spent} stream(s), ${drops} drop(s) recorded; video: ${soakVideo.checked} no repeat observed, ${soakVideo.suspected} suspected, ${soakVideo.incomplete} incomplete or unknown`,
      );
    }
    return { soaked: spent, drops, videoObserved };
  }

  private noteProviderObservation(
    source: string,
    row: ProviderObservation,
    log: (message: string) => void,
  ): void {
    try {
      this.deps.store.recordProviderObservation(source, row);
    } catch (error) {
      log(`could not record provider observation: ${errorText(error)}`);
    }
  }

  private summarizeSoakQueue(
    gate: ReturnType<typeof soakEligibility>,
    inventory: ReturnType<typeof soakInventory>,
    retired: number,
    counters: { nextEligibleAt: number | null },
  ): number {
    try {
      const config = this.deps.config();
      const windowOpen = soakWindowOpen(config.PODIUM_SOAK_WINDOW);
      const rows = this.deps.store.pendingSoaks(SOAK_QUEUE_SCAN);
      const holds: NonNullable<Progress['soakHolds']>['requests'] = [];
      let held = 0;
      const now = Date.now();
      for (const row of rows) {
        const unavailable = inventory(row);
        const outsideWindow =
          !windowOpen && (row.source === 'sweep' || row.source === 'viewer_failure');
        const verdict = unavailable
          ? { reason: unavailable.reason, retryAt: null }
          : outsideWindow
            ? { reason: 'outside the soak window', retryAt: null }
            : gate.request(row);
        if (!('reason' in verdict)) continue;
        held += 1;
        const retryAt = verdict.retryAt !== null && verdict.retryAt > now ? verdict.retryAt : null;
        if (holds.length < 20)
          holds.push({ streamId: row.streamId, reason: verdict.reason, retryAt });
        if (retryAt !== null) {
          counters.nextEligibleAt = Math.min(counters.nextEligibleAt ?? Infinity, retryAt);
        }
      }
      this.emit({
        soakHolds: { total: held, requests: holds, runnable: rows.length - held, retired },
      });
      return rows.length - held;
    } catch {
      return 0;
    }
  }

  /**
   * What the passive ledger has on every stream it has seen play.
   *
   * Swallows a read failure and returns an empty map, which is not the usual
   * bargain here but is the right one for this input. Every other thing a pass
   * reads is something it cannot rank without; this is a penalty term, and an
   * empty map scores every stream full marks on it -- the exact behaviour of an
   * install that has the feature switched off. So a ledger that cannot be read
   * degrades to "no evidence against anybody" rather than stopping a pass or,
   * worse, reordering channels on a partial read.
   */
  private stabilityRecords(): Map<number, StabilityRecord> {
    try {
      return this.deps.store.stabilityRecords();
    } catch (error) {
      this.deps.log?.(`stability ledger unreadable, ranking without it: ${errorText(error)}`);
      return new Map();
    }
  }

  private async reorderCachedOnly(
    client: DispatcharrClient,
    planned: PlannedChannel[],
    counters: {
      reordered: number;
      unchanged: number;
      assigned: number;
      removed: number;
      measured: number;
      nextEligibleAt?: number | null;
    },
    strategy: RankStrategy,
    /** The pass's one stability read, shared rather than queried again. */
    stability: Map<number, StabilityRecord>,
    byId: Map<number, Stream>,
    providerNames: Map<number, string>,
    removal?: DeadRemoval,
    groupNames?: Map<number, string>,
  ): Promise<void> {
    const log = this.deps.log ?? (() => {});
    for (const entry of planned) {
      const { channel, hits, fresh, cacheComplete, audioOnly, measureOnly } = entry;
      if (!cacheComplete) continue;
      if (measureOnly) {
        counters.measured += 1;
        continue;
      }
      const channelStrategy = withChannelRanking(strategy, entry);
      const entries: RankEntry[] = [];
      for (const [streamId, stepOrder] of hits) {
        const verdicts = fresh.get(streamId);
        if (!verdicts) continue;
        const best = pickBestVariant(
          [...verdicts].map(([variantId, result]) => ({ variantId, result })),
          channelStrategy.weights,
          audioOnly,
        );
        if (!best) continue;
        const at = entry.measurementTimes?.get(best);
        entries.push({
          streamId,
          stepOrder,
          providerId: byId.get(streamId)?.providerId ?? 0,
          result: best,
          stability: stability.get(streamId),
          ...(at === undefined ? {} : { measurement: { at, fresh: false } }),
        });
      }
      if (entries.length === 0) continue;
      await this.reorder(
        client,
        channel.id,
        entries,
        counters,
        log,
        channel.streams,
        channelStrategy,
        {
          channelName: channel.name,
          byId,
          providerNames,
          audioOnly,
          retentionRules: entry.retentionRules,
          removal,
          channel,
          groupName: groupNames?.get(channel.groupId ?? -1),
        },
      );
    }
  }

  private async reorder(
    client: DispatcharrClient,
    channelId: number,
    entries: RankEntry[],
    counters: {
      reordered: number;
      unchanged: number;
      assigned: number;
      removed: number;
      nextEligibleAt?: number | null;
    },
    log: (m: string) => void,
    assigned: number[] = [],
    strategy: RankStrategy,
    snapshot: {
      channelName: string;
      byId: Map<number, Stream>;
      providerNames: Map<number, string>;
      audioOnly?: boolean;
      retentionRules?: string;
      channel?: Channel;
      groupName?: string;
      /** Absent when PODIUM_REMOVE_DEAD_AFTER_CHECKS is off, which is the default. */
      removal?: DeadRemoval;
    },
  ): Promise<void> {
    if (entries.length === 0) return;
    const config = this.deps.config();
    const store = this.deps.store;
    if (store.isChannelPaused(channelId)) return;
    const priorOrder =
      snapshot.channel &&
      store.latestReorderForChannel(
        channelId,
        reorderChannelKey(config.DISPATCHARR_URL, snapshot.channel.uuid),
      );
    const previousContent =
      priorOrder?.cause?.kind === 'content' &&
      !priorOrder.cause.resolved &&
      priorOrder.restoredAt === null &&
      sameOrder(priorOrder.after, assigned);
    const needsContentRead =
      snapshot.channel &&
      (previousContent ||
        (config.PODIUM_DEMOTE_CONTENT_FAULTS &&
          [...store.soakResults(assigned, snapshot.byId).values()].some(
            ({ contentHealth }) =>
              contentHealth?.state === 'confirmed' || contentHealth?.state === 'recovering',
          )));
    const retentionConfig = strategy.primaryRetention;
    const retentionEnabled = retentionConfig?.enabled === true;
    const ranking =
      strategy.failover?.slots || retentionEnabled || needsContentRead
        ? explainRanking(entries, strategy, snapshot.audioOnly)
        : undefined;
    const ranked = ranking
      ? ranking.candidates.map((candidate) => candidate.streamId)
      : rank(entries, strategy, snapshot.audioOnly);
    // What this pass would be willing to put on the channel: matched, probed,
    // and good enough to watch. A dead or black candidate is still ranked --
    // it has to be, or it could never sink past the streams above it -- but
    // assigning one would add a source nobody can play, so eligibility is
    // decided here, on the verdicts, rather than inside composeOrder.
    let assign = config.PODIUM_AUTO_ASSIGN
      ? rankAssignment(
          config,
          entries,
          strategy,
          snapshot.audioOnly,
          this.deps.store.assignBlocks(channelId),
        )
      : undefined;
    // What removal is not allowed to take. Computed per candidate order,
    // because the live re-read below may carry streams the pass-start snapshot
    // did not -- but the unclaimed clock is advanced exactly once, off the
    // pass-start order, so re-reading a channel cannot restart anyone's grace
    // period or hand out a second one.
    //
    // The clock is only touched when removal is actually on: an install that
    // never removes has no use for it and should not pay to keep it written.
    const removeUnmatched = config.PODIUM_REMOVE_UNMATCHED;
    const graceMs = Math.max(0, config.PODIUM_REMOVE_UNMATCHED_AFTER_MS);
    const now = Date.now();
    let unmatchedSince = new Map<number, number>();
    if (removeUnmatched && graceMs > 0) {
      unmatchedSince = this.deps.store.markUnmatched(
        channelId,
        unclaimedStreams(assigned, ranked, snapshot.byId),
        now,
      );
    }
    const holdBack = (order: number[]): Set<number> =>
      removeUnmatched
        ? protectedFromRemoval(order, ranked, snapshot.byId, unmatchedSince, now, graceMs)
        : new Set<number>();

    // Only streams already on the channel may move, unless auto-assign is on:
    // a match the channel does not carry is otherwise a ranking candidate, not
    // an assignment. Strays are kept after the ranked ones unless asked to drop
    // them. See composeOrder.
    //
    // Streams dead for PODIUM_REMOVE_DEAD_AFTER_CHECKS checks running come off
    // afterwards, on the composed order rather than on `assigned`: the same
    // list the write is about, already in rank order.
    const composed = composeOrder(ranked, assigned, removeUnmatched, assign, holdBack(assigned));
    // Read here, not at pass start, and only when removal is on: a snapshot
    // taken before this pass's probes ran still condemns a stream that has
    // since come back, and still spares one that reached the threshold while
    // the pass was working. `Store.deadStreaks` has the full reasoning.
    const streaksFor = (ids: number[]): Map<number, number> =>
      snapshot.removal ? this.deps.store.deadStreaks(ids) : new Map();
    // The verdicts this pass actually ranked on, as a second and independent
    // reason to keep a stream: whatever the cache says, a stream that answered
    // this pass is not one to take off a channel.
    const aliveNow = new Set(
      entries.filter((e) => verdictStatus(e.result) !== 'dead').map((e) => e.streamId),
    );
    const dropped = dropDeadStreams(
      composed,
      snapshot.byId,
      snapshot.removal,
      streaksFor(composed),
      aliveNow,
    );
    const policyKey = retentionEnabled
      ? primaryPolicyKey(snapshot.retentionRules ?? '', strategy, snapshot.audioOnly)
      : '';
    const prior = retentionEnabled ? this.deps.store.primaryState(channelId) : null;
    let savedPrimary = prior;
    const primaryFor = (order: number[], baseline: number[]) =>
      planPrimary(order, baseline, ranking, strategy, entries, policyKey, prior);
    // Reconcile policy and confirmation changes with the live order. A new
    // timestamp alone does not advance the streak or justify a live read.
    const stateChanged = (state: PrimaryState | null) =>
      state?.policyKey !== prior?.policyKey ||
      state?.settingsKey !== prior?.settingsKey ||
      state?.incumbent !== prior?.incumbent ||
      state?.challenger !== prior?.challenger ||
      state?.count !== prior?.count;
    const savePrimary = (state: PrimaryState | null) => {
      if (retentionEnabled && JSON.stringify(state) !== JSON.stringify(savedPrimary)) {
        this.deps.store.savePrimaryState(channelId, state);
        savedPrimary = state;
      }
    };
    let primary = primaryFor(dropped.order, assigned);
    let failover = diversifyBackups(primary.order, ranking, strategy, snapshot.audioOnly);
    const ordered = failover.order;
    let deadDropped = dropped.dropped;

    // Dispatcharr already serves exactly this order, so the PATCH would write
    // the row it just read back. On a settled install every verdict is a cache
    // hit and every channel ranks the same way it did a minute ago, which made
    // this 420 pointless writes a minute -- and made "420 reordered" the
    // headline on every pass, drowning out the ones that changed something.
    if (
      !needsContentRead &&
      sameOrder(ordered, assigned) &&
      (config.PODIUM_DRY_RUN || !stateChanged(primary.state))
    ) {
      counters.unchanged += 1;
      return;
    }

    // Named rather than counted, because "assigned 3" tells you nothing about
    // whether the alias picked the right three.
    const describe = (ids: number[]): string =>
      ids
        .map(
          (id) =>
            `${id}[${snapshot.providerNames.get(snapshot.byId.get(id)?.providerId ?? -1) ?? '?'}]`,
        )
        .join(', ');
    const additions = (baseline: number[], order: number[]): number[] => {
      const before = new Set(baseline);
      return order.filter((id) => !before.has(id));
    };
    // What the per-provider prune took -- see `prunedByProvider`, which both
    // names the removal here and feeds the check's echo to an apply.
    const prunedPerProvider = (baseline: number[], order: number[]): number[] =>
      prunedByProvider(baseline, order, ranked, assign?.eligible);

    const logDryRun = (order: number[], baseline: number[], decision?: ContentOrderDecision) => {
      // Auto-assign's rehearsal: turning it on with dry run still set is the
      // only way to see what it would put on a channel before it does, so the
      // preview has to name the additions and not just print the new order.
      const would = additions(baseline, order);
      const wouldPrune = prunedPerProvider(baseline, order);
      const wouldDrop = deadDropped.filter((id) => baseline.includes(id));
      log(
        `[dry-run] channel ${channelId} (${snapshot.channelName}) -> ${order.join(',')}` +
          (decision ? ` (${describeContentOrder(decision, (id) => describe([id]))})` : '') +
          (would.length > 0 ? ` (would assign ${would.length}: ${describe(would)})` : '') +
          (wouldPrune.length > 0
            ? ` (would remove ${wouldPrune.length} over the per-provider cap: ${describe(wouldPrune)})`
            : '') +
          (wouldDrop.length > 0
            ? ` (would remove ${wouldDrop.length} long-dead: ${describe(wouldDrop)})`
            : ''),
      );
    };
    if (config.PODIUM_DRY_RUN && !needsContentRead) {
      logDryRun(ordered, assigned);
      return;
    }
    let orderLock: ReturnType<Store['tryChannelOrderLock']> = null;
    try {
      orderLock = this.deps.store.tryChannelOrderLock(channelId);
      if (!orderLock || store.isChannelPaused(channelId)) return;
      // `ordered` was computed from the channel snapshot taken at pass start. A
      // long pass -- a provider lane pinned at its limit can run for hours --
      // means `assigned` may be stale by the time we write, and writing a stale
      // order would clobber anything Dispatcharr (its M3U refresh, or a person)
      // changed in between: re-add a removed stream, revert a reorder, drop an
      // addition. Re-fetch the one channel and recompute against its live order.
      // Without retention a failed read falls back to the pass-start order.
      // With retention we need the live incumbent before changing the order
      // or saving a confirmation.
      const live = await client.channel(channelId).catch(() => null);
      if (!live && (retentionEnabled || needsContentRead)) {
        log(
          `channel ${channelId} (${snapshot.channelName}): live order unavailable; skipping reorder and primary retention update`,
        );
        return;
      }
      // A manual removal can block an assignment between planning and taking
      // the order lock. Re-read the blocks inside the lock before composing.
      if (assign) {
        assign = rankAssignment(
          config,
          entries,
          strategy,
          snapshot.audioOnly,
          this.deps.store.assignBlocks(channelId),
        );
      }
      let writeOrder = ordered;
      let contentDecision: ContentOrderDecision | undefined;
      // What the write is actually measured against: the live array when we
      // managed to re-read it, the pass-start one when we did not.
      let baseline = assigned;
      if (live) {
        let content: ReturnType<typeof contentOrderPolicy> | undefined;
        if (needsContentRead) {
          if (
            live.uuid !== snapshot.channel?.uuid ||
            live.groupId !== snapshot.channel?.groupId ||
            live.tvgId !== snapshot.channel?.tvgId ||
            live.hidden_from_output ||
            live.isRadio !== snapshot.channel?.isRadio
          ) {
            return;
          }
          const ids = new Set(ranked);
          const inputs = await readContentOrderInputs(client, live, snapshot.byId, ids);
          // These ranks were built against the pass-start identities. If one
          // changed in flight, wait for the next pass to rank the replacement.
          const unverified = live.streams.filter((id) => ids.has(id) && !inputs.identities.has(id));
          if (unverified.length) {
            log(
              `channel ${channelId}: cannot verify live identity for stream(s) ${unverified.join(', ')}; skipping reorder`,
            );
            return;
          }
          const latest = await client.channel(channelId).catch(() => null);
          if (
            !latest ||
            latest.uuid !== live.uuid ||
            latest.groupId !== live.groupId ||
            latest.tvgId !== live.tvgId ||
            latest.isRadio !== live.isRadio ||
            latest.hidden_from_output ||
            !sameOrder(latest.streams, live.streams)
          )
            return;
          const { eligibility, matcher } = this.deps.rules.get();
          const policy = eligibility.policyFor(live.groupId, snapshot.groupName);
          const liveConfig = this.deps.config();
          if (
            policy.mode === NEVER ||
            policy.measureOnly ||
            (!assignmentIsRule(policy.mode) && !matcher.rules.has(channelId)) ||
            liveConfig.DISPATCHARR_URL !== config.DISPATCHARR_URL ||
            liveConfig.PODIUM_DRY_RUN !== config.PODIUM_DRY_RUN
          )
            return;
          const programmes = currentProgrammes(inputs.guide ?? []);
          if (
            !eligibility.allows(
              live.groupId,
              live.tvgId,
              programmes,
              new Date(),
              snapshot.groupName,
            ).allowed
          )
            return;
          content = contentOrderPolicy({
            ...inputs,
            source: config.DISPATCHARR_URL,
            channel: live,
            eligibility,
            groupName: snapshot.groupName,
            store,
            enabled: liveConfig.PODIUM_DEMOTE_CONTENT_FAULTS,
            now: Date.now(),
          });
        }
        const freshComposed = composeOrder(
          ranked,
          live.streams,
          removeUnmatched,
          assign,
          holdBack(live.streams),
        );
        const freshDropped = dropDeadStreams(
          freshComposed,
          snapshot.byId,
          snapshot.removal,
          streaksFor(freshComposed),
          aliveNow,
        );
        primary = primaryFor(freshDropped.order, content?.baseline ?? live.streams);
        const adjusted = content?.apply(primary.order, ranking);
        contentDecision = adjusted?.decision;
        if (contentDecision) {
          counters.nextEligibleAt = Math.min(
            counters.nextEligibleAt ?? Infinity,
            contentDecision.expiresAt,
          );
        }
        failover = diversifyBackups(
          adjusted?.order ?? primary.order,
          ranking,
          strategy,
          snapshot.audioOnly,
        );
        const fresh = failover.order;
        deadDropped = freshDropped.dropped;
        if (sameOrder(fresh, live.streams)) {
          if (!config.PODIUM_DRY_RUN) {
            if (!orderLock.renew()) return;
            if (
              !contentDecision &&
              content &&
              content.baseline !== live.streams &&
              priorOrder &&
              sameOrder(priorOrder.after, live.streams)
            ) {
              store.resolveContentReorder(channelId, priorOrder.id);
            }
            // The demoted order standing is not a stale hold: the pass just
            // re-derived the same decision from evidence that may have since
            // re-confirmed the fault on a longer ladder rung. Persist that, or
            // the recovery planner keeps racing an expiry the evidence no
            // longer has and the hold lapses while the fault is still live.
            if (
              contentDecision &&
              priorOrder?.cause?.kind === 'content' &&
              !priorOrder.cause.resolved &&
              priorOrder.restoredAt === null &&
              priorOrder.cause.decision.demotedId === contentDecision.demotedId &&
              priorOrder.cause.decision.kind === contentDecision.kind &&
              priorOrder.cause.decision.expiresAt < contentDecision.expiresAt &&
              sameOrder(priorOrder.after, live.streams)
            ) {
              store.refreshContentHold(channelId, priorOrder.id, contentDecision.expiresAt);
            }
            savePrimary(primary.state);
          }
          counters.unchanged += 1;
          return;
        }
        writeOrder = fresh;
        baseline = live.streams;
      }
      if (config.PODIUM_DRY_RUN) {
        logDryRun(writeOrder, baseline, contentDecision);
        return;
      }
      // Counted and named before the write, because adding a stream to a
      // channel is the one thing here that changes what a viewer is offered
      // rather than the order they are offered it in. A pass that quietly
      // assigns is a pass nobody can audit afterwards.
      const added = additions(baseline, writeOrder);
      if (added.length > 0) {
        log(
          `channel ${channelId} (${snapshot.channelName}): assigning ${added.length} stream(s) ${describe(added)}`,
        );
      }
      // Named for the same reason, and more so: these are the only writes here
      // that take something away, and nothing puts them back by itself.
      const removedDead = deadDropped.filter((id) => baseline.includes(id));
      if (removedDead.length > 0) {
        log(
          `channel ${channelId} (${snapshot.channelName}): removing ${removedDead.length} stream(s) ` +
            `dead for ${snapshot.removal?.after ?? 0}+ checks ${describe(removedDead)}`,
        );
      }
      const removedPruned = prunedPerProvider(baseline, writeOrder);
      if (removedPruned.length > 0) {
        log(
          `channel ${channelId} (${snapshot.channelName}): removing ${removedPruned.length} stream(s) ` +
            `over the per-provider cap of ${config.PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER} ${describe(removedPruned)}`,
        );
      }
      if (!orderLock.renew()) throw new Error('channel order lock expired');
      // Keep earned confirmations for a retry if Dispatcharr rejects the write.
      // A policy override is only consumed when the new order actually lands.
      if (live && (contentDecision || primary.decision?.reason !== 'policy-changed'))
        savePrimary(primary.state);
      if (contentDecision && contentDecision.expiresAt <= Date.now()) return;
      await client.setStreamOrder(channelId, writeOrder);
      const primaryChanged = writeOrder[0] !== baseline[0];
      try {
        if (live && retentionConfig?.enabled && primaryChanged && !contentDecision) {
          const incumbent = writeOrder[0];
          const at = entries.find((entry) => entry.streamId === incumbent)?.measurement?.at;
          savePrimary(
            incumbent === undefined
              ? null
              : primaryBaseline(policyKey, retentionConfig, incumbent, at),
          );
        }
        if (primaryChanged) this.deps.store.bumpLifetimeTotals({ primary_changed: 1 });
        else if (isReorderOnly(baseline, writeOrder))
          this.deps.store.bumpLifetimeTotals({ backups_reshuffled: 1 });
      } catch {
        log(`could not save primary state or order metrics for channel ${channelId}`);
      }
      if (live && isReorderOnly(baseline, writeOrder)) {
        try {
          const changedAt = baseline.findIndex((id, index) => id !== writeOrder[index]);
          const winnerId = writeOrder[changedAt]!;
          const otherId = baseline[changedAt]!;
          const promotions = failover.moves.filter(
            (move) => baseline[move.toSlot - 1] !== move.promotedId,
          );
          const pair = entries.filter(
            (entry) => entry.streamId === winnerId || entry.streamId === otherId,
          );
          const cause: ReorderCause = contentDecision
            ? { kind: 'content', decision: contentDecision }
            : primaryChanged && primary.decision
              ? { kind: 'primary', decision: primary.decision }
              : promotions.length > 0
                ? { kind: 'failover', moves: promotions }
                : pair.length === 2
                  ? {
                      kind: 'ranking',
                      decision: explainRanking(pair, strategy, snapshot.audioOnly),
                    }
                  : { kind: 'matched-first', winnerId, otherId };
          this.deps.store.rememberReorder(
            channelId,
            reorderChannelKey(config.DISPATCHARR_URL, live.uuid),
            'worker',
            baseline,
            writeOrder,
            cause,
          );
        } catch {
          log(`could not save reorder history for channel ${channelId}`);
        }
      }
      try {
        this.deps.store.recordCatalogueOrder(channelId, writeOrder);
        this.catalogueOrdersPending = true;
      } catch (error) {
        log(`catalogue order update failed for channel ${channelId}: ${errorText(error)}`);
      }
      // Named, like the two lines above. "12 reordered" on the pass line says
      // nothing about which channels moved or what a viewer now gets first,
      // and that is the question somebody reading the log is asking.
      const head = (order: number[]): string =>
        order.length > 0 ? describe(order.slice(0, 1)) : 'nothing';
      log(
        `channel ${channelId} (${snapshot.channelName}): reordered, ` +
          (writeOrder[0] === baseline[0]
            ? `lead unchanged ${head(writeOrder)}`
            : `now leads with ${head(writeOrder)} (was ${head(baseline)})` +
              (primary.decision ? ` [${primary.decision.reason}]` : '')) +
          (contentDecision
            ? ` ${describeContentOrder(contentDecision, (id) => describe([id]))}`
            : ''),
      );
      // Mirrored to the webhook when one is set: one event per write carrying
      // everything the write did, which is the audit trail the log lines
      // above only print once, delivered to wherever the operator actually
      // looks. Fire and forget, and after the write -- it succeeded, so a
      // slow or dead consumer must not delay the pass or pretend the write
      // is in question. Names ride along where this scope has them; the
      // degraded-channel events, which have no snapshot to name streams
      // from, carry ids and providers.
      const ref = (id: number, reason?: string): StreamRef | null => {
        const stream = snapshot.byId.get(id);
        if (!stream) return null;
        return {
          id,
          name: stream.name,
          provider: snapshot.providerNames.get(stream.providerId) ?? String(stream.providerId),
          reason,
        };
      };
      const refs = (ids: number[], reason?: string): StreamRef[] =>
        ids.map((id) => ref(id, reason)).filter((r): r is StreamRef => r !== null);
      const leadId = writeOrder[0] ?? null;
      const wasId = baseline[0] ?? null;
      this.deps.notify?.send({
        event: 'channel_updated',
        channelId,
        channelName: snapshot.channelName,
        reordered: true,
        added: refs(added),
        removed: [...refs(removedDead, 'dead'), ...refs(removedPruned, 'per-provider cap')],
        lead: leadId !== null ? ref(leadId) : null,
        was: wasId !== null ? ref(wasId) : null,
      });
      counters.reordered += 1;
      counters.assigned += added.length;
      counters.removed += removedDead.length + removedPruned.length;
      // The snapshot taken at pass start still shows the fetched order; patch
      // this channel now so slot 0 is what was just decided, not what the pass
      // began with hours ago. Built from `writeOrder` -- the live-reconciled
      // one -- not the pass-start `ordered`.
      this.deps.store.updateChannelOrder(
        channelId,
        catalogueRows(
          { id: channelId, name: snapshot.channelName },
          writeOrder,
          snapshot.byId,
          snapshot.providerNames,
        ),
      );
    } catch (error) {
      log(`reorder failed for channel ${channelId}: ${errorText(error)}`);
    } finally {
      orderLock?.release();
    }
  }

  private flushCatalogueOrders(path: string): void {
    if (!this.catalogueOrdersPending) return;
    publishCatalogueSnapshot(path, this.deps.store);
    this.catalogueOrdersPending = false;
  }

  private finish(
    runId: string,
    started: number,
    counters: {
      probed: number;
      cached: number;
      dead: number;
      reordered: number;
      unchanged: number;
      assigned: number;
      removed: number;
      skipped: number;
      deferred: number;
      backlog: number;
      measured: number;
      nextDueAt: number | null;
      nextEligibleAt: number | null;
      runnableBacklog: number;
      oldestProbedAt: number | null;
    },
    heldBack: Record<string, number>,
    eligibleChannels: number,
    lanes: RunSummary['lanes'],
    paused: boolean,
    soakBacklog = 0,
  ): RunSummary {
    this.deps.store.finishRun(runId, { ...counters, channels: eligibleChannels });
    const summary: RunSummary = {
      runId,
      elapsedMs: Date.now() - started,
      channels: eligibleChannels,
      ...counters,
      soakBacklog,
      eligibleChannels,
      heldBack,
      lanes,
      paused,
    };
    this.lastRun = summary;
    return summary;
  }
}
