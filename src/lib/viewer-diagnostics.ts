import type { LiveChannel } from './dispatcharr';
import type { ConnectEventRow } from './store';

const MAX_VIEWER_SAMPLE_AGE_MS = 30_000;
const CHANNEL_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AUTOMATIC_SWITCH_REASONS = new Set([
  'buffering_timeout',
  'max_retries_exceeded',
  'health_monitor',
]);

/** Webhooks identify the failure; a recent status poll identifies viewer playback. */
export function viewerDiagnosticTargets(
  events: ConnectEventRow[],
  previous: { at: number; channels: LiveChannel[] } | null,
  now: number,
): number[] {
  if (!previous || now - previous.at > MAX_VIEWER_SAMPLE_AGE_MS) return [];
  const watched = new Map<string, number>();
  for (const channel of previous.channels) {
    if (
      CHANNEL_UUID.test(channel.key) &&
      channel.viewerConfirmed &&
      channel.startedAt !== null &&
      channel.startedAt > 0 &&
      channel.startedAt <= previous.at &&
      channel.streamId !== null
    ) {
      watched.set(channel.key.toLowerCase(), channel.streamId);
    }
  }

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
      !Number.isSafeInteger(failed) ||
      failed <= 0 ||
      (isSwitch && failed === event.streamId) ||
      watched.get(event.channelKey.toLowerCase()) !== failed
    ) {
      continue;
    }
    targets.add(failed);
  }
  return [...targets];
}
