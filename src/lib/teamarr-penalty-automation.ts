import { normaliseBaseUrl } from './base-url';
import type { Config } from './config';
import { intentionalLoopKey } from './content-display';
import { contentScopes } from './content-stats';
import type { EpgRow } from './eligibility';
import { Eligibility } from './eligibility';
import { TARGETED_SOAK_SECONDS } from './playback-reports';
import { reorderChannelKey } from './reorder-history';
import { readProgrammeGuide } from './server/programme-guide';
import { groupPatterns, policies, type Snapshot, snapshot } from './server/state';
import { SOAK_CONTENT_EXPIRY_MS, SOAK_CONTENT_RETRY_MS } from './soak-content';
import { soakEligibility } from './soak-eligibility';
import type { Store } from './store';
import { type ChannelStreamRow, TeamarrApiError, TeamarrClient } from './teamarr-client';
import { readMatches } from './teamarr-match';
import {
  queueTeamarrPenalty,
  reconcileTeamarrPenalties,
  type TeamarrPenalty,
} from './teamarr-penalties';
import { confirmedContentKinds } from './teamarr-penalty-preview';

export function teamarrPenaltiesEnabled(config: Config): boolean {
  return config.PODIUM_TEAMARR_CONTENT_PENALTIES && !config.PODIUM_DRY_RUN;
}

export function teamarrPenaltyRecovered(store: Store, row: TeamarrPenalty): boolean {
  if (!row.evidence.scopeKey) return false;
  const source = reorderChannelKey(row.source, undefined);
  const recoveredAt = store.scopedContent(
    source,
    row.stream.id,
    row.stream.streamHash,
    row.evidence.scopeKey,
    Date.now(),
  )?.recoveredAt?.[row.evidence.kind];
  return (recoveredAt ?? 0) > row.evidence.observedAt;
}

export function sameLineup(left: number[], right: number[]): boolean {
  return (
    left.length === right.length &&
    new Set(left).size === left.length &&
    new Set(right).size === right.length &&
    left.every((id) => right.includes(id))
  );
}

function configuredPenalty(config: Config, kind: 'loop' | 'freeze') {
  const points =
    kind === 'loop' ? config.PODIUM_TEAMARR_LOOP_PENALTY : config.PODIUM_TEAMARR_FREEZE_PENALTY;
  return Number.isInteger(points) && points >= -100_000 && points <= -1 ? points : -9999;
}

/** A tie or an unverified winner is not enough evidence to publish a global rule. */
export function projectedFirst(
  rows: ChannelStreamRow[],
  target: number,
  points: number,
  currentRule?: string,
): number | undefined {
  const scores = rows.map((row) => ({
    id: row.dispatcharrStreamId,
    points:
      (row.ordering?.points ?? NaN) +
      (row.dispatcharrStreamId === target &&
      (!currentRule || !row.ordering?.matchedValues.includes(currentRule))
        ? points
        : 0),
  }));
  if (scores.some((row) => !Number.isFinite(row.points) || Math.abs(row.points) >= 499_999)) return;
  scores.sort((a, b) => b.points - a.points);
  const [first, next] = scores;
  if (first && next && first.id !== target && first.points > next.points) return first.id;
}

function storedControlsBlock(
  store: Store,
  penalty: Pick<TeamarrPenalty, 'target' | 'stream' | 'evidence'>,
) {
  const control = store.teamarrPenaltyControl(penalty);
  return Boolean(
    control && (control.exempt || control.suppressedAt >= penalty.evidence.observedAt),
  );
}

/** Queue normal, paced soaks. Never open a new viewer or bypass the worker's sampling limit. */
export function requestPenaltyRecheck(
  store: Store,
  penalty: TeamarrPenalty,
  catalogue: Snapshot | null,
  now = Date.now(),
) {
  const stream = catalogue?.streams.find(({ id }) => id === penalty.stream.id);
  const channelId = penalty.scope.channelIds[0];
  if (
    penalty.state !== 'active' ||
    storedControlsBlock(store, penalty) ||
    penalty.expiresAt <= now ||
    !stream ||
    stream.is_stale ||
    stream.streamHash !== penalty.stream.streamHash ||
    stream.providerId !== penalty.stream.providerId ||
    stream.name !== penalty.stream.name ||
    !catalogue?.channels.some(
      (channel) => channel.id === channelId && channel.streams.includes(stream.id),
    )
  ) {
    return false;
  }
  store.queueSoaks(
    [
      {
        streamId: penalty.stream.id,
        channelId,
        seconds: TARGETED_SOAK_SECONDS,
      },
    ],
    'diagnostic',
  );
  return true;
}

function planExecution(
  config: Config,
  store: Store,
  catalogue: Snapshot,
  guide: EpgRow[] | null,
  lineups: ReadonlyMap<number, ChannelStreamRow[]>,
  ids: number[],
  target: string,
  rows: TeamarrPenalty[],
  now: number,
) {
  const source = config.DISPATCHARR_URL;
  const sourceKey = reorderChannelKey(source, undefined);
  const identity = new Map(catalogue.streams.map((s) => [s.id, s]));
  const channelById = new Map(catalogue.channels.map((c) => [c.id, c]));
  const groupNames = new Map(catalogue.groups.map((g) => [g.id, g.name]));
  const eligibility = new Eligibility(policies(), undefined, groupPatterns());
  const contexts = soakEligibility(
    catalogue.channels,
    groupNames,
    eligibility,
    guide ?? [],
    new Date(now),
    null,
  );
  const holds = store.attentionHolds(now);
  const scopeFor = contentScopes(
    source,
    catalogue.channels,
    groupNames,
    eligibility,
    holds,
    (channel) => {
      const context = contexts.channel(channel.id);
      if ('reason' in context || context.content !== null || (channel.tvgId && !guide)) return;
      return null;
    },
  );
  const duration = config.PODIUM_TEAMARR_PENALTY_MINUTES;
  const lifetime =
    (Number.isInteger(duration) && duration >= 5 && duration <= 30 ? duration : 30) * 60_000;
  const pending = new Map(rows.map((row) => [row.stream.id, row]));
  const soaks = store.soakResults(ids, identity, { now });
  const authorized = new Map<number, TeamarrPenalty['evidence']>();
  const remove = new Set<number>();
  const remoteChannels = new Map<number, number[]>();
  const names = new Map<string, number>();
  for (const stream of catalogue.streams) {
    const name = stream.name.toLowerCase();
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  for (const [channelId, lineup] of lineups) {
    for (const row of lineup) {
      const id = row.dispatcharrStreamId;
      const assignments = remoteChannels.get(id) ?? [];
      assignments.push(channelId);
      remoteChannels.set(id, assignments);
    }
  }
  for (const id of ids) {
    const stream = identity.get(id);
    const prior = pending.get(id);
    if (prior && storedControlsBlock(store, prior)) {
      remove.add(id);
      continue;
    }
    const scopeKey = stream && scopeFor(stream);
    const attached = remoteChannels.get(id) ?? [];
    const channel = attached.length === 1 ? channelById.get(attached[0]!) : undefined;
    const lineup = channel ? lineups.get(channel.id) : undefined;
    if (
      !stream ||
      stream.is_stale ||
      !scopeKey ||
      !channel ||
      !lineup ||
      soaks.get(id)?.holdingScreenMatch ||
      names.get(stream.name.toLowerCase()) !== 1 ||
      !sameLineup(
        channel.streams,
        lineup.map((row) => row.dispatcharrStreamId),
      ) ||
      lineup.some((row) => row.ordering?.scope !== 'Global') ||
      (prior &&
        (prior.scope.channelIds[0] !== channel.id ||
          prior.stream.streamHash !== stream.streamHash ||
          prior.stream.providerId !== stream.providerId ||
          prior.stream.name !== stream.name))
    ) {
      remove.add(id);
      continue;
    }
    const health = store.scopedContent(sourceKey, stream.id, stream.streamHash, scopeKey, now);
    const kind =
      prior?.evidence.kind ??
      confirmedContentKinds(health, now).find(
        (kind) => health?.[kind]?.observedAt === health?.lastObservedAt,
      );
    if (!kind) continue;
    const rechecked = prior && (health?.recoveredAt?.[kind] ?? 0) > prior.evidence.observedAt;
    if (rechecked || (prior?.evidence.scopeKey && prior.evidence.scopeKey !== scopeKey)) {
      remove.add(id);
      continue;
    }
    const fault = health?.[kind];
    const fresh =
      fault?.state === 'confirmed' &&
      fault.observedAt === health?.lastObservedAt &&
      fault.observedAt <= now &&
      fault.expiresAt > now;
    if (
      (!prior && !fresh) ||
      ((!prior || prior.state === 'queued') &&
        (channel.streams[0] !== id || stream.currentViewers > 0))
    ) {
      if (prior) remove.add(id);
      continue;
    }
    const evidence =
      fresh &&
      (!prior ||
        (fault.observedAt >= prior.evidence.observedAt + SOAK_CONTENT_RETRY_MS &&
          fault.observedAt < prior.expiresAt))
        ? { kind, observationId: health.lastObservationId, observedAt: fault.observedAt, scopeKey }
        : prior?.evidence;
    if (!evidence || storedControlsBlock(store, { target, stream, evidence })) continue;
    const expiresAt =
      evidence === prior?.evidence ? prior.expiresAt : evidence.observedAt + lifetime;
    if (
      expiresAt <= now ||
      (contexts.upcoming.nextLive.get(channel.tvgId) ?? Infinity) < expiresAt
    ) {
      remove.add(id);
      continue;
    }
    const points = prior?.rule.points ?? configuredPenalty(config, kind);
    const first = projectedFirst(lineup, id, points, prior?.rule.value);
    const verdict = first === undefined ? undefined : store.verdicts([first], identity).get(first);
    const alternative = first === undefined ? undefined : identity.get(first);
    const alternativeHealth =
      first === undefined ? undefined : store.soakResults([first], identity, { now }).get(first);
    if (
      !first ||
      !alternative ||
      alternative.is_stale ||
      !verdict?.alive ||
      !verdict.result.alive ||
      verdict.result.black ||
      verdict.audioOnly ||
      !(verdict.result.height > 0) ||
      verdict.probedAt > now ||
      now - verdict.probedAt > Math.min(config.PODIUM_LIVE_TTL_MS, SOAK_CONTENT_EXPIRY_MS) ||
      alternativeHealth?.holdingScreenMatch ||
      alternativeHealth?.contentHealth?.loop ||
      alternativeHealth?.contentHealth?.freeze
    ) {
      remove.add(id);
      continue;
    }
    const expected = {
      channelId: channel.id,
      channelName: channel.name,
      streamIds: channel.streams,
      first,
    };
    if (!prior) {
      if (
        !queueTeamarrPenalty(
          store,
          {
            target,
            source,
            stream: {
              id,
              name: stream.name,
              streamHash: stream.streamHash,
              providerId: stream.providerId,
            },
            scope: { kind: 'global', channelIds: [channel.id], programme: null },
            evidence,
            expiresAt,
            expected,
          },
          catalogue.fetchedAt,
          points,
        )
      )
        continue;
    } else if (prior.state === 'active' || prior.state === 'queued' || prior.state === 'adding') {
      const sameWinner = prior.expected?.first === expected.first;
      const installedAt = prior.installedAt ?? Infinity;
      const orderVerifiedAt =
        catalogue.fetchedAt > installedAt
          ? channel.streams[0] === first
            ? catalogue.fetchedAt
            : undefined
          : sameWinner
            ? prior.orderVerifiedAt
            : undefined;
      const ownRow = lineup.find((row) => row.dispatcharrStreamId === id);
      const teamarrRescoredAt =
        ownRow?.ordering?.matchedValues.includes(prior.rule.value) &&
        lineup.every((row) => row.ordering?.priority === row.ordering?.expectedPriority)
          ? now
          : sameWinner
            ? prior.teamarrRescoredAt
            : undefined;
      store.saveTeamarrPenalty({
        ...prior,
        evidence,
        expiresAt,
        expected,
        orderVerifiedAt,
        teamarrRescoredAt,
      });
    }
    authorized.set(id, evidence);
  }
  return {
    eligible: authorized.size,
    shouldRemove: (row: TeamarrPenalty) => remove.has(row.stream.id),
    allowAdd: (row: TeamarrPenalty, at: number) => {
      const evidence = authorized.get(row.stream.id);
      const channel = channelById.get(row.scope.channelIds[0]!);
      if (
        !evidence?.scopeKey ||
        !channel ||
        channel.streams[0] !== row.stream.id ||
        (identity.get(row.stream.id)?.currentViewers ?? Infinity) > 0 ||
        evidence.observationId !== row.evidence.observationId ||
        at - catalogue.fetchedAt >= 60_000
      )
        return false;
      const key = reorderChannelKey(source, channel.uuid || `id:${channel.id}`);
      const currentHolds = store.attentionHolds(at);
      if (
        currentHolds.has(`${key}:loop`) ||
        currentHolds.has(`${key}:freeze`) ||
        currentHolds.has(`${key}:${intentionalLoopKey(row.stream)}`)
      )
        return false;
      const latest = store.scopedContent(
        sourceKey,
        row.stream.id,
        row.stream.streamHash,
        evidence.scopeKey,
        at,
      );
      return (
        latest?.lastObservationId === evidence.observationId &&
        latest[evidence.kind]?.state === 'confirmed'
      );
    },
  };
}

class PenaltyAuditReadError extends Error {}

async function readAuditInput<T>(label: string, result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (error) {
    const diagnosis = error instanceof TeamarrApiError ? ` ${error.diagnosis}` : '';
    throw new PenaltyAuditReadError(`Could not read ${label}.${diagnosis}`, { cause: error });
  }
}

export async function runTeamarrPenaltyAutomation(
  store: Store,
  config: Config,
  shouldAbort: () => boolean,
  enabledNow: () => boolean,
) {
  const url = config.PODIUM_TEAMARR_URL;
  const target = normaliseBaseUrl(url, 'Teamarr');
  const source = config.DISPATCHARR_URL;
  const client = new TeamarrClient(url);
  const rows = store
    .teamarrPenalties(target)
    .filter(({ state }) => state !== 'removed' && state !== 'conflict');
  const now = Date.now();
  const sourceKey = reorderChannelKey(source, undefined);
  const ids = [
    ...new Set([
      ...store.recentScopedContentIds(sourceKey, now - SOAK_CONTENT_EXPIRY_MS),
      ...rows.filter(({ state }) => state !== 'removing').map((row) => row.stream.id),
    ]),
  ];
  let options: Partial<Parameters<typeof reconcileTeamarrPenalties>[1]> = {};
  let catalogue: Snapshot | null = null;
  let status = 'No fresh confirmation to consider.';
  try {
    if (enabledNow() && !shouldAbort()) {
      if (ids.length) {
        const [snap, guide, settings, inventory, noScopedRules] = await Promise.all([
          readAuditInput('the Dispatcharr catalogue', snapshot(true)),
          readProgrammeGuide(config, { allowStale: false }),
          readAuditInput('Teamarr ordering settings', client.orderingSettings()),
          readAuditInput('Teamarr managed channels', client.managedChannels(true)),
          readAuditInput('Teamarr scoped rules', client.hasNoScopedRules()),
        ]);
        catalogue = snap;
        if (
          settings.livePin !== false ||
          settings.streamCap !== 0 ||
          !noScopedRules ||
          settings.rules.some(
            (rule) =>
              (rule.mode !== 'score' && rule.type !== 'catch_all') ||
              (rule.type === 'stats_metric' && rule.value.includes('content_fault')),
          )
        ) {
          options = { shouldRemove: () => true };
          status =
            'Teamarr uses a live pin, a stream limit, scoped rules, priority bands, or another content penalty.';
        } else if (
          inventory.length &&
          new Set(inventory.map((row) => row.dispatcharrChannelId)).size === inventory.length
        ) {
          const deadline = Date.now() + 40_000;
          const matches = await readMatches(
            client,
            inventory.map((row) => row.dispatcharrChannelId),
            {
              verifiedInventory: inventory,
              maxChannels: inventory.length,
              shouldStop: () => shouldAbort() || !enabledNow() || Date.now() >= deadline,
            },
          );
          const identities = new Map(snap.streams.map((stream) => [stream.id, stream.name]));
          status =
            matches.lineups?.size !== inventory.length && Date.now() >= deadline
              ? `Teamarr lineup review timed out after verifying ${matches.lineups?.size ?? 0} of ${inventory.length} channels.`
              : 'Podium could not verify all Teamarr assignments against Dispatcharr.';
          if (
            !shouldAbort() &&
            enabledNow() &&
            matches.lineups?.size === inventory.length &&
            [...matches.lineups.values()].every((lineup) =>
              lineup.every(
                (row) =>
                  row.ordering && identities.get(row.dispatcharrStreamId) === row.ordering.name,
              ),
            )
          ) {
            const { eligible, ...plan } = planExecution(
              config,
              store,
              snap,
              guide,
              matches.lineups,
              ids,
              target,
              rows,
              Date.now(),
            );
            status = eligible
              ? `${eligible} stream(s) passed the scope and ordering checks.`
              : 'No confirmed stream had a safe scope and a measured replacement.';
            options = {
              checkedRules: settings.rules,
              readBeforeAdd: async () => {
                const [latest, noScopes, managed] = await Promise.all([
                  client.orderingSettings(),
                  client.hasNoScopedRules(),
                  client.managedChannels(true),
                ]);
                return latest.livePin === false &&
                  latest.streamCap === 0 &&
                  noScopes &&
                  managed.length === inventory.length &&
                  managed.every((row) =>
                    inventory.some(
                      (previous) =>
                        previous.id === row.id &&
                        previous.dispatcharrChannelId === row.dispatcharrChannelId,
                    ),
                  )
                  ? latest.rules
                  : null;
              },
              ...plan,
            };
          }
        } else {
          status = 'No unique Teamarr channel inventory was available.';
        }
      }
    }
  } catch (error) {
    const reason =
      error instanceof PenaltyAuditReadError
        ? error.message
        : 'Could not complete the Teamarr penalty audit.';
    status = `${reason} No new rules were authorized.`;
    throw error;
  } finally {
    const remove = options.shouldRemove;
    const add = options.allowAdd;
    if (!shouldAbort() && enabledNow()) store.saveTeamarrPenaltyAudit(target, status);
    await reconcileTeamarrPenalties(store, {
      ...options,
      client,
      catalogue,
      target,
      source,
      shouldAbort,
      shouldRemove: (row) =>
        !enabledNow() || teamarrPenaltyRecovered(store, row) || (remove?.(row) ?? false),
      allowAdd: (row, at) => enabledNow() && (add?.(row, at) ?? false),
    });
  }
}
