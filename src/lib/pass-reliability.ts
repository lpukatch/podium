export const PASS_FAILURE_LABELS = {
  'upstream-server': 'Dispatcharr server error',
  'upstream-auth': 'Dispatcharr refused access',
  'upstream-request': 'Dispatcharr rejected the request',
  network: 'Could not reach Dispatcharr',
  timeout: 'Dispatcharr request timed out',
  cancelled: 'Cancelled',
  unknown: 'Unknown cause',
} as const;

export type PassFailureReason = keyof typeof PASS_FAILURE_LABELS;

export function passFailureReason(value: string | null | undefined): PassFailureReason {
  return value && Object.hasOwn(PASS_FAILURE_LABELS, value)
    ? (value as PassFailureReason)
    : 'unknown';
}

export interface PassReliability {
  days: 1 | 7;
  /** Passes that succeeded or failed. Cancellations are counted separately. */
  completed: number;
  failed: number;
  failureRate: number | null;
  lastFailureAt: number | null;
  reasons: Partial<Record<PassFailureReason, number>>;
}
