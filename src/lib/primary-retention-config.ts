export interface PrimaryRetentionConfig {
  enabled: boolean;
  improvementPercent: number;
  observations: number;
}

export const DEFAULT_PRIMARY_RETENTION: PrimaryRetentionConfig = {
  enabled: false,
  improvementPercent: 4,
  observations: 2,
};

export function parsePrimaryRetention(
  value: unknown,
): { config: PrimaryRetentionConfig; error?: never } | { config?: never; error: string } {
  if (value === undefined) return { config: DEFAULT_PRIMARY_RETENTION };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'Primary retention settings must be an object.' };
  }
  const {
    enabled = DEFAULT_PRIMARY_RETENTION.enabled,
    improvementPercent = DEFAULT_PRIMARY_RETENTION.improvementPercent,
    observations = DEFAULT_PRIMARY_RETENTION.observations,
  } = value as Record<string, unknown>;
  if (typeof enabled !== 'boolean') return { error: 'Primary retention must be on or off.' };
  if (
    typeof improvementPercent !== 'number' ||
    !Number.isInteger(improvementPercent) ||
    improvementPercent < 0 ||
    improvementPercent > 100
  ) {
    return { error: 'Primary improvement must be a whole percentage from 0 to 100.' };
  }
  if (
    typeof observations !== 'number' ||
    !Number.isInteger(observations) ||
    observations < 1 ||
    observations > 10
  ) {
    return { error: 'Require a whole number from 1 to 10 observations.' };
  }
  return { config: { enabled, improvementPercent, observations } };
}
