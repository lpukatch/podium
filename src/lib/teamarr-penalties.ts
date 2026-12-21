import { randomUUID } from 'node:crypto';
import { normaliseBaseUrl } from './base-url';
import type { Snapshot } from './server/state';
import { SOAK_CONTENT_RETRY_MS } from './soak-content';
import type { Store } from './store';
import { TeamarrClient, type TeamarrRuleRow } from './teamarr-client';
import { exactNameRule, literalRegex } from './teamarr-penalty-preview';
import {
  replaceTeamarrRules,
  sameRule,
  sameRuleSet,
  type TeamarrRuleClient,
} from './teamarr-rule-write';

export interface TeamarrPenalty {
  target: string;
  source: string;
  stream: { id: number; providerId: number; streamHash: string; name: string };
  scope: { kind: 'global'; channelIds: number[]; programme: string | null };
  evidence: {
    observationId: string;
    observedAt: number;
    kind: 'loop' | 'freeze';
    scopeKey?: string;
  };
  createdAt: number;
  expiresAt: number;
  marker: string;
  rule: TeamarrRuleRow;
  state: 'queued' | 'adding' | 'active' | 'removing' | 'removed' | 'conflict';
  updatedAt: number;
  detail?: string;
  expected?: {
    channelId: number;
    channelName: string;
    streamIds: number[];
    first: number;
  };
  installedAt?: number;
  nextCheckAt?: number;
  teamarrRescoredAt?: number;
  orderVerifiedAt?: number;
}

const penaltyPrefix = /^\(\?P<podium_penalty_[a-f0-9]{32}>\)/;

export function isMarkedTeamarrPenalty(rule: { value?: unknown }): boolean {
  return typeof rule.value === 'string' && penaltyPrefix.test(rule.value);
}

/** Queue an intent; only a separate, freshly authorized reconciliation can add it. */
export function queueTeamarrPenalty(
  store: Pick<Store, 'queueTeamarrPenalty'>,
  input: Pick<
    TeamarrPenalty,
    'target' | 'source' | 'stream' | 'scope' | 'evidence' | 'expiresAt' | 'expected'
  >,
  now = Date.now(),
  points?: number,
): boolean {
  if (
    !input.stream.name.trim() ||
    !input.stream.streamHash ||
    !input.scope.channelIds.length ||
    input.scope.programme !== null ||
    !input.evidence.observationId ||
    input.evidence.observedAt > now ||
    input.expiresAt <= now
  )
    return false;
  const marker = `podium_penalty_${randomUUID().replaceAll('-', '')}`;
  const exact = exactNameRule(input.stream.name);
  return store.queueTeamarrPenalty({
    ...input,
    target: normaliseBaseUrl(input.target, 'Teamarr'),
    createdAt: now,
    updatedAt: now,
    state: 'queued',
    marker,
    // An empty named group preserves exact-name matching and survives a Teamarr round-trip.
    rule: { ...exact, points: points ?? exact.points, value: `(?P<${marker}>)${exact.value}` },
  });
}

function orphaned(penalty: TeamarrPenalty, source: string, catalogue: Snapshot | null): boolean {
  if (penalty.source !== source) return true;
  // An outage or an older catalogue is not proof that a stream disappeared.
  if (!catalogue || catalogue.fetchedAt < penalty.createdAt) return false;
  const stream = catalogue.streams.find(({ id }) => id === penalty.stream.id);
  if (
    !stream ||
    stream.is_stale ||
    stream.providerId !== penalty.stream.providerId ||
    stream.streamHash !== penalty.stream.streamHash ||
    stream.name !== penalty.stream.name
  )
    return true;
  if (
    catalogue.streams.some(
      (other) => other.id !== stream.id && other.name.toLowerCase() === stream.name.toLowerCase(),
    )
  )
    return true;
  return !catalogue.channels.some(
    (channel) =>
      penalty.scope.channelIds.includes(channel.id) && channel.streams.includes(stream.id),
  );
}

function unmarkedPenalty(row: TeamarrRuleRow, name: string): boolean {
  const exact = exactNameRule(name);
  const literal = literalRegex(name);
  const value = row.value.replace(penaltyPrefix, '');
  return (
    row.type === 'regex' &&
    row.mode === 'score' &&
    (row.points ?? 0) < 0 &&
    [exact.value, `^${literal}$`, `(?i)^${literal}$`].includes(value)
  );
}

export async function reconcileTeamarrPenalties(
  store: Store,
  {
    target: url,
    source,
    catalogue,
    shouldAbort,
    allowAdd,
    checkedRules,
    readBeforeAdd,
    shouldRemove,
    client = new TeamarrClient(url),
  }: {
    target: string;
    source: string;
    catalogue: Snapshot | null;
    shouldAbort?: () => boolean;
    allowAdd?: (penalty: TeamarrPenalty, now: number) => boolean;
    checkedRules?: TeamarrRuleRow[];
    readBeforeAdd?: () => Promise<TeamarrRuleRow[] | null>;
    shouldRemove?: (penalty: TeamarrPenalty) => boolean;
    client?: TeamarrRuleClient;
  },
) {
  const target = normaliseBaseUrl(url, 'Teamarr');
  const lock = store.tryTeamarrRuleLock(target);
  if (!lock) return;
  try {
    const pending = store
      .teamarrPenalties(target)
      .filter(({ state }) => state !== 'removed' && state !== 'conflict');
    if (!pending.length || shouldAbort?.()) return;
    const before = await client.rules();
    if (!lock.current() || shouldAbort?.()) return;
    const now = Date.now();
    const current = (penalty: TeamarrPenalty) => store.teamarrPenaltyControl(penalty);
    const suppressed = (penalty: TeamarrPenalty) => {
      const control = current(penalty);
      return Boolean(
        control && (control.exempt || control.suppressedAt >= penalty.evidence.observedAt),
      );
    };
    const update = (penalty: TeamarrPenalty, state: TeamarrPenalty['state'], detail?: string) => {
      const at = Date.now();
      const installed = state === 'active' && !penalty.installedAt;
      store.saveTeamarrPenalty({
        ...penalty,
        state,
        detail,
        updatedAt: at,
        ...(installed && { installedAt: at, nextCheckAt: at + SOAK_CONTENT_RETRY_MS }),
      });
    };
    const candidates: TeamarrPenalty[] = [];
    const removes = new Map<TeamarrRuleRow, TeamarrPenalty>();
    for (const penalty of pending) {
      const marked = before.filter((row) => row.value.includes(`<${penalty.marker}>`));
      const [owned] = marked;
      const unmarked = before.some(
        (row) => row !== owned && unmarkedPenalty(row, penalty.stream.name),
      );
      if (marked.length > 1 || (owned && !sameRule(owned, penalty.rule))) {
        update(penalty, 'conflict', 'The ownership marker is duplicated or its rule was edited.');
        continue;
      }
      if (owned && penalty.state === 'queued') {
        update(penalty, 'conflict', 'The marked rule existed before Podium attempted a write.');
        continue;
      }
      const remove =
        penalty.state === 'removing' ||
        penalty.expiresAt <= now ||
        suppressed(penalty) ||
        shouldRemove?.(penalty) ||
        orphaned(penalty, source, catalogue);
      if (owned) {
        if (remove || unmarked) removes.set(owned, penalty);
        else if (penalty.state === 'adding') update(penalty, 'active');
      } else if (penalty.state === 'active' || unmarked) {
        update(
          penalty,
          'conflict',
          'The owned rule is missing or an unowned penalty matches this name.',
        );
      } else if (remove) {
        update(penalty, 'removed');
      } else if (
        catalogue &&
        catalogue.fetchedAt >= penalty.createdAt &&
        (!checkedRules || sameRuleSet(checkedRules, before)) &&
        allowAdd?.(penalty, now)
      ) {
        candidates.push(penalty);
      }
    }
    // A failed addition check must not block cleanup. Re-audit additions against the new rules.
    const adds = removes.size ? [] : candidates;
    if (!adds.length && !removes.size) return;
    const after = [...before.filter((row) => !removes.has(row)), ...adds.map(({ rule }) => rule)];
    const result = await replaceTeamarrRules(client, before, after, {
      ...(adds.length > 0 && { readBefore: readBeforeAdd }),
      canWrite: () => {
        const at = Date.now();
        return (
          lock.current() &&
          !shouldAbort?.() &&
          adds.every(
            (penalty) => penalty.expiresAt > at && !suppressed(penalty) && allowAdd?.(penalty, at),
          )
        );
      },
      beforePut: () => {
        for (const penalty of adds) update(penalty, 'adding');
        for (const penalty of removes.values()) update(penalty, 'removing');
      },
    });
    if (!lock.current()) return;
    if (result === 'verified') {
      for (const penalty of adds) update(penalty, 'active');
      for (const penalty of removes.values()) update(penalty, 'removed');
    } else if (result === 'unverified') {
      const detail = 'Teamarr write could not be verified; will re-read before retrying.';
      for (const penalty of adds) update(penalty, 'adding', detail);
      for (const penalty of removes.values()) update(penalty, 'removing', detail);
    }
  } finally {
    lock.release();
  }
}
