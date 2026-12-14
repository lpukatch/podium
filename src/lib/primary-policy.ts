import { createHash } from 'crypto';
import type { Config } from './config';
import type { Channel } from './dispatcharr';
import type { GroupPolicy } from './eligibility';
import type { Matcher } from './matcher';
import type { RankStrategy } from './scoring';

/** Explicit rules and settings only. Measurements and catalogue churn must not override retention. */
export function primaryRulesKey(
  config: Config,
  matcher: Matcher,
  channel: Channel,
  policy: GroupPolicy,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        [
          config.DISPATCHARR_URL,
          channel.uuid,
          matcher.rules.get(channel.id),
          matcher.guards,
          matcher.caseSensitive,
          matcher.requireExactMatch,
          policy,
          config.PODIUM_AUTO_ASSIGN,
          config.PODIUM_AUTO_ASSIGN_MAX,
          config.PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER,
          config.PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER,
          config.PODIUM_REMOVE_UNMATCHED,
          config.PODIUM_REMOVE_UNMATCHED_AFTER_MS,
          config.PODIUM_REMOVE_DEAD_AFTER_CHECKS,
        ],
        (_, value: unknown) => {
          if (value instanceof Set) return [...value].sort();
          if (value instanceof RegExp) return value.toString();
          return value;
        },
      ),
    )
    .digest('hex');
}

export function primaryPolicyKey(
  rulesKey: string,
  strategy: RankStrategy,
  audioOnly = false,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        rulesKey,
        audioOnly,
        strategy.mode,
        strategy.weights,
        [...strategy.providerRank].sort(([a], [b]) => a - b),
        strategy.preferredAudioLanguage,
      ]),
    )
    .digest('hex');
}
