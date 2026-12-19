import { intentionalLoopKey } from './content-display';
import type { Channel, Stream } from './dispatcharr';
import {
  AFTER_EPG_START,
  assignmentIsRule,
  channelIsAudioOnly,
  type Eligibility,
  NEVER,
} from './eligibility';
import { reorderChannelKey } from './reorder-history';
import { SOAK_CONTENT_EXPIRY_MS, type SoakContentSummary } from './soak-content';

export interface ContentStats {
  content_fault: 0 | 1 | null;
  content_observed_at_ms: number | null;
  content_expires_at_ms: number | null;
}

export const UNKNOWN_CONTENT: ContentStats = {
  content_fault: null,
  content_observed_at_ms: null,
  content_expires_at_ms: null,
};

/** Only one unconditional, Teamarr-managed video context can supply global evidence. */
export function contentScopes(
  source: string,
  channels: Channel[],
  groupNames: Map<number, string>,
  eligibility: Eligibility,
  holds: ReadonlyMap<string, unknown>,
) {
  const byStream = new Map<number, Channel | null>();
  for (const channel of channels) {
    for (const id of new Set(channel.streams)) {
      byStream.set(id, byStream.has(id) ? null : channel);
    }
  }
  return (stream: Pick<Stream, 'id' | 'streamHash'>): string | undefined => {
    const channel = byStream.get(stream.id);
    if (!channel || channel.hidden_from_output || !stream.streamHash) return;
    const policy = eligibility.policyFor(channel.groupId, groupNames.get(channel.groupId ?? -1));
    if (
      policy.mode === NEVER ||
      policy.mode === AFTER_EPG_START ||
      channelIsAudioOnly(policy, channel) ||
      !(policy.measureOnly || assignmentIsRule(policy.mode))
    ) {
      return;
    }
    const key = reorderChannelKey(source, channel.uuid || `id:${channel.id}`);
    if (
      holds.has(`${key}:${intentionalLoopKey(stream)}`) ||
      holds.has(`${key}:loop`) ||
      holds.has(`${key}:freeze`)
    ) {
      return;
    }
    return JSON.stringify([key, channel.groupId, channel.tvgId, policy.mode]);
  };
}

export function contentStats(summary: SoakContentSummary | undefined, now: number): ContentStats {
  const confirmed = [summary?.loop, summary?.freeze]
    .filter(
      (fault): fault is NonNullable<SoakContentSummary['freeze']> =>
        fault !== undefined &&
        fault.state === 'confirmed' &&
        fault.observedAt <= now &&
        fault.expiresAt > now,
    )
    .sort((a, b) => b.expiresAt - a.expiresAt)[0];
  if (confirmed) {
    return {
      content_fault: 1,
      content_observed_at_ms: confirmed.observedAt,
      content_expires_at_ms: confirmed.expiresAt,
    };
  }
  const clear = summary?.state === 'clear' ? summary.clear : undefined;
  if (clear && clear.observedAt <= now && clear.observedAt + SOAK_CONTENT_EXPIRY_MS > now) {
    return {
      content_fault: 0,
      content_observed_at_ms: clear.observedAt,
      content_expires_at_ms: clear.observedAt + SOAK_CONTENT_EXPIRY_MS,
    };
  }
  return UNKNOWN_CONTENT;
}
