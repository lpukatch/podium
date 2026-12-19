/**
 * The live catalogue as the Teamarr scorer wants to see it.
 *
 * Lifted out of the rule-check route once the Teamarr push needed the same
 * thing: the push runs the check twice -- once on the rules Teamarr is running
 * and once on the set about to replace them -- and a second copy of this
 * assembly is the one bug that would make the comparison meaningless while
 * looking right, because the two sides would be scoring different populations.
 */

import { loadConfig } from './config';
import { intentionalLoopKey } from './content-display';
import {
  AFTER_EPG_START,
  assignmentIsRule,
  channelIsAudioOnly,
  Eligibility,
  NEVER,
} from './eligibility';
import { resolveOrdering } from './ordering';
import { reorderChannelKey } from './reorder-history';
import { channelResolutionCeiling, channelResolutionFloor } from './resolution';
import type { RankStrategy } from './scoring';
import {
  channelCeilings,
  channelFloors,
  groupPatterns,
  ordering,
  policies,
  type Snapshot,
} from './server/state';
import { resolveEnv } from './settings';
import { SOAK_CONTENT_EXPIRY_MS, type SoakContentSummary } from './soak-content';
import type { Store } from './store';
import { type ChannelInput, factsFor, type StreamFacts } from './teamarr';
import { type MatchIndex, matchKey } from './teamarr-match';

export interface CheckInputs {
  channels: ChannelInput[];
  strategy: RankStrategy;
}

export function confirmedContentFault(
  health: SoakContentSummary | undefined,
  now: number,
): boolean {
  return [health?.loop, health?.freeze].some(
    (fault) =>
      fault?.state === 'confirmed' &&
      fault.observedAt <= now &&
      fault.expiresAt > now &&
      fault.expiresAt <= fault.observedAt + SOAK_CONTENT_EXPIRY_MS,
  );
}

/** Manual comparison only. A global stat cannot represent conflicting channel policies. */
export function attachContentPreview(
  snap: Snapshot,
  channels: ChannelInput[],
  store: Store,
  source: string,
) {
  const now = Date.now();
  const byId = new Map(snap.streams.map((s) => [s.id, s]));
  const catalogue = new Map(snap.channels.map((c) => [c.id, c]));
  const groups = new Map(snap.groups.map((g) => [g.id, g.name]));
  const eligibility = new Eligibility(policies(), undefined, groupPatterns());
  const uses = new Map<number, number>();
  for (const channel of snap.channels) {
    for (const id of channel.streams) uses.set(id, (uses.get(id) ?? 0) + 1);
  }
  const managed = channels.filter((c) => c.managed && !c.audioOnly);
  const ids = new Set(managed.flatMap((c) => c.streams.map((s) => s.facts.streamId)));
  const soaks = store.soakResults([...ids], byId);
  const holds = store.attentionHolds(now);
  for (const input of managed) {
    const channel = catalogue.get(input.channelId);
    if (!channel || channel.streams[0] === undefined) continue;
    const faults = new Set<number>();
    input.preview = { catalogueFirst: channel.streams[0], catalogueAt: snap.fetchedAt, faults };
    const policy = eligibility.policyFor(channel.groupId, groups.get(channel.groupId ?? -1));
    if (policy.mode === NEVER || policy.mode === AFTER_EPG_START) continue;
    const key = reorderChannelKey(source, channel.uuid || `id:${channel.id}`);
    if (holds.has(`${key}:loop`) || holds.has(`${key}:freeze`)) continue;
    for (const {
      facts: { streamId },
    } of input.streams) {
      const stream = byId.get(streamId);
      if (
        !stream?.streamHash ||
        stream.is_stale ||
        uses.get(streamId) !== 1 ||
        holds.has(`${key}:${intentionalLoopKey(stream)}`)
      )
        continue;
      const soak = soaks.get(streamId);
      if (!soak?.diagnostics?.contentContext && confirmedContentFault(soak?.contentHealth, now)) {
        faults.add(streamId);
      }
    }
  }
}

/**
 * Build one `ChannelInput` per channel worth judging.
 *
 * Unmeasured streams are left out rather than ranked last: this report is about
 * where rules disagree with a measurement, and a stream nobody has probed
 * cannot disagree with anything -- including it would manufacture findings out
 * of what Podium has said least about.
 *
 * Teamarr's own attach-time state is filled in afterwards, by `applyMatches`.
 * It cannot be gathered here: reading it costs one HTTP call per channel, and
 * which channels are worth paying for is what this function works out.
 */
export function checkInputs(snap: Snapshot, store: Store): CheckInputs {
  // Stored settings on top of the environment, as every other reader of a
  // settable value does: the bitrate floor can be changed in Settings, and a
  // floor read from the environment alone scored both rule sets against a
  // number the ranking itself had stopped using.
  const config = loadConfig(resolveEnv(process.env, store.settings()));
  const providerNames = new Map(snap.providers.map((p) => [p.id, p.name]));
  const groupNames = new Map(snap.groups.map((g) => [g.id, g.name]));
  const strategy = resolveOrdering(ordering(), providerNames, config.PODIUM_MIN_BITRATE_KBPS);
  // Audio-only channels rank on audio, so ranking them as video would report
  // every radio channel as a disagreement with itself.
  const eligibility = new Eligibility(policies(), undefined, groupPatterns());
  const floors = channelFloors();
  const ceilings = channelCeilings();
  const streamById = new Map(snap.streams.map((s) => [s.id, s]));

  // Every verdict in one read rather than per channel: a stream on several
  // channels is one row, and the chunking already lives in the store. The
  // ledger read beside it for the same reason -- the stats each row is scored
  // against must carry the same stability view a publish would write.
  const verdicts = store.verdicts([...new Set(snap.channels.flatMap((c) => c.streams))]);
  const stability = store.stabilityRecords();

  const channels: ChannelInput[] = [];
  for (const channel of snap.channels) {
    if (channel.hidden_from_output) continue;
    const groupName = channel.groupId === null ? undefined : groupNames.get(channel.groupId);
    const policy = eligibility.policyFor(channel.groupId, groupName);

    const streams: Array<{ facts: StreamFacts; stepOrder: number }> = [];
    channel.streams.forEach((streamId, position) => {
      const stream = streamById.get(streamId);
      const verdict = verdicts.get(streamId);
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
      });
    });

    if (streams.length < 2) continue;
    channels.push({
      channelId: channel.id,
      channelName: channel.name,
      audioOnly: channelIsAudioOnly(policy, channel),
      // Teamarr orders what it creates: the groups marked measure-only, or
      // ranked off their own assignment. Its rules reach nothing else.
      managed: Boolean(policy.measureOnly) || assignmentIsRule(policy.mode),
      minResolution: channelResolutionFloor(floors, channel.id, policy.minResolution),
      maxResolution: channelResolutionCeiling(ceilings, channel.id, policy.maxResolution),
      preferredAudioLanguage: policy.preferredAudioLanguage,
      streams,
    });
  }

  return { channels, strategy };
}

/**
 * Fill in what Teamarr knows about each stream, once it has been read.
 *
 * In place, on facts that were built moments ago and nothing else holds. The
 * alternative is assembling the whole thing twice -- once to learn which
 * channels are worth an HTTP call and once to use the answer -- and a second
 * assembly is precisely the bug the module comment warns about.
 *
 * A stream missing from the index is left with no `match`, and reads as neither
 * an EPG match nor an event. That is the same answer Teamarr gives for a row it
 * does not hold, which is what a stream Podium can see and Teamarr has not
 * attached actually is. What it must not be confused with is a run where
 * nothing was read at all -- that is `matchKnown`, and it belongs to the run,
 * not the stream.
 */
export function applyMatches(channels: ChannelInput[], match: MatchIndex): void {
  for (const channel of channels) {
    for (const { facts } of channel.streams) {
      facts.match = match.get(matchKey(channel.channelId, facts.streamId));
    }
  }
}

/** The channels a read should cover: the ones the check will actually score. */
export function scoredChannelIds(channels: ChannelInput[]): number[] {
  return channels.filter((channel) => channel.managed).map((channel) => channel.channelId);
}
