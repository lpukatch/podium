import type { LiveChannel } from './dispatcharr';
import type { ConnectEventRow } from './store';

const MAX_VIEWER_SAMPLE_AGE_MS = 30_000;
const CHANNEL_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AUTOMATIC_SWITCH_REASONS = new Set([
  'buffering_timeout',
  'max_retries_exceeded',
  'health_monitor',
]);

/** Match a channel and stream from a webhook to recent, confirmed viewer playback. */
export function viewerPlaybackMatcher(
  previous: { at: number; channels: LiveChannel[] } | null,
  now: number,
): ((channelKey: string, streamId: number) => boolean) | null {
  if (!previous || now - previous.at > MAX_VIEWER_SAMPLE_AGE_MS) return null;
  const watched = new Map<string, number>();
  for (const channel of previous.channels) {
    if (
      CHANNEL_UUID.test(channel.key) &&
      channel.viewerConfirmed &&
      channel.startedAt !== null &&
      channel.startedAt > 0 &&
      channel.startedAt <= previous.at &&
      channel.streamId !== null &&
      Number.isSafeInteger(channel.streamId) &&
      channel.streamId > 0
    ) {
      watched.set(channel.key.toLowerCase(), channel.streamId);
    }
  }
  if (watched.size === 0) return null;
  return (channelKey, streamId) => watched.get(channelKey.toLowerCase()) === streamId;
}

/** Webhooks identify the failure; a recent status poll identifies viewer playback. */
export function viewerDiagnosticTargets(
  events: ConnectEventRow[],
  previous: { at: number; channels: LiveChannel[] } | null,
  now: number,
): number[] {
  const matches = viewerPlaybackMatcher(previous, now);
  if (!previous || !matches) return [];
  const targets = new Set<number>();
  for (const event of events) {
    if (event.receivedAt < previous.at || event.receivedAt > now) continue;
    const isSwitch = event.event === 'stream_switch';
    if (
      isSwitch
        ? !AUTOMATIC_SWITCH_REASONS.has(event.reason)
        : event.event !== 'channel_error' || event.reason !== 'buffering_timeout'
    ) {
      continue;
    }
    const failed = isSwitch ? event.previousStreamId : event.streamId;
    if (
      failed === null ||
      (isSwitch && failed === event.streamId) ||
      !matches(event.channelKey, failed)
    ) {
      continue;
    }
    targets.add(failed);
  }
  return [...targets];
}
