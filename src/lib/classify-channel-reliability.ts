import type { ChannelReliability, PolicyState, ReliabilityMetric } from './channel-reliability';
import type { CachedVerdict } from './last-probe';
import { isUsable, type Weights } from './scoring';

export function channelReliability(
  id: number,
  streams: ReadonlyArray<{
    provider: number | undefined;
    verdict: CachedVerdict | undefined;
    longCheckAt: number | undefined;
  }>,
  weights: Weights,
  audioOnly: boolean,
  freshSince: number,
  longCheckSince: number,
  policyState?: PolicyState,
): ChannelReliability {
  const primary = streams[0];
  const row = {
    id,
    hasPrimary: Boolean(primary),
    measuredPrimary: Boolean(primary?.verdict),
    metrics: [] as ReliabilityMetric[],
  };
  if (policyState) return { ...row, state: policyState };

  const usable = streams.filter(
    ({ verdict }) => verdict && isUsable(verdict.result, weights, audioOnly),
  );
  const providers = new Set(
    usable.map((stream) => stream.provider).filter((id) => id !== undefined),
  );
  const primaryHealthy = primary !== undefined && usable.includes(primary);
  const measured = streams.filter((stream) => stream.verdict !== undefined).length;
  if (primaryHealthy) row.metrics.push('healthy-primary');
  if (providers.size >= 2) row.metrics.push('multi-provider');
  if (usable.length === 1) row.metrics.push('single-feed');
  if (measured === 0) row.metrics.push('unmeasured');
  if (primary?.verdict && primary.verdict.probedAt >= freshSince) row.metrics.push('fresh-primary');
  if (primary?.longCheckAt !== undefined && primary.longCheckAt >= longCheckSince)
    row.metrics.push('long-check');

  const state = usable.length
    ? primaryHealthy && providers.size >= 2
      ? 'healthy'
      : 'degraded'
    : measured > 0 && measured === streams.length
      ? 'failed'
      : 'awaiting';
  return { ...row, state };
}
