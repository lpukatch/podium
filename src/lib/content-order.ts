import { intentionalLoopKey } from './content-display';
import type { Channel, DispatcharrClient, Stream } from './dispatcharr';
import {
  AFTER_EPG_START,
  channelIsAudioOnly,
  currentProgrammes,
  type Eligibility,
  NEVER,
} from './eligibility';
import { reorderChannelKey } from './reorder-history';
import type { RankingDecision } from './scoring';
import { soakFaultHoldMs } from './soak-content';
import { eventContentContext } from './soak-eligibility';
import type { Store } from './store';

type Guide = Parameters<typeof currentProgrammes>[0];
const IDENTITY_READ_CONCURRENCY = 8;

/** Re-read only assigned candidates; evidence for anything else cannot affect the first slot. */
export async function readContentOrderInputs(
  client: Pick<DispatcharrClient, 'streamStats' | 'epgWindow'>,
  channel: Channel,
  byId: ReadonlyMap<number, Stream>,
  candidateIds: ReadonlySet<number>,
) {
  const identities = new Map<number, Stream>();
  const ids = channel.streams.filter((id) => candidateIds.has(id) && byId.get(id)?.streamHash);
  const guide = channel.tvgId ? client.epgWindow().catch(() => null) : Promise.resolve([]);
  for (let offset = 0; offset < ids.length; offset += IDENTITY_READ_CONCURRENCY) {
    await Promise.all(
      ids.slice(offset, offset + IDENTITY_READ_CONCURRENCY).map(async (id) => {
        const stream = byId.get(id)!;
        const live = await client.streamStats(id).catch(() => null);
        if (!stream.is_stale && live?.streamHash === stream.streamHash) identities.set(id, stream);
      }),
    );
  }
  return { identities, guide: (await guide) as Guide | null };
}

export function contentOrderPolicy({
  source,
  channel,
  eligibility,
  groupName,
  identities,
  store,
  guide,
  enabled,
  now,
}: {
  source: string;
  channel: Channel;
  eligibility: Eligibility;
  groupName?: string;
  identities: ReadonlyMap<number, Stream>;
  store: Store;
  guide: Guide | null;
  enabled: boolean;
  now: number;
}) {
  const unchanged = (order: number[]) => ({ order, decision: undefined });
  const policy = eligibility.policyFor(channel.groupId, groupName);
  if (
    channel.hidden_from_output ||
    policy.measureOnly ||
    policy.mode === NEVER ||
    channelIsAudioOnly(policy, channel)
  ) {
    return { baseline: channel.streams, apply: unchanged };
  }
  const channelKey = reorderChannelKey(source, channel.uuid);
  const history = store.latestReorderForChannel(channel.id, channelKey);
  const matches = (order: number[]) =>
    order.length === channel.streams.length && order.every((id, i) => id === channel.streams[i]);
  const prior =
    history?.cause?.kind === 'content' && !history.cause.resolved
      ? history.cause.decision
      : undefined;
  // Run retention against the underlying lineup while a temporary promotion is in place.
  // A manual order or membership edit supersedes the previous decision.
  const baseline =
    prior && history && history.restoredAt === null && matches(history.after)
      ? history.before
      : channel.streams;
  const programmes = currentProgrammes(guide ?? [], new Date(now));
  const programme = programmes.get(channel.tvgId);
  if (
    !enabled ||
    (guide === null && Boolean(channel.tvgId)) ||
    !eligibility.allows(channel.groupId, channel.tvgId, programmes, new Date(now), groupName)
      .allowed ||
    (prior && history?.restoredAt != null && now < prior.expiresAt && matches(history.before))
  ) {
    return { baseline, apply: unchanged };
  }
  const programmeContext =
    programme && (programme.isLive || policy.mode === AFTER_EPG_START)
      ? eventContentContext(programme)
      : null;
  const contextEnd =
    programmeContext !== null && programme
      ? Math.min(
          programme.end.getTime(),
          policy.mode === AFTER_EPG_START
            ? programme.start.getTime() + policy.windowMinutes * 60_000
            : Infinity,
        )
      : Infinity;
  const holds = store.attentionHolds(now);
  const holdKey = reorderChannelKey(source, channel.uuid || `id:${channel.id}`);
  const soaks = store.soakResults(channel.streams, identities, { now });
  const assigned = new Set(channel.streams);
  const faults = new Map<number, { kind: 'loop' | 'freeze'; expiresAt: number }>();
  const unsuitable = new Set<number>();
  for (const id of assigned) {
    const stream = identities.get(id);
    const soak = soaks.get(id);
    if (
      !stream?.streamHash ||
      stream.is_stale ||
      holds.has(`${holdKey}:${intentionalLoopKey(stream)}`)
    ) {
      unsuitable.add(id);
      continue;
    }
    if ((soak?.diagnostics?.contentContext ?? null) !== programmeContext) continue;
    for (const kind of ['loop', 'freeze'] as const) {
      const fault = soak?.contentHealth?.[kind];
      if (!fault || fault.observedAt > now || fault.expiresAt <= now) continue;
      unsuitable.add(id);
      if (holds.has(`${holdKey}:${kind}`)) continue;
      if (
        (fault.state === 'confirmed' ||
          (fault.state === 'recovering' &&
            baseline !== channel.streams &&
            prior?.demotedId === id)) &&
        // Only evidence whose own expiry respects the ladder bound from its
        // latest confirmed positive may drive a decision: 30 minutes for
        // evidence stored before the ladder, which carried no tier count.
        fault.expiresAt <= fault.observedAt + soakFaultHoldMs(fault.tiers)
      ) {
        faults.set(id, { kind, expiresAt: Math.min(fault.expiresAt, contextEnd) });
      }
    }
  }
  return {
    baseline,
    apply(order: number[], ranking?: RankingDecision) {
      const demotedId = order[0];
      if (demotedId === undefined) return unchanged(order);
      const fault = faults.get(demotedId);
      // Leave assignment/removal to the technical policy; a content decision only
      // changes the preference among existing sources.
      if (!fault || order.length !== assigned.size || !order.every((id) => assigned.has(id))) {
        return unchanged(order);
      }
      const preferredId = ranking?.candidates.find(
        (c) =>
          c.usable &&
          !c.unstable &&
          !c.failoverUnstable &&
          assigned.has(c.streamId) &&
          !unsuitable.has(c.streamId),
      )?.streamId;
      return preferredId === undefined
        ? unchanged(order)
        : {
            order: [preferredId, ...order.filter((id) => id !== preferredId)],
            decision: { ...fault, demotedId, preferredId },
          };
    },
  };
}
