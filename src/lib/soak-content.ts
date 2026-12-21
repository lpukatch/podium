import type { HoldingFrame } from './holding-screens';
import {
  SOAK_CONTENT_MIN_WINDOW_SECONDS,
  type SoakVideoCoverage,
  type SoakVisualCandidates,
  similarSoakFrames,
} from './soak-visual';

export const SOAK_CONTENT_RETRY_MS = 5 * 60_000;
export const SOAK_CONTENT_EXPIRY_MS = 30 * 60_000;
const PERSISTENT_FAULT_RETRY_MS = 10 * 60_000;

export interface SoakContentObservation {
  id: string;
  startedAt: number;
  endedAt: number;
  coverage: SoakVideoCoverage;
  candidates: SoakVisualCandidates;
  holdingSample?: HoldingFrame[];
  /** A reconnect can supply new positive evidence, but cannot verify recovery. */
  reconnected: boolean;
}

type Candidate =
  | ({ kind: 'freeze' } & NonNullable<SoakVisualCandidates['freeze']>)
  | ({ kind: 'loop' } & NonNullable<SoakVisualCandidates['loop']>);

interface Finding {
  candidate: Candidate;
  observedAt: number;
  confirmedAt?: number;
  confirmed: boolean;
  cleanChecks: number;
}

/** At most one finding per kind and one clean range, with no media stored. */
export interface SoakContentEvidence {
  id: string;
  endedAt: number;
  loop?: Finding;
  freeze?: Finding;
  clear?: { observedAt: number; maxTestedPeriodSeconds: number };
  recoveredAt?: Partial<Record<'loop' | 'freeze', number>>;
}

interface FaultSummary {
  state: 'suspected' | 'confirmed' | 'recovering';
  observedAt: number;
  expiresAt: number;
  retryAt: number;
  periodSeconds?: number;
  confidence?: number;
  seconds?: number;
  windowSeconds?: number;
}

export interface SoakContentSummary {
  state: FaultSummary['state'] | 'unknown' | 'clear';
  loop?: FaultSummary;
  freeze?: FaultSummary;
  clear?: SoakContentEvidence['clear'];
  recoveredAt?: SoakContentEvidence['recoveredAt'];
  lastObservedAt: number;
  lastObservationId: string;
}

function matching(a: Candidate, b: Candidate): boolean {
  if (a.kind === 'freeze' && b.kind === 'freeze') {
    return similarSoakFrames(a.signature, b.signature);
  }
  if (a.kind !== 'loop' || b.kind !== 'loop') return false;
  return matchingSoakLoops(a, b);
}

type LoopCandidate = NonNullable<SoakVisualCandidates['loop']>;

export function matchingSoakLoops(a: LoopCandidate, b: LoopCandidate): boolean {
  if (Math.abs(a.periodSeconds - b.periodSeconds) > 1.5) return false;
  if (Math.abs(a.cycle.length - b.cycle.length) > 1) return false;

  // A second connection starts at an arbitrary phase. Compare the whole cycle
  // at each alignment, allowing a one-sample difference for fractional periods.
  return b.cycle.some((_, offset) => {
    const matches = a.cycle.filter((frame, i) => {
      const index = (offset + Math.round((i * b.cycle.length) / a.cycle.length)) % b.cycle.length;
      return similarSoakFrames(frame, b.cycle[index]!);
    }).length;
    return matches / a.cycle.length >= 0.9;
  });
}

function expiresAt(entry: { observedAt: number; confirmedAt?: number }): number {
  return (entry.confirmedAt ?? entry.observedAt) + SOAK_CONTENT_EXPIRY_MS;
}

function current<T extends { observedAt: number; confirmedAt?: number }>(
  entry: T | undefined,
  now: number,
) {
  return entry && now < expiresAt(entry) ? entry : undefined;
}

function updateFinding(
  previous: Finding | undefined,
  candidate: Candidate | undefined,
  observation: SoakContentObservation,
): Finding | undefined {
  const { endedAt, coverage, reconnected } = observation;
  const adequate = (item: Candidate) => item.windowSeconds >= SOAK_CONTENT_MIN_WINDOW_SECONDS;
  if (candidate) {
    if (previous?.confirmed) {
      if (!adequate(candidate)) return previous;
      return matching(previous.candidate, candidate)
        ? {
            ...previous,
            candidate,
            confirmedAt: previous.confirmedAt ?? previous.observedAt,
            observedAt: endedAt,
            cleanChecks: 0,
          }
        : { candidate, observedAt: endedAt, confirmed: false, cleanChecks: 0 };
    }
    if (previous && adequate(previous.candidate)) {
      if (!adequate(candidate)) return previous;
      if (matching(previous.candidate, candidate)) {
        // Avoid treating adjacent views of a short replay or advert as
        // corroboration. Keep the original sample until a later check.
        if (endedAt - previous.observedAt < SOAK_CONTENT_RETRY_MS) return previous;
        return {
          candidate,
          observedAt: endedAt,
          confirmedAt: endedAt,
          confirmed: true,
          cleanChecks: 0,
        };
      }
    }
    return { candidate, observedAt: endedAt, confirmed: false, cleanChecks: 0 };
  }

  if (!previous || reconnected || coverage.longestWindowSeconds < SOAK_CONTENT_MIN_WINDOW_SECONDS) {
    return previous;
  }
  const fault = previous.candidate;
  if (
    fault.kind === 'loop' &&
    (coverage.maxTestedPeriodSeconds < Math.round(fault.periodSeconds) ||
      coverage.longestWindowSeconds + 1 < 2 * fault.periodSeconds)
  ) {
    return previous;
  }
  if (!previous.confirmed || previous.cleanChecks === 1) return undefined;
  return { ...previous, cleanChecks: 1 };
}

export function observeSoakContent(
  previous: SoakContentEvidence | undefined,
  observation: SoakContentObservation,
): SoakContentEvidence | undefined {
  const { id, startedAt, endedAt, coverage, candidates, reconnected } = observation;
  if (
    coverage.reason ||
    !coverage.usableFrames ||
    startedAt >= endedAt ||
    (previous && (id === previous.id || startedAt < previous.endedAt))
  ) {
    return previous;
  }
  const priorFreeze = current(previous?.freeze, endedAt);
  const priorLoop = current(previous?.loop, endedAt);
  const freeze = updateFinding(
    priorFreeze,
    candidates.freeze && { kind: 'freeze', ...candidates.freeze },
    observation,
  );
  const loop = updateFinding(
    priorLoop,
    candidates.loop && { kind: 'loop', ...candidates.loop },
    observation,
  );
  const clear =
    loop || freeze
      ? undefined
      : !reconnected && coverage.longestWindowSeconds >= SOAK_CONTENT_MIN_WINDOW_SECONDS
        ? { observedAt: endedAt, maxTestedPeriodSeconds: coverage.maxTestedPeriodSeconds }
        : current(previous?.clear, endedAt);
  const recoveredAt = { ...previous?.recoveredAt };
  if (priorFreeze?.confirmed && !freeze) recoveredAt.freeze = endedAt;
  if (priorLoop?.confirmed && !loop) recoveredAt.loop = endedAt;
  return {
    id,
    endedAt,
    loop,
    freeze,
    clear,
    ...(Object.keys(recoveredAt).length ? { recoveredAt } : {}),
  };
}

export function summarizeSoakContent(
  evidence: SoakContentEvidence,
  now: number,
): SoakContentSummary {
  const summarize = (finding: Finding | undefined): FaultSummary | undefined => {
    const active = current(finding, now);
    if (!active) return undefined;
    const { candidate, confirmed, confirmedAt, cleanChecks, observedAt } = active;
    const state = confirmed ? (cleanChecks ? 'recovering' : 'confirmed') : 'suspected';
    // The first recovery check is quick. Give other streams more sampler time
    // once that check has shown that the same fault is still present.
    const delay =
      state === 'confirmed' && confirmedAt !== undefined && observedAt > confirmedAt
        ? PERSISTENT_FAULT_RETRY_MS
        : SOAK_CONTENT_RETRY_MS;
    const common = {
      state,
      observedAt,
      windowSeconds: candidate.windowSeconds,
      expiresAt: expiresAt(active),
      retryAt: Math.max(observedAt + delay, evidence.endedAt + SOAK_CONTENT_RETRY_MS),
    } satisfies FaultSummary;
    return candidate.kind === 'loop'
      ? {
          ...common,
          periodSeconds: candidate.periodSeconds,
          confidence: candidate.confidence,
        }
      : { ...common, seconds: candidate.seconds };
  };
  const loop = summarize(evidence.loop);
  const freeze = summarize(evidence.freeze);
  const clear = current(evidence.clear, now);
  const states = [loop?.state, freeze?.state];
  return {
    state: states.includes('confirmed')
      ? 'confirmed'
      : states.includes('recovering')
        ? 'recovering'
        : states.includes('suspected')
          ? 'suspected'
          : clear
            ? 'clear'
            : 'unknown',
    lastObservedAt: evidence.endedAt,
    lastObservationId: evidence.id,
    loop,
    freeze,
    clear,
    ...(evidence.recoveredAt && { recoveredAt: evidence.recoveredAt }),
  };
}
