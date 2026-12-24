import { intentionalLoopKey } from './content-display';
import type { Channel, Stream } from './dispatcharr';
import {
  AFTER_EPG_START,
  assignmentIsRule,
  channelIsAudioOnly,
  type Eligibility,
  type EpgRow,
  NEVER,
} from './eligibility';
import { reorderChannelKey } from './reorder-history';
import type { Snapshot } from './server/state';
import { type SoakContentSummary, soakFaultHoldMs } from './soak-content';
import { soakEligibility } from './soak-eligibility';
import type { Store } from './store';
import {
  byTeamarrPoints,
  type ChannelInput,
  compileRules,
  type RuleInput,
  scoreStream,
} from './teamarr';
import type { TeamarrClient, TeamarrRuleRow } from './teamarr-client';
import { type AttemptedRead, matchKey } from './teamarr-match';

const PENALTY_POINTS = -9999;

export function confirmedContentKinds(health: SoakContentSummary | undefined, now: number) {
  return (['loop', 'freeze'] as const).filter((kind) => {
    const fault = health?.[kind];
    return (
      fault?.state === 'confirmed' &&
      fault.observedAt <= now &&
      fault.expiresAt > now &&
      // The hold may only run as long as the evidence supports: the ladder's
      // bound from the latest confirmed positive (30 minutes for evidence
      // stored before the ladder, which carried no tier count).
      fault.expiresAt <= fault.observedAt + soakFaultHoldMs(fault.tiers)
    );
  });
}

export function literalRegex(name: string) {
  return name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function exactNameRule(name: string) {
  const literal = literalRegex(name);
  return {
    type: 'regex',
    // Override Teamarr's case-insensitive default. Unlike $, the end assertion
    // also rejects a trailing newline in Python.
    value: `(?-i:^${literal}(?![\\s\\S]))`,
    priority: 99,
    mode: 'score',
    points: PENALTY_POINTS,
  } satisfies TeamarrRuleRow;
}

export type TeamarrPenaltyPreview = ReturnType<typeof previewTeamarrPenalties>;

export function teamarrPenaltyRestrictions(
  settings: Awaited<ReturnType<TeamarrClient['orderingSettings']>>,
  noScopedRules: boolean,
): string[] {
  const issues: string[] = [];
  if (settings.livePin !== false) issues.push('The live pin is on or could not be verified.');
  if (settings.streamCap !== 0) issues.push('A stream cap is set or could not be verified.');
  if (!noScopedRules) issues.push('Teamarr has scoped rules.');
  if (settings.rules.some((rule) => rule.mode !== 'score' && rule.type !== 'catch_all'))
    issues.push('Teamarr has priority bands or other non-score rules.');
  if (
    settings.rules.some(
      (rule) => rule.type === 'stats_metric' && rule.value.includes('content_fault'),
    )
  )
    issues.push('Teamarr already scores content faults.');
  return issues;
}

export function previewTeamarrPenalties({
  snap,
  store,
  source,
  eligibility,
  guide,
  channels,
  rules,
  match,
  now,
  restrictions = null,
}: {
  snap: Snapshot;
  store: Pick<Store, 'soakResults' | 'attentionHolds'>;
  source: string;
  eligibility: Eligibility;
  guide: EpgRow[] | null;
  channels: ChannelInput[];
  rules: RuleInput[];
  match: AttemptedRead | null;
  now: number;
  restrictions?: string[] | null;
}) {
  const groupNames = new Map(snap.groups.map(({ id, name }) => [id, name]));
  const providerNames = new Map(snap.providers.map(({ id, name }) => [id, name]));
  const identities = new Map(snap.streams.map((stream) => [stream.id, stream]));
  const channelsById = new Map(snap.channels.map((channel) => [channel.id, channel]));
  const byName = new Map<string, Stream[]>();
  for (const stream of identities.values()) {
    const key = stream.name.toLowerCase();
    const names = byName.get(key) ?? [];
    names.push(stream);
    byName.set(key, names);
  }
  const owners = match?.known ? match.managedChannelIds : undefined;
  const attachments = new Map<number, Channel[]>();
  const ownership = new Map<number, 'teamarr' | 'outside-teamarr' | 'unverified'>();
  for (const channel of snap.channels) {
    ownership.set(
      channel.id,
      !owners ? 'unverified' : owners.has(channel.id) ? 'teamarr' : 'outside-teamarr',
    );
    for (const id of new Set(channel.streams)) {
      const uses = attachments.get(id) ?? [];
      uses.push(channel);
      attachments.set(id, uses);
    }
  }
  const contexts = soakEligibility(
    snap.channels,
    groupNames,
    eligibility,
    guide ?? [],
    new Date(now),
    null,
  );
  const soaks = store.soakResults([...identities.keys()], identities, { now });
  const inputs = new Map(channels.map((channel) => [channel.channelId, channel]));
  const holds = store.attentionHolds(now);
  const describeStream = (stream: Stream) => ({
    id: stream.id,
    name: stream.name,
    provider: providerNames.get(stream.providerId) ?? `Provider #${stream.providerId}`,
  });
  const candidates = [...soaks].flatMap(([id, soak]) => {
    const stream = identities.get(id);
    const faults = confirmedContentKinds(soak.contentHealth, now);
    if (!stream?.streamHash || stream.is_stale || !faults.length) return [];

    const evidenceUntil = Math.max(
      ...faults.map((kind) => soak.contentHealth?.[kind]?.expiresAt ?? 0),
    );
    const names = byName.get(stream.name.toLowerCase()) ?? [];
    const duplicates = names.filter((other) => other.id !== id).map(describeStream);
    const affected = new Set((attachments.get(id) ?? []).map((channel) => channel.id));
    for (const other of duplicates) {
      for (const channel of attachments.get(other.id) ?? []) affected.add(channel.id);
    }
    const proposed = exactNameRule(stream.name);
    const issues: string[] = [];
    const automationIssues: string[] = [];
    const assigned = attachments.get(id) ?? [];
    if (!assigned.length) automationIssues.push('This stream is unassigned in Dispatcharr.');
    if (assigned.length && !owners)
      automationIssues.push('Teamarr ownership could not be verified.');
    if (owners && assigned.length && !assigned.some(({ id }) => owners.has(id)))
      automationIssues.push('None of this stream’s assignments are owned by Teamarr.');
    if (assigned.length > 1)
      automationIssues.push('The stream is shared across channels. An exact-name rule is global.');
    if (soak.holdingScreenMatch)
      automationIssues.push('The sample matched a saved holding screen.');
    if (stream.currentViewers > 0) automationIssues.push('This stream has active viewers.');
    if (!stream.name.trim()) issues.push('The stream has no usable name.');
    if (duplicates.length) issues.push('The stream name is shared by other catalogue entries.');
    if (
      rules.some(
        (rule) =>
          rule.type === proposed.type &&
          rule.mode === proposed.mode &&
          rule.value === proposed.value &&
          Number(rule.points) === proposed.points,
      )
    ) {
      issues.push('The checked rules already contain this penalty.');
    }
    const assignments = [...affected].map((channelId) => {
      const channel = channelsById.get(channelId)!;
      const key = reorderChannelKey(source, channel.uuid || `id:${channel.id}`);
      const policy = eligibility.policyFor(channel.groupId, groupNames.get(channel.groupId ?? -1));
      const context = contexts.channel(channel.id);
      const programme = contexts.programmes.get(channel.tvgId)?.title;
      const nextLiveAt = contexts.upcoming.nextLive.get(channel.tvgId);
      const usesStream = channel.streams.includes(id);
      const owner = ownership.get(channelId)!;
      const channelIssues: string[] = [];
      const blocks: string[] = [];
      if (
        channel.hidden_from_output ||
        policy.mode === NEVER ||
        channelIsAudioOnly(policy, channel)
      ) {
        channelIssues.push('Channel is hidden, disabled, or audio-only.');
      }
      if (guide === null && channel.tvgId) {
        channelIssues.push('Programme guide unavailable; cannot verify the event.');
      } else if (
        'reason' in context ||
        context.content !== (soak.diagnostics?.contentContext ?? null)
      ) {
        channelIssues.push('The current event context does not match the confirmation.');
      }
      for (const kind of faults) {
        const intentional = kind === 'loop' && holds.has(`${key}:${intentionalLoopKey(stream)}`);
        if (intentional || holds.has(`${key}:${kind}`)) {
          channelIssues.push(
            `${kind === 'loop' ? 'Loop' : 'Freeze'} finding is exempt or snoozed.`,
          );
        }
      }
      if (usesStream && owner !== 'outside-teamarr') {
        if (policy.mode === AFTER_EPG_START || ('content' in context && context.content !== null))
          blocks.push('Event-scoped evidence cannot authorize a global penalty.');
        if (nextLiveAt !== undefined && nextLiveAt < evidenceUntil)
          blocks.push('The next live event starts before the current evidence expires.');
        if (channel.streams[0] !== id) blocks.push('This stream is not first in Dispatcharr.');
        const input = inputs.get(channelId);
        if (
          !input ||
          !channel.streams.every((streamId) =>
            input.streams.some(({ facts }) => facts.streamId === streamId),
          )
        ) {
          blocks.push('A complete measured lineup is unavailable.');
        } else {
          const options = {
            matchKnown: input.streams.every(({ facts }) =>
              Boolean(match?.index.has(matchKey(channelId, facts.streamId))),
            ),
            regexIgnoreCase: true,
          };
          const { compiled, skipped } = compileRules(rules, options);
          const trial = compileRules([proposed], options).compiled;
          const [first, second] = input.streams
            .map(({ facts }) => ({
              facts,
              points: scoreStream(facts, compiled).points + scoreStream(facts, trial).points,
            }))
            .sort((a, b) => b.points - a.points);
          if (skipped.length) blocks.push('Some baseline rules could not be scored.');
          if (first && second && first.points === second.points)
            blocks.push('The estimated first slot is tied.');
          const backup = first?.facts;
          const backupSoak = backup && soaks.get(backup.streamId);
          if (
            !backup ||
            backup.streamId === id ||
            !backup.result.alive ||
            backup.result.black ||
            !(backup.result.height > 0) ||
            backupSoak?.holdingScreenMatch ||
            backupSoak?.contentHealth?.loop ||
            backupSoak?.contentHealth?.freeze
          )
            blocks.push('The estimated winner is not a measured, playable alternative.');
        }
      }
      const estimated = policy.measureOnly || assignmentIsRule(policy.mode);
      return {
        id: channelId,
        name: channel.name,
        programme,
        nextLiveAt,
        owner,
        usesStream,
        issues: channelIssues,
        blocks,
        inSimulation: owners ? owner === 'teamarr' : estimated,
      };
    });
    const affectedChannels = assignments.filter((channel) => channel.inSimulation);
    return [
      {
        stream: describeStream(stream),
        faults,
        duplicates,
        issues,
        automationIssues,
        assignments,
        channels: affectedChannels,
        rule:
          issues.length ||
          !affectedChannels.length ||
          affectedChannels.some((channel) => channel.issues.length)
            ? null
            : proposed,
      },
    ];
  });

  const proposedByChannel = new Map<number, TeamarrRuleRow[]>();
  for (const { rule, channels } of candidates) {
    if (!rule) continue;
    for (const { id } of channels) {
      const proposed = proposedByChannel.get(id) ?? [];
      proposed.push(rule);
      proposedByChannel.set(id, proposed);
    }
  }
  const ranking = snap.channels.flatMap((channel) => {
    const proposed = proposedByChannel.get(channel.id);
    if (!proposed) return [];
    const input = inputs.get(channel.id);
    const view = {
      channelId: channel.id,
      name: channel.name,
      catalogueFirst: channel.streams[0],
    };
    if (channel.streams.length === 1) {
      return [{ ...view, before: [], after: [], note: 'There is no alternate stream to rank.' }];
    }
    if (!input || input.streams.length !== channel.streams.length) {
      return [
        { ...view, before: [], after: [], note: 'A complete measured lineup is unavailable.' },
      ];
    }
    const matchKnown = input.streams.every(({ facts }) =>
      Boolean(match?.index.has(matchKey(channel.id, facts.streamId))),
    );
    const options = { matchKnown, regexIgnoreCase: true };
    const { compiled, skipped } = compileRules(rules, options);
    const trial = compileRules(proposed, options).compiled;
    const before = input.streams.map(({ facts, stepOrder }) => ({
      id: facts.streamId,
      name: facts.name,
      points: scoreStream(facts, compiled).points,
      stepOrder,
    }));
    const after = before.map((row, index) => ({
      ...row,
      points: row.points + scoreStream(input.streams[index]!.facts, trial).points,
    }));
    return [
      {
        ...view,
        before: before.sort(byTeamarrPoints),
        after: after.sort(byTeamarrPoints),
        note: skipped.length
          ? `${skipped.length} baseline rule(s) could not be scored.`
          : undefined,
      },
    ];
  });
  return {
    points: PENALTY_POINTS,
    catalogueAt: snap.fetchedAt,
    managementEstimated: !owners,
    inventoryNote:
      'Preview only: verified ownership does not prove every Teamarr lineup or a future attachment.',
    restrictions,
    candidates,
    ranking,
  };
}
