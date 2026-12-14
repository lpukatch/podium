import type { RankingDecision, RankStrategy } from './scoring';

export interface FailoverConfig {
  /** Total positions to diversify, including the unchanged primary. Zero disables it. */
  slots: 0 | 2 | 3;
  tolerancePercent: number;
  /** Provider ID to shared upstream name. Unlisted providers stand alone. */
  failureDomains: Record<string, string>;
}

export const DEFAULT_FAILOVER: FailoverConfig = {
  slots: 0,
  tolerancePercent: 5,
  failureDomains: {},
};

/** Parse the same partial policy from the rules file, save form and simulator. */
export function parseFailover(
  value: unknown,
): { config: FailoverConfig; error?: never } | { config?: never; error: string } {
  if (value === undefined) return { config: DEFAULT_FAILOVER };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'Failover settings must be an object.' };
  }
  const {
    slots = DEFAULT_FAILOVER.slots,
    tolerancePercent = DEFAULT_FAILOVER.tolerancePercent,
    failureDomains = DEFAULT_FAILOVER.failureDomains,
  } = value as Record<string, unknown>;
  if (slots !== 0 && slots !== 2 && slots !== 3) {
    return { error: 'Failover positions must be off, two, or three.' };
  }
  if (
    typeof tolerancePercent !== 'number' ||
    !Number.isInteger(tolerancePercent) ||
    tolerancePercent < 0 ||
    tolerancePercent > 100
  ) {
    return { error: 'Failover quality tolerance must be a whole percentage from 0 to 100.' };
  }
  if (!failureDomains || typeof failureDomains !== 'object' || Array.isArray(failureDomains)) {
    return { error: 'Shared upstreams must map provider IDs to names.' };
  }
  const domains: Record<string, string> = {};
  for (const [provider, name] of Object.entries(failureDomains)) {
    if (
      !/^[1-9]\d*$/.test(provider) ||
      !Number.isSafeInteger(Number(provider)) ||
      typeof name !== 'string'
    ) {
      return { error: 'Each shared upstream needs a positive provider ID and a name.' };
    }
    if (name.trim()) domains[provider] = name.trim();
  }
  return { config: { slots, tolerancePercent, failureDomains: domains } };
}

export interface FailoverMove {
  promotedId: number;
  displacedId: number;
  fromSlot: number;
  toSlot: number;
  promotedScore: number;
  displacedScore: number;
  /** The stream originally ranked here, when it differs from the displaced stream. */
  reference?: { streamId: number; score: number };
  tolerancePercent: number;
}

type Candidate = RankingDecision['candidates'][number];

function failureDomain(config: FailoverConfig, candidate: Candidate): string | null {
  if (candidate.providerId <= 0) return null;
  const shared = config.failureDomains[candidate.providerId]?.toLowerCase();
  return shared ? `upstream:${shared}` : `provider:${candidate.providerId}`;
}

/** An alternative can move within a ranking tier, without displacing explicit preferences. */
function sameBackupTier(a: Candidate, b: Candidate, strategy: RankStrategy): boolean {
  return (
    a.usable &&
    b.usable &&
    a.unstable === b.unstable &&
    (strategy.mode !== 'provider' || a.providerTier === b.providerTier) &&
    (strategy.mode !== 'alias' || a.stepOrder === b.stepOrder) &&
    (a.bitrateKbps === null) === (b.bitrateKbps === null) &&
    (strategy.weights.stability <= 0 || a.observedPlayback === b.observedPlayback) &&
    a.languageBonus === b.languageBonus
  );
}

/**
 * Reorder only existing positions, after assignment and removal have selected
 * the lineup. Compare each promotion with the stream originally at that slot.
 */
export function diversifyBackups(
  order: number[],
  ranking: RankingDecision | undefined,
  strategy: RankStrategy,
  audioOnly = false,
): { order: number[]; moves: FailoverMove[] } {
  const config = strategy.failover;
  const moves: FailoverMove[] = [];
  if (!config?.slots || !ranking || order.length < 3) return { order, moves };
  const candidates = new Map(
    ranking.candidates.map((candidate) => [candidate.streamId, candidate]),
  );
  const primary = candidates.get(order[0]!);
  const primaryDomain = primary?.usable && failureDomain(config, primary);
  if (!primaryDomain) return { order, moves };
  const used = new Set([primaryDomain]);
  const diversified = [...order];

  for (let slot = 1; slot < Math.min(config.slots, order.length); slot++) {
    const incumbent = candidates.get(diversified[slot]!);
    const reference = candidates.get(order[slot]!);
    const domain = incumbent?.usable && failureDomain(config, incumbent);
    // Do not guess about a retained stream outside the ranking or an unknown
    // provider. Neither can establish which earlier upstreams are covered.
    if (!incumbent || !domain || !reference?.usable) break;
    if (!used.has(domain)) {
      used.add(domain);
      continue;
    }

    for (let i = slot + 1; i < diversified.length; i++) {
      const alternative = candidates.get(diversified[i]!);
      // Never move past a different tier, even if a later stream matches
      // again (for example, language preference has no strict score tier).
      if (!alternative || !sameBackupTier(incumbent, alternative, strategy)) break;
      const alternativeDomain = failureDomain(config, alternative);
      if (
        !alternativeDomain ||
        used.has(alternativeDomain) ||
        alternative.failoverUnstable ||
        (!audioOnly && alternative.bitrateKbps === null)
      )
        continue;
      // Scores have four decimal places. Compare in integer units so an exact
      // tolerance boundary (for example 0.4750 against 0.5000) is inclusive.
      const alternativeUnits = Math.round(alternative.qualityScore * 10_000);
      const referenceUnits = Math.round(reference.qualityScore * 10_000);
      if (alternativeUnits * 100 < referenceUnits * (100 - config.tolerancePercent)) continue;

      diversified.splice(i, 1);
      diversified.splice(slot, 0, alternative.streamId);
      used.add(alternativeDomain);
      moves.push({
        promotedId: alternative.streamId,
        displacedId: incumbent.streamId,
        fromSlot: i + 1,
        toSlot: slot + 1,
        promotedScore: alternative.qualityScore,
        displacedScore: incumbent.qualityScore,
        ...(reference !== incumbent
          ? { reference: { streamId: reference.streamId, score: reference.qualityScore } }
          : {}),
        tolerancePercent: config.tolerancePercent,
      });
      break;
    }
  }

  return { order: moves.length > 0 ? diversified : order, moves };
}
