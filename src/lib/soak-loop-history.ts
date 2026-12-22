import {
  matchingSoakLoops,
  SOAK_CONTENT_EXPIRY_MS,
  SOAK_CONTENT_RETRY_MS,
  type SoakContentEvidence,
  type SoakContentObservation,
} from './soak-content';
import {
  SOAK_CONTENT_MIN_WINDOW_SECONDS,
  SOAK_VIDEO_MAX_PERIOD_SECONDS,
  type SoakVisualCandidates,
} from './soak-visual';

export const LOOP_HISTORY_TTL_MS = 7 * 86_400_000;
export const LOOP_HISTORY_LIMIT = 2048;
type Loop = NonNullable<SoakVisualCandidates['loop']>;

/** Advisory only. The normal evidence ledger is the sole source of ranking decisions. */
export interface SoakLoopHistory {
  fingerprint: Loop;
  observationId: string;
  endedAt: number;
  lastConfirmedAt: number;
  streak: number;
  recurrences: number;
  cleanChecks: number;
  nextDueAt: number | null;
}

/** A fresh recurrence can wake confirmation after the old finding expired. */
export function loopRecurrenceDue(
  history: SoakLoopHistory | undefined,
  observationId: string | undefined,
): number | undefined {
  if (
    history &&
    history.observationId === observationId &&
    history.cleanChecks === 0 &&
    history.endedAt >= history.lastConfirmedAt + SOAK_CONTENT_EXPIRY_MS
  ) {
    return history.nextDueAt ?? undefined;
  }
}

export function observeLoopHistory(
  previous: SoakLoopHistory | undefined,
  observation: SoakContentObservation,
  evidence: SoakContentEvidence | undefined,
): SoakLoopHistory | undefined {
  const { coverage, startedAt, endedAt, id, reconnected, candidates } = observation;
  if (
    coverage.reason ||
    !coverage.usableFrames ||
    startedAt >= endedAt ||
    coverage.longestWindowSeconds < SOAK_CONTENT_MIN_WINDOW_SECONDS ||
    (previous &&
      (id === previous.observationId ||
        startedAt < previous.endedAt ||
        endedAt - previous.endedAt < SOAK_CONTENT_RETRY_MS))
  )
    return previous;

  const loop = candidates.loop;
  const adequateLoop =
    loop &&
    !candidates.freeze &&
    loop.windowSeconds >= SOAK_CONTENT_MIN_WINDOW_SECONDS &&
    loop.cycle.length > 0 &&
    loop.cycle.length <= SOAK_VIDEO_MAX_PERIOD_SECONDS;
  const independentlyConfirmed =
    adequateLoop &&
    evidence?.id === id &&
    evidence.loop?.confirmed &&
    evidence.loop.confirmedAt === endedAt;
  const common = { observationId: id, endedAt };
  if (adequateLoop && previous && matchingSoakLoops(previous.fingerprint, loop)) {
    const expiresAt = previous.lastConfirmedAt + SOAK_CONTENT_EXPIRY_MS;
    const recurring =
      previous.streak === 0 || (previous.endedAt < expiresAt && endedAt >= expiresAt);
    return {
      ...previous,
      ...common,
      fingerprint: independentlyConfirmed ? loop : previous.fingerprint,
      lastConfirmedAt: independentlyConfirmed ? endedAt : previous.lastConfirmedAt,
      streak: recurring ? 1 : previous.streak + 1,
      recurrences: previous.recurrences + Number(recurring),
      cleanChecks: 0,
      nextDueAt: endedAt + SOAK_CONTENT_RETRY_MS,
    };
  }
  if (independentlyConfirmed) {
    return {
      ...common,
      fingerprint: loop,
      lastConfirmedAt: endedAt,
      streak: 2,
      recurrences: 0,
      cleanChecks: 0,
      nextDueAt: endedAt + SOAK_CONTENT_RETRY_MS,
    };
  }
  if (
    !previous ||
    reconnected ||
    loop ||
    candidates.freeze ||
    coverage.maxTestedPeriodSeconds < Math.round(previous.fingerprint.periodSeconds) ||
    coverage.longestWindowSeconds + 1 < 2 * previous.fingerprint.periodSeconds
  )
    return previous;

  const cleanChecks = Math.min(2, previous.cleanChecks + 1);
  return {
    ...previous,
    ...common,
    cleanChecks,
    streak: cleanChecks === 2 ? 0 : previous.streak,
    nextDueAt: cleanChecks === 2 ? null : endedAt + SOAK_CONTENT_RETRY_MS,
  };
}
