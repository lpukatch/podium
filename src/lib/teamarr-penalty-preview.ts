import { intentionalLoopKey } from './content-display';
import type { Channel, Stream } from './dispatcharr';
import {
  assignmentIsRule,
  channelIsAudioOnly,
  type Eligibility,
  type EpgRow,
  NEVER,
} from './eligibility';
import { reorderChannelKey } from './reorder-history';
import type { Snapshot } from './server/state';
import { SOAK_CONTENT_EXPIRY_MS, type SoakContentSummary } from './soak-content';
import { soakEligibility } from './soak-eligibility';
import type { Store } from './store';
import {
  byTeamarrPoints,
  type ChannelInput,
  compileRules,
  type RuleInput,
  scoreStream,
} from './teamarr';
import type { TeamarrRuleRow } from './teamarr-client';
import { type AttemptedRead, matchKey } from './teamarr-match';

const PENALTY_POINTS = -9999;

export function confirmedContentKinds(health: SoakContentSummary | undefined, now: number) {
  return (['loop', 'freeze'] as const).filter((kind) => {
    const fault = health?.[kind];
    return (
      fault?.state === 'confirmed' &&
      fault.observedAt <= now &&
      fault.expiresAt > now &&
      fault.expiresAt <= fault.observedAt + SOAK_CONTENT_EXPIRY_MS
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
  const owners = match?.managedChannelIds;
  const attachments = new Map<number, Channel[]>();
  for (const channel of snap.channels) {
    const policy = eligibility.policyFor(channel.groupId, groupNames.get(channel.groupId ?? -1));
    if (owners?.has(channel.id) ?? (policy.measureOnly || assignmentIsRule(policy.mode))) {
      for (const id of new Set(channel.streams)) {
        const uses = attachments.get(id) ?? [];
        uses.push(channel);
        attachments.set(id, uses);
      }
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
  const soaks = store.soakResults([...attachments.keys()], identities, { now });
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

    const names = byName.get(stream.name.toLowerCase()) ?? [];
    const duplicates = names.filter((other) => other.id !== id).map(describeStream);
    const affected = new Set((attachments.get(id) ?? []).map((channel) => channel.id));
    for (const other of duplicates) {
      for (const channel of attachments.get(other.id) ?? []) affected.add(channel.id);
    }
    const proposed = exactNameRule(stream.name);
    const issues: string[] = [];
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
    const affectedChannels = [...affected].map((channelId) => {
      const channel = channelsById.get(channelId)!;
      const key = reorderChannelKey(source, channel.uuid || `id:${channel.id}`);
      const policy = eligibility.policyFor(channel.groupId, groupNames.get(channel.groupId ?? -1));
      const context = contexts.channel(channel.id);
      const programme = contexts.programmes.get(channel.tvgId)?.title;
      const channelIssues: string[] = [];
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
      return { id: channelId, name: channel.name, programme, issues: channelIssues };
    });
    return [
      {
        stream: describeStream(stream),
        faults,
        duplicates,
        issues,
        channels: affectedChannels,
        rule:
          issues.length || affectedChannels.some((channel) => channel.issues.length)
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
  const inputs = new Map(channels.map((channel) => [channel.channelId, channel]));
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
    candidates,
    ranking,
  };
}
