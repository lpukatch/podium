import type { PrimaryRetentionConfig } from './primary-retention-config';
import {
  type RankEntry,
  type RankingDecision,
  type RankStrategy,
  rankingPreference,
} from './scoring';

export interface PrimaryState {
  policyKey: string;
  settingsKey: string;
  incumbent: number;
  challenger: number | null;
  count: number;
  incumbentAt: number;
  challengerAt: number;
}

export interface PrimaryDecision {
  reason:
    | 'policy-changed'
    | 'incumbent-ineligible'
    | 'ranking-priority'
    | 'below-margin'
    | 'awaiting-observations'
    | 'sustained-improvement';
  incumbent: number;
  challenger: number;
  incumbentScore: number | null;
  challengerScore: number | null;
  improvementPercent: number;
  count: number;
  required: number;
}

export interface PrimaryPlan {
  order: number[];
  state: PrimaryState | null;
  decision?: PrimaryDecision;
}

export function primaryBaseline(
  policyKey: string,
  config: PrimaryRetentionConfig,
  incumbent: number,
  incumbentAt = 0,
): PrimaryState {
  const settingsKey = `${config.improvementPercent}:${config.observations}`;
  return {
    policyKey,
    settingsKey,
    incumbent,
    challenger: null,
    count: 0,
    incumbentAt,
    challengerAt: 0,
  };
}

/**
 * Retain only an eligible incumbent that remains in the composed lineup.
 * A confirming comparison needs new measurements of both streams since the
 * last counted comparison and at least one probe from this worker pass.
 */
export function planPrimary(
  order: number[],
  current: number[],
  ranking: RankingDecision | undefined,
  strategy: RankStrategy,
  entries: RankEntry[],
  policyKey: string,
  previous: PrimaryState | null,
): PrimaryPlan {
  const config = strategy.primaryRetention;
  const incumbent = current[0];
  const challenger = order[0];
  if (!config?.enabled || !ranking || incumbent === undefined || challenger === undefined) {
    return { order, state: null };
  }
  const oldEntry = entries.find((entry) => entry.streamId === incumbent);
  const newEntry = entries.find((entry) => entry.streamId === challenger);
  const incumbentAt = oldEntry?.measurement?.at ?? 0;
  const challengerAt = newEntry?.measurement?.at ?? 0;
  const base = primaryBaseline(policyKey, config, incumbent, incumbentAt);
  if (incumbent === challenger) return { order, state: base };

  const old = ranking.candidates.find((entry) => entry.streamId === incumbent);
  const next = ranking.candidates.find((entry) => entry.streamId === challenger);
  const decide = (
    reason: PrimaryDecision['reason'],
    state = base,
    retained = false,
  ): PrimaryPlan => ({
    order: retained ? [incumbent, ...order.filter((id) => id !== incumbent)] : order,
    state,
    decision: {
      reason,
      incumbent,
      challenger,
      incumbentScore: old?.qualityScore ?? null,
      challengerScore: next?.qualityScore ?? null,
      improvementPercent: config.improvementPercent,
      count: state.count,
      required: config.observations,
    },
  });
  if (!old?.usable || old.unstable || !order.includes(incumbent))
    return decide('incumbent-ineligible');
  if (previous && previous.policyKey !== policyKey) return decide('policy-changed');
  if (!next) return decide('ranking-priority');
  const preference = rankingPreference(next, old, strategy);
  if (preference !== 'quality-score' && preference !== 'stream-id' && preference !== 'tie') {
    return decide('ranking-priority');
  }

  const oldScore = Math.round(old.qualityScore * 10_000);
  const newScore = Math.round(next.qualityScore * 10_000);
  if (
    newScore <= oldScore ||
    (newScore - oldScore) * 100 < Math.abs(oldScore) * config.improvementPercent
  ) {
    return decide('below-margin', { ...base, challenger, challengerAt }, true);
  }

  const prior =
    previous?.incumbent === incumbent && previous.settingsKey === base.settingsKey
      ? previous
      : null;
  const priorPair = prior?.challenger === challenger ? prior : null;
  const fresh =
    (oldEntry?.measurement?.fresh || newEntry?.measurement?.fresh) &&
    incumbentAt > (prior?.incumbentAt ?? 0) &&
    challengerAt > (priorPair?.challengerAt ?? 0);
  const state = fresh
    ? { ...base, challenger, challengerAt, count: (priorPair?.count ?? 0) + 1 }
    : (priorPair ?? { ...base, challenger, challengerAt });
  return state.count >= config.observations
    ? decide('sustained-improvement', state)
    : decide('awaiting-observations', state, true);
}
