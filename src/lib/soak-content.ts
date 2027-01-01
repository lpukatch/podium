import type { HoldingFrame } from './holding-screens';
import type { ScreenCapture } from './screen-capture';
import {
  matchingSoakLoops,
  SOAK_CONTENT_MIN_WINDOW_SECONDS,
  type SoakVideoCoverage,
  type SoakVisualCandidates,
  similarSoakFrames,
} from './soak-visual';

export { matchingSoakLoops };

export const SOAK_CONTENT_RETRY_MS = 5 * 60_000;
export const SOAK_CONTENT_EXPIRY_MS = 30 * 60_000;

/**
 * Hold and recheck spacing earned by each independent confirmation.
 *
 * One independent matching positive only suspects; the second confirms and
 * holds the stream out of the preferred slot for half an hour. Before the
 * ladder, every later repeat re-anchored nothing: the hold still ran out from
 * the first confirmation, so a fault that kept recurring every ten minutes
 * dropped the demotion on the half-hour and the looped stream went back to
 * first between checks. Each further *independent* matching positive -- spaced
 * at least a retry apart, so adjacent views of one advert cannot climb -- now
 * advances one tier and re-anchors the bounded hold from that observation,
 * with the recheck spacing backing off alongside it.
 *
 * The cap is the safety property: no history can hold a stream out longer than
 * twelve hours past its latest verified positive, and missing, skipped or weak
 * samples never advance anything -- they simply do not reach this code.
 */
const SOAK_FAULT_TIERS = [
  { holdMs: 30 * 60_000, retryMs: 5 * 60_000 },
  { holdMs: 60 * 60_000, retryMs: 10 * 60_000 },
  { holdMs: 2 * 3_600_000, retryMs: 20 * 60_000 },
  { holdMs: 4 * 3_600_000, retryMs: 40 * 60_000 },
  { holdMs: 8 * 3_600_000, retryMs: 60 * 60_000 },
  { holdMs: 12 * 3_600_000, retryMs: 2 * 3_600_000 },
] as const;

/** Hold earned by `tiers` independent confirmations; absent tiers is the legacy single confirmation. */
export function soakFaultHoldMs(tiers: number | undefined): number {
  return SOAK_FAULT_TIERS[Math.min(Math.max(tiers ?? 1, 1), SOAK_FAULT_TIERS.length) - 1]!.holdMs;
}

/** The widest hold any evidence can claim: the ladder's cap, for validating published windows. */
export const SOAK_FAULT_MAX_HOLD_MS = SOAK_FAULT_TIERS[SOAK_FAULT_TIERS.length - 1]!.holdMs;

/** Recheck spacing earned by `tiers` independent confirmations. */
function soakFaultRetryMs(tiers: number | undefined): number {
  return SOAK_FAULT_TIERS[Math.min(Math.max(tiers ?? 1, 1), SOAK_FAULT_TIERS.length) - 1]!.retryMs;
}

export interface SoakContentObservation {
  id: string;
  startedAt: number;
  endedAt: number;
  coverage: SoakVideoCoverage;
  candidates: SoakVisualCandidates;
  holdingSample?: HoldingFrame[];
  /** Private review image; it is not part of the published soak diagnostics. */
  screenCapture?: ScreenCapture;
  /** A reconnect can supply new positive evidence, but cannot verify recovery. */
  reconnected: boolean;
  /** A shortened, positive-only observation cannot verify recovery of another fault. */
  loopOnly?: true;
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
  /** Independent confirmations behind this finding; absent on evidence stored before the ladder. */
  tiers?: number;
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
  tiers?: number;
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

function expiresAt(entry: { observedAt: number; confirmedAt?: number; tiers?: number }): number {
  const anchor = entry.confirmedAt ?? entry.observedAt;
  return (
    anchor +
    (entry.confirmedAt !== undefined ? soakFaultHoldMs(entry.tiers) : SOAK_CONTENT_EXPIRY_MS)
  );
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
      if (!matching(previous.candidate, candidate)) {
        return { candidate, observedAt: endedAt, confirmed: false, cleanChecks: 0, tiers: 0 };
      }
      // Adjacent views of the same fault are one view, not fresh corroboration:
      // only a positive spaced at least a retry apart advances the hold.
      if (endedAt - previous.observedAt < SOAK_CONTENT_RETRY_MS) return previous;
      return {
        ...previous,
        candidate,
        confirmedAt: endedAt,
        observedAt: endedAt,
        cleanChecks: 0,
        tiers: Math.min((previous.tiers ?? 1) + 1, SOAK_FAULT_TIERS.length),
      };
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
          tiers: 1,
        };
      }
    }
    return { candidate, observedAt: endedAt, confirmed: false, cleanChecks: 0, tiers: 0 };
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
    (observation.loopOnly && !candidates.loop) ||
    startedAt >= endedAt ||
    (previous && (id === previous.id || startedAt < previous.endedAt))
  ) {
    return previous;
  }
  const priorFreeze = current(previous?.freeze, endedAt);
  const priorLoop = current(previous?.loop, endedAt);
  const freeze = observation.loopOnly
    ? priorFreeze
    : updateFinding(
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
    const { candidate, confirmed, cleanChecks, observedAt, tiers } = active;
    const state = confirmed ? (cleanChecks ? 'recovering' : 'confirmed') : 'suspected';
    const common = {
      state,
      observedAt,
      windowSeconds: candidate.windowSeconds,
      expiresAt: expiresAt(active),
      // Recheck spacing backs off with each independent confirmation, but a
      // recovering fault -- one clean check already seen -- rechecks promptly
      // at every tier, and never sooner than one retry after the observation.
      retryAt: Math.max(
        observedAt + (confirmed && !cleanChecks ? soakFaultRetryMs(tiers) : SOAK_CONTENT_RETRY_MS),
        evidence.endedAt + SOAK_CONTENT_RETRY_MS,
      ),
      ...(confirmed && { tiers: Math.max(tiers ?? 1, 1) }),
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
