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
import {
  SOAK_CONTENT_EXPIRY_MS,
  SOAK_FAULT_MAX_HOLD_MS,
  type SoakContentSummary,
  soakFaultHoldMs,
} from './soak-content';

export interface ContentStats {
  content_evidence_version: 1 | null;
  content_stream_hash: string | null;
  content_fault: 0 | 1 | null;
  content_observed_at_ms: number | null;
  content_expires_at_ms: number | null;
}

export const UNKNOWN_CONTENT: ContentStats = {
  content_evidence_version: null,
  content_stream_hash: null,
  content_fault: null,
  content_observed_at_ms: null,
  content_expires_at_ms: null,
};

function validWindow(observedAt: number, expiresAt: number, now: number): boolean {
  return (
    Number.isSafeInteger(observedAt) &&
    Number.isSafeInteger(expiresAt) &&
    observedAt > 0 &&
    observedAt <= now &&
    now < expiresAt &&
    // Published windows are written by this worker from evidence whose hold is
    // ladder-bounded; the widest window any evidence may claim is the cap.
    expiresAt <= observedAt + SOAK_FAULT_MAX_HOLD_MS
  );
}

/** A later probe must not carry older, expired advisory fields into a fresh stats update. */
export function readPublishedContentStats(
  stats: Record<string, unknown>,
  streamHash: string,
  now: number,
): ContentStats {
  const { content_evidence_version, content_fault, content_observed_at_ms, content_expires_at_ms } =
    stats;
  if (
    !streamHash ||
    stats.content_stream_hash !== streamHash ||
    content_evidence_version !== 1 ||
    (content_fault !== 0 && content_fault !== 1) ||
    typeof content_observed_at_ms !== 'number' ||
    typeof content_expires_at_ms !== 'number' ||
    !validWindow(content_observed_at_ms, content_expires_at_ms, now)
  )
    return UNKNOWN_CONTENT;
  return {
    content_evidence_version,
    content_stream_hash: streamHash,
    content_fault,
    content_observed_at_ms,
    content_expires_at_ms,
  };
}

/** Only one unconditional, Teamarr-managed video context can supply global evidence. */
export function contentScopes(
  source: string,
  channels: Channel[],
  groupNames: Map<number, string>,
  eligibility: Eligibility,
  holds: ReadonlyMap<string, unknown>,
  contextFor?: (channel: Channel) => string | null | undefined,
) {
  const byStream = new Map<number, Channel | null>();
  for (const channel of channels) {
    for (const id of new Set(channel.streams)) {
      byStream.set(id, byStream.has(id) ? null : channel);
    }
  }
  return (
    stream: Pick<Stream, 'id' | 'streamHash'>,
    sampledContext: string | null = null,
  ): string | undefined => {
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
    const context = contextFor ? contextFor(channel) : sampledContext;
    if (context === undefined) return;
    return JSON.stringify([key, channel.groupId, channel.tvgId, policy.mode, context]);
  };
}

export function contentStats(
  summary: SoakContentSummary | undefined,
  now: number,
  streamHash: string | undefined,
): ContentStats {
  if (!streamHash) return UNKNOWN_CONTENT;
  const identity = { content_evidence_version: 1 as const, content_stream_hash: streamHash };
  const confirmed = [summary?.loop, summary?.freeze]
    .filter(
      (fault): fault is NonNullable<SoakContentSummary['freeze']> =>
        fault !== undefined &&
        fault.state === 'confirmed' &&
        fault.observedAt <= now &&
        now < fault.expiresAt &&
        fault.expiresAt <= fault.observedAt + soakFaultHoldMs(fault.tiers),
    )
    .sort((a, b) => b.expiresAt - a.expiresAt)[0];
  if (confirmed) {
    return {
      ...identity,
      content_fault: 1,
      content_observed_at_ms: confirmed.observedAt,
      content_expires_at_ms: confirmed.expiresAt,
    };
  }
  const clear = summary?.state === 'clear' ? summary.clear : undefined;
  if (clear && validWindow(clear.observedAt, clear.observedAt + SOAK_CONTENT_EXPIRY_MS, now)) {
    return {
      ...identity,
      content_fault: 0,
      content_observed_at_ms: clear.observedAt,
      content_expires_at_ms: clear.observedAt + SOAK_CONTENT_EXPIRY_MS,
    };
  }
  return UNKNOWN_CONTENT;
}
