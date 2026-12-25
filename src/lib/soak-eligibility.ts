import type { Channel, Stream } from './dispatcharr';
import {
  AFTER_EPG_START,
  currentProgrammes,
  describeVerdict,
  type Eligibility,
  NEVER,
  nextProgrammeStarts,
  type Programme,
} from './eligibility';
import type { StoredSoakRequest } from './store';

export interface SoakHold {
  reason: string;
  retryAt: number | null;
}

/** Scope of a queue entry is independent of whether the provider has a free slot. */
export function soakInventory(
  streams: ReadonlyMap<number, Stream>,
  providers: ReadonlyMap<number, unknown>,
  managed: ReadonlySet<number>,
  completeIds?: ReadonlySet<number>,
  fetchedSince?: number,
) {
  return (row: StoredSoakRequest): { reason: string; obsolete?: true } | null => {
    if (row.startedAt !== undefined) return { reason: 'check in progress' };
    const bulk = row.source === 'sweep' || row.source === 'now';
    const canRetire =
      bulk && !row.pendingReport && fetchedSince !== undefined && row.queuedAt <= fetchedSince;
    const stream = streams.get(row.streamId);
    if (stream?.is_stale) return { reason: 'stream is stale in catalogue' };
    if (stream?.streamHash && row.streamHash && stream.streamHash !== row.streamHash) {
      return { reason: 'stream identity changed', ...(canRetire && { obsolete: true }) };
    }
    if (!stream) {
      const removed = completeIds && completeIds.size > 0 && !completeIds.has(row.streamId);
      return removed && canRetire
        ? { reason: 'stream removed from inventory', obsolete: true }
        : { reason: 'stream unavailable in catalogue' };
    }
    if ((bulk || row.streamHash) && (!row.streamHash || !stream.streamHash)) {
      return { reason: 'stream identity unverified; queue the current stream again' };
    }
    if (bulk && !managed.has(row.streamId)) return { reason: 'outside the managed catalogue' };
    if (!providers.has(stream.providerId)) return { reason: 'provider unavailable in catalogue' };
    return null;
  };
}

interface SoakContext {
  /** The content ledger must start over when the programme changes. */
  content: string | null;
  end: number;
}

export function eventContentContext(programme: Programme): string {
  return JSON.stringify([programme.tvgId, programme.start.getTime()]);
}

export function soakEligibility(
  channels: Channel[],
  groupNames: Map<number, string>,
  eligibility: Eligibility,
  epgRows: Parameters<typeof currentProgrammes>[0],
  now: Date,
  gridExpiresAt: number | null,
  pauses?: ReadonlyMap<number, number | null>,
) {
  const programmes = currentProgrammes(epgRows, now);
  const upcoming = nextProgrammeStarts(epgRows, now);
  const byChannel = new Map<number, SoakContext | SoakHold>();
  const byStream = new Map<number, SoakContext | SoakHold>();
  const linear = { content: null, end: Infinity };
  for (const channel of channels) {
    const groupName = groupNames.get(channel.groupId ?? -1);
    const policy = eligibility.policyFor(channel.groupId, groupName);
    if (policy.mode === NEVER || (channel.hidden_from_output && policy.mode !== AFTER_EPG_START))
      continue;

    const pausedUntil = pauses?.get(channel.id);
    const programme = programmes.get(channel.tvgId);
    let context: SoakContext | SoakHold = programme?.isLive
      ? { content: eventContentContext(programme), end: programme.end.getTime() }
      : linear;
    if (pausedUntil !== undefined) {
      context = { reason: 'channel paused', retryAt: pausedUntil };
    } else if (policy.mode === AFTER_EPG_START) {
      const verdict = eligibility.allows(
        channel.groupId,
        channel.tvgId,
        programmes,
        now,
        groupName,
        upcoming,
      );
      if (!verdict.allowed) {
        context = {
          reason: describeVerdict(verdict),
          retryAt: verdict.eligibleAt ?? gridExpiresAt,
        };
      } else {
        context = {
          content: eventContentContext(programme!),
          end: Math.min(
            programme!.end.getTime(),
            programme!.start.getTime() + policy.windowMinutes * 60_000,
          ),
        };
      }
    }
    byChannel.set(channel.id, context);
    for (const id of channel.streams) {
      const previous = byStream.get(id);
      if ('reason' in context) {
        if (
          previous &&
          (!('reason' in previous) ||
            (previous.retryAt ?? Infinity) <= (context.retryAt ?? Infinity))
        )
          continue;
      } else if (
        channel.hidden_from_output ||
        (previous && 'content' in previous && previous.end >= context.end)
      ) {
        continue;
      }
      byStream.set(id, context);
    }
  }
  return {
    programmes,
    upcoming,
    channel: (id: number) => byChannel.get(id) ?? linear,
    request(row: StoredSoakRequest) {
      const pausedUntil = row.channelId === null ? undefined : pauses?.get(row.channelId);
      if (pausedUntil !== undefined) return { reason: 'channel paused', retryAt: pausedUntil };
      // A channel request or playback report must wait for that channel.
      // A stream request or catalogue sweep can use any eligible attachment.
      const scoped = row.source === 'manual' || row.source === 'diagnostic';
      return (
        (scoped && row.channelId !== null ? byChannel.get(row.channelId) : undefined) ??
        byStream.get(row.streamId) ??
        linear
      );
    },
  };
}
