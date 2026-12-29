import { createHash } from 'crypto';
import type { SoakContentEvidence } from './soak-content';

/**
 * The work values, as the runtime list metrics label and aggregate by. The
 * unions are derived from these lists -- not the other way round -- so a new
 * member cannot appear in one and silently vanish from the other.
 */
export const FOLLOW_UP_WORKS = ['confirmation', 'recovery'] as const;
export type FollowUpWork = (typeof FOLLOW_UP_WORKS)[number];

/** The verdicts followUpVerdict can deliver. */
export const FOLLOW_UP_VERDICTS = [
  'confirmed_fault',
  'ruled_out',
  'reconfirmed_fault',
  'verified_recovery',
  'holding_screen',
] as const;
export type FollowUpVerdict = (typeof FOLLOW_UP_VERDICTS)[number];

export interface SoakFollowUp {
  key: string;
  scope: string;
  work: FollowUpWork;
  dueAt: number;
  expiresAt: number;
}

export function followUpCycle(
  work: FollowUpWork,
  scope: readonly unknown[],
  evidence: readonly unknown[],
  dueAt: number,
  expiresAt: number,
): SoakFollowUp {
  const digest = (parts: readonly unknown[]) =>
    createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return {
    key: digest([work, scope, evidence]),
    scope: digest([work, scope]),
    work,
    dueAt,
    expiresAt,
  };
}

/** Only evidence accepted by the content ledger can deliver a verdict. */
export function followUpVerdict(
  work: FollowUpWork,
  evidence: SoakContentEvidence | undefined,
  observationId: string | undefined,
  holding: boolean,
): FollowUpVerdict | null {
  if (!observationId || evidence?.id !== observationId) return null;
  if (holding) return work === 'confirmation' ? 'holding_screen' : null;
  const freshFault = [evidence.loop, evidence.freeze].some(
    (fault) => fault?.confirmed && fault.observedAt === evidence.endedAt,
  );
  if (work === 'confirmation') {
    if (freshFault) return 'confirmed_fault';
    return evidence.clear?.observedAt === evidence.endedAt ? 'ruled_out' : null;
  }
  if (freshFault) return 'reconfirmed_fault';
  if (evidence.loop?.confirmed || evidence.freeze?.confirmed) return null;
  return Object.values(evidence.recoveredAt ?? {}).includes(evidence.endedAt)
    ? 'verified_recovery'
    : null;
}
