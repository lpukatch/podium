export const RELIABILITY_STATES = {
  healthy: 'Healthy',
  degraded: 'Degraded',
  failed: 'Failed',
  awaiting: 'Awaiting measurement',
  waiting: 'Waiting for programme',
  'missing-epg': 'Missing EPG',
  'schedule-unavailable': 'Programme status unavailable',
  skipped: 'Policy skips',
} as const;

export const RELIABILITY_METRICS = {
  'healthy-primary': 'Healthy primaries',
  'multi-provider': 'Multiple healthy providers',
  'single-feed': 'Single healthy feed',
  unmeasured: 'No measurements',
  'fresh-primary': 'Fresh primary checks',
  'long-check': 'Primary long-check coverage',
} as const;

type ReliabilityState = keyof typeof RELIABILITY_STATES;
export type ReliabilityMetric = keyof typeof RELIABILITY_METRICS;
export type ReliabilityFilter = ReliabilityState | ReliabilityMetric;
export type PolicyState = 'waiting' | 'missing-epg' | 'schedule-unavailable' | 'skipped';

export function isReliabilityFilter(value: string): value is ReliabilityFilter {
  return Object.hasOwn(RELIABILITY_STATES, value) || Object.hasOwn(RELIABILITY_METRICS, value);
}

export interface ChannelReliability {
  id: number;
  state: ReliabilityState;
  metrics: ReliabilityMetric[];
  hasPrimary: boolean;
  measuredPrimary: boolean;
}

export interface ChannelReliabilityReport {
  channels: ChannelReliability[];
  catalogueFetchedAt: number;
  verdictCatalogueAt: number | null;
  freshnessMs: number;
  longCheckMaxAgeMs: number;
}

export function matchesReliability(row: ChannelReliability, filter: ReliabilityFilter) {
  return row.state === filter || row.metrics.some((metric) => metric === filter);
}
