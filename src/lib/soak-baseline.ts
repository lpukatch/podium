import type { SoakResult, SoakRetryCause } from './probe';
import { CONFIRMATION_SOAK_REASON, EVENT_SOAK_REASON, RECOVERY_SOAK_REASON } from './soak-plan';
import { SOAK_CONTENT_MIN_WINDOW_SECONDS, type SoakVideoReason } from './soak-visual';

export type SoakWork = 'routine' | 'event' | 'confirmation' | 'recovery';
type Blocked =
  SoakVideoReason | 'provider' | 'lane_quota' | 'deadline' | 'viewer_or_stop' | 'capacity';
type Measure =
  | `blocked_${Blocked}`
  | `delay_le_${number}`
  | 'delay_overflow'
  | 'eligible'
  | 'attempted'
  | 'adequate'
  | 'opens'
  | 'reopens'
  | `reopens_after_${SoakRetryCause}`
  | 'failed_dials'
  | 'access_denied'
  | 'drops'
  | 'connection_ms'
  | 'passes'
  | 'passes_no_capacity'
  | 'free_slots'
  | 'usable_slots'
  | 'available_memory_bytes';

export const SOAK_BASELINE_HOUR_MS = 3_600_000;
export const SOAK_BASELINE_HOURS = 7 * 24;
export const SOAK_BASELINE_EVENT_LIMIT = 4096;
const DELAY_BUCKETS_SECONDS = [0, 5, 15, 30, 60, 120, 240, 300, 600, 900, 1800, 3600];

export function soakWork(reason: string, reportedLoop = false): SoakWork {
  if (reason === RECOVERY_SOAK_REASON) return 'recovery';
  if (reportedLoop || reason === CONFIRMATION_SOAK_REASON) return 'confirmation';
  return reason === EVENT_SOAK_REASON ? 'event' : 'routine';
}

export class SoakBaseline {
  readonly counts = new Map<`${SoakWork}:${Measure}`, number>();
  readonly programmes = new Map<string, 'eligible' | 'attempted' | 'adequate'>();

  programme(key: string, stage: 'eligible' | 'attempted' | 'adequate') {
    const current = this.programmes.get(key);
    if (current === 'adequate' || (current === 'attempted' && stage === 'eligible')) return;
    if (current || this.programmes.size < SOAK_BASELINE_EVENT_LIMIT)
      this.programmes.set(key, stage);
  }

  add(work: SoakWork, measure: Measure, value = 1) {
    const key = `${work}:${measure}` as const;
    this.counts.set(key, (this.counts.get(key) ?? 0) + value);
  }

  blocked(work: SoakWork, reason: Blocked) {
    this.add(work, `blocked_${reason}`);
  }

  delay(work: SoakWork, ms: number) {
    const bucket = DELAY_BUCKETS_SECONDS.find((seconds) => ms <= seconds * 1000);
    this.add(work, bucket === undefined ? 'delay_overflow' : `delay_le_${bucket}`);
  }

  result(work: SoakWork, result: SoakResult) {
    if (result.stopped) {
      this.blocked(work, 'viewer_or_stop');
      return false;
    }
    const coverage = result.contentObservation?.coverage;
    if (
      coverage &&
      !coverage.reason &&
      coverage.longestWindowSeconds >= SOAK_CONTENT_MIN_WINDOW_SECONDS
    ) {
      this.add(work, 'adequate');
      return true;
    }
    this.blocked(work, result.diagnostics?.videoCoverage?.reason ?? 'insufficient_coverage');
    return false;
  }
}
