import type { Config } from './config';
import type { ContentOrderDecision } from './content-display';
import { contentOrderPolicy } from './content-order';
import type { Channel } from './dispatcharr';
import {
  AFTER_EPG_START,
  assignmentIsRule,
  channelIsAudioOnly,
  compileGlob,
  Eligibility,
  type EpgRow,
  NEVER,
  parseGroupPatterns,
  parsePolicies,
} from './eligibility';
import { resolveOrdering, withChannelRanking } from './ordering';
import { primaryPolicyKey, primaryRulesKey } from './primary-policy';
import { type PrimaryDecision, planPrimary } from './primary-retention';
import { diversifyBackups, type FailoverMove } from './provider-failover';
import { channelResolutionCeiling, channelResolutionFloor } from './resolution';
import { loadRules } from './rules';
import {
  assignedCandidates,
  composeOrder,
  deadRemovalPlan,
  dropDeadStreams,
  protectedFromRemoval,
  rankAssignment,
  sameOrder,
} from './runner';
import { explainRanking, type RankEntry, type RankingDecision } from './scoring';
import type { Snapshot } from './server/state';
import { forcedAtFor, type Store, ttlFor } from './store';
import { POOLED_VARIANT, verdictStatus } from './variants';

export type SimulationScope = { groupId: number } | { pattern: string };

interface EvidenceGap {
  streamId: number;
  reason: 'missing-verdict' | 'expired' | 'recheck-requested' | 'probe-mode';
  probedAt?: number;
}

export interface SimulationSide {
  order: number[] | null;
  eligibleFallbacks: number[] | null;
  ranking: RankingDecision | null;
  evidence: EvidenceGap[];
  status: 'ranked' | 'excluded' | 'unmanaged' | 'measure-only' | 'no-matches';
  afterKickoff: boolean;
  failover?: FailoverMove[];
  primary?: PrimaryDecision;
  content?: ContentOrderDecision;
}

export interface SimulationChannel {
  id: number;
  name: string;
  groupName: string;
  before: SimulationSide;
  after: SimulationSide;
  primaryChanged: boolean;
  lostFallback: boolean;
  insufficientEvidence: boolean;
}

export interface RankingSimulation {
  catalogueAt: number;
  counts: {
    /**
     * Every channel the preview evaluated: the scope's channels, or with no
     * scope the whole non-hidden catalogue. Unmanaged and measure-only
     * channels are included and land in `unchanged` unless the proposal
     * changes them, so the counts read over the same set the operator's
     * lineup does rather than over the subset that happened to rank.
     */
    channels: number;
    primaryChanged: number;
    lostFallback: number;
    insufficientEvidence: number;
    otherChanges: number;
    unchanged: number;
  };
  channels: SimulationChannel[];
  names: Record<number, string>;
}

/** Compare saved and proposed policy against one catalogue and one set of stored evidence. */
export function simulateRanking(
  snapshot: Snapshot,
  store: Store,
  config: Config,
  beforeRules: Record<string, unknown>,
  afterRules: Record<string, unknown>,
  {
    scope,
    now = Date.now(),
    proposedConfig = config,
    guide = null,
  }: {
    scope?: SimulationScope;
    now?: number;
    proposedConfig?: Config;
    guide?: EpgRow[] | null;
  } = {},
): RankingSimulation {
  const providers = new Map(snapshot.providers.map((provider) => [provider.id, provider.name]));
  const groupNames = new Map(snapshot.groups.map((group) => [group.id, group.name]));
  const byId = new Map(snapshot.streams.map((stream) => [stream.id, stream]));
  const pattern = scope && 'pattern' in scope ? compileGlob(scope.pattern) : undefined;
  const channels = snapshot.channels.filter((channel) => {
    if (channel.hidden_from_output) return false;
    if (scope && 'groupId' in scope) return channel.groupId === scope.groupId;
    const name = groupNames.get(channel.groupId ?? -1);
    return !pattern || Boolean(name && pattern.test(name));
  });

  const removalFor = (threshold: number) =>
    threshold > 0
      ? deadRemovalPlan(threshold, store.deadStreams(), byId, store.probedStreamIds())
      : undefined;
  const beforeRemoval = removalFor(config.PODIUM_REMOVE_DEAD_AFTER_CHECKS);
  const afterRemoval =
    proposedConfig.PODIUM_REMOVE_DEAD_AFTER_CHECKS === config.PODIUM_REMOVE_DEAD_AFTER_CHECKS
      ? beforeRemoval
      : removalFor(proposedConfig.PODIUM_REMOVE_DEAD_AFTER_CHECKS);

  const buildView = (doc: Record<string, unknown>, cfg: Config) => {
    const rules = loadRules(doc);
    return {
      ...rules,
      cfg,
      policy: new Eligibility(
        parsePolicies(doc.groups),
        undefined,
        parseGroupPatterns(doc.group_patterns),
      ),
      index: rules.matcher.buildIndex(snapshot.streams, groupNames),
      strategy: resolveOrdering(rules.ordering, providers, cfg.PODIUM_MIN_BITRATE_KBPS),
    };
  };
  const beforeView = buildView(beforeRules, config);
  const afterView = buildView(afterRules, proposedConfig);
  const marks = store.refreshMarks();
  const stability = store.stabilityRecords();
  const verdicts = store.variantsForStreams(snapshot.streams);

  function evaluate(
    channel: Channel,
    groupName: string,
    view: ReturnType<typeof buildView>,
    removal: ReturnType<typeof deadRemovalPlan>,
  ): SimulationSide {
    const rule = view.matcher.rules.get(channel.id);
    const policy = view.policy.policyFor(channel.groupId, groupName);
    const afterKickoff = policy.mode === AFTER_EPG_START;
    const base = {
      order: channel.streams,
      eligibleFallbacks: null,
      ranking: null,
      evidence: [],
      afterKickoff,
    };
    if (policy.mode === NEVER) return { ...base, status: 'excluded' };
    if (!rule && !assignmentIsRule(policy.mode)) return { ...base, status: 'unmanaged' };
    if (policy.measureOnly) return { ...base, status: 'measure-only' };

    const { cfg, index } = view;
    const hits = rule
      ? view.matcher.match(rule, index, policy.groupFilter)
      : assignedCandidates(
          channel,
          byId,
          index.excludedGroups,
          index.groupNames,
          policy.groupFilter,
        );
    const audioOnly = channelIsAudioOnly(policy, channel);
    const strategy = withChannelRanking(view.strategy, {
      minResolution: channelResolutionFloor(view.channelFloors, channel.id, policy.minResolution),
      maxResolution: channelResolutionCeiling(
        view.channelCeilings,
        channel.id,
        policy.maxResolution,
      ),
      preferredAudioLanguage: policy.preferredAudioLanguage,
    });
    const forcedAt = forcedAtFor(marks, channel.groupId, channel.id);
    const entries: RankEntry[] = [];
    const gaps = new Map<number, EvidenceGap>();
    for (const [id, stepOrder] of hits) {
      const stream = byId.get(id);
      // A stale or gone stream is skipped and the rest of the channel ranks,
      // exactly as the worker does (`if (!stream || stream.is_stale) continue;`).
      // One stale feed is not a reason the whole channel cannot be measured,
      // and `protectedFromRemoval` keeps such streams on the channel anyway.
      if (!stream || stream.is_stale) continue;
      // The worker's login pool shares one cache row. Old per-login rows are
      // not a substitute for a current pooled measurement.
      const cached = verdicts.get(id)?.get(POOLED_VARIANT);
      if (!cached?.result) {
        gaps.set(id, { streamId: id, reason: 'missing-verdict' });
        continue;
      }
      const { probedAt } = cached;
      const ttl = ttlFor(
        cached,
        cfg.PODIUM_LIVE_TTL_MS,
        cfg.PODIUM_DEAD_TTL_MS,
        cfg.PODIUM_DEAD_TTL_MAX_MS,
        cfg.PODIUM_UNKNOWN_BITRATE_TTL_MS,
      );
      const reason =
        cached.audioOnly !== audioOnly
          ? 'probe-mode'
          : probedAt <= forcedAt
            ? 'recheck-requested'
            : now - probedAt >= ttl
              ? 'expired'
              : null;
      if (reason) {
        gaps.set(id, { streamId: id, reason, probedAt });
        continue;
      }
      entries.push({
        streamId: id,
        stepOrder,
        providerId: stream.providerId,
        result: cached.result,
        stability: stability.get(id),
        measurement: { at: probedAt, fresh: false },
      });
    }

    const ranking = explainRanking(entries, strategy, audioOnly);
    if (gaps.size > 0) {
      return { ...base, status: 'ranked', evidence: [...gaps.values()], ranking, order: null };
    }
    if (entries.length === 0) return { ...base, status: 'no-matches', eligibleFallbacks: [] };

    const ranked = ranking.candidates.map((candidate) => candidate.streamId);
    // `usable` alone would count a known dropper: the comparator treats
    // `unstable` as separate from eligibility, but a stream past
    // `maxDropsPerHour` is not a fallback a viewer can be failed over to -- the
    // same verdict the shared explanation gives when it labels the demotion.
    const eligible = new Set(
      ranking.candidates
        .filter((candidate) => candidate.usable && !candidate.unstable)
        .map((c) => c.streamId),
    );
    const assign = cfg.PODIUM_AUTO_ASSIGN
      ? rankAssignment(cfg, entries, strategy, audioOnly, store.assignBlocks(channel.id))
      : undefined;
    const remove = cfg.PODIUM_REMOVE_UNMATCHED;
    const grace = Math.max(0, cfg.PODIUM_REMOVE_UNMATCHED_AFTER_MS);
    const protectedIds = remove
      ? protectedFromRemoval(
          channel.streams,
          ranked,
          byId,
          grace > 0 ? store.unmatchedSince(channel.id) : new Map(),
          now,
          grace,
        )
      : undefined;
    const composed = composeOrder(ranked, channel.streams, remove, assign, protectedIds);
    const alive = removal
      ? new Set(
          entries
            .filter((entry) => verdictStatus(entry.result) !== 'dead')
            .map((entry) => entry.streamId),
        )
      : undefined;
    const ordered = removal
      ? dropDeadStreams(composed, byId, removal, store.deadStreaks(composed), alive)
      : { order: composed };
    const content = contentOrderPolicy({
      source: cfg.DISPATCHARR_URL,
      channel,
      eligibility: view.policy,
      groupName,
      identities: byId,
      store,
      guide,
      enabled: cfg.PODIUM_DEMOTE_CONTENT_FAULTS,
      now,
    });
    const retention = strategy.primaryRetention?.enabled
      ? planPrimary(
          ordered.order,
          content.baseline,
          ranking,
          strategy,
          entries,
          primaryPolicyKey(
            primaryRulesKey(cfg, view.matcher, channel, policy),
            strategy,
            audioOnly,
          ),
          store.primaryState(channel.id),
        )
      : undefined;
    const adjusted = content.apply(retention?.order ?? ordered.order, ranking);
    const { order, moves } = diversifyBackups(adjusted.order, ranking, strategy, audioOnly);
    return {
      ...base,
      status: 'ranked',
      order,
      ranking,
      ...(retention?.decision ? { primary: retention.decision } : {}),
      ...(moves.length > 0 ? { failover: moves } : {}),
      ...(adjusted.decision ? { content: adjusted.decision } : {}),
      eligibleFallbacks: order.slice(1).filter((id) => eligible.has(id)),
    };
  }

  const report: RankingSimulation = {
    catalogueAt: snapshot.fetchedAt,
    counts: {
      channels: 0,
      primaryChanged: 0,
      lostFallback: 0,
      insufficientEvidence: 0,
      otherChanges: 0,
      unchanged: 0,
    },
    channels: [],
    names: {},
  };
  const label = (id: number): string => {
    const stream = byId.get(id);
    if (!stream) return `Stream ${id}`;
    const provider = providers.get(stream.providerId);
    return provider ? `${stream.name} (${provider})` : stream.name;
  };
  for (const channel of channels) {
    const groupName = groupNames.get(channel.groupId ?? -1) ?? '';
    const before = evaluate(channel, groupName, beforeView, beforeRemoval);
    const after = evaluate(channel, groupName, afterView, afterRemoval);
    report.counts.channels += 1;
    const insufficientEvidence = before.order === null || after.order === null;
    const primaryChanged = Boolean(
      before.order && after.order && before.order[0] !== after.order[0],
    );
    const lostFallback = Boolean(
      before.eligibleFallbacks?.length && after.eligibleFallbacks?.length === 0,
    );
    const otherChange =
      before.order &&
      after.order &&
      (!sameOrder(before.order, after.order) ||
        !sameOrder(before.eligibleFallbacks ?? [], after.eligibleFallbacks ?? []) ||
        before.status !== after.status ||
        before.afterKickoff !== after.afterKickoff);
    if (insufficientEvidence) report.counts.insufficientEvidence += 1;
    if (primaryChanged) report.counts.primaryChanged += 1;
    if (lostFallback) report.counts.lostFallback += 1;
    if (!primaryChanged && !lostFallback && otherChange) report.counts.otherChanges += 1;
    if (!insufficientEvidence && !primaryChanged && !lostFallback && !otherChange) {
      report.counts.unchanged += 1;
      continue;
    }
    report.channels.push({
      id: channel.id,
      name: channel.name,
      groupName,
      before,
      after,
      primaryChanged,
      lostFallback,
      insufficientEvidence,
    });
    for (const side of [before, after]) {
      for (const id of [
        ...(side.order ?? []),
        ...(side.ranking?.candidates.map((candidate) => candidate.streamId) ?? []),
        ...side.evidence.map((gap) => gap.streamId),
      ]) {
        report.names[id] ??= label(id);
      }
    }
  }
  return report;
}
