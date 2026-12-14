export interface SoakProgress {
  observedMs: number;
  stalledMs: number;
  longestGapMs: number;
  stalls: number;
}

const GAP_MS = 4_000;
const RESET_MS = 2_000;

/** One connection's media clock. Progress reports can repeat the same timestamp. */
export class SoakProgressMonitor {
  private previous: { mediaMs: number; at: number } | undefined;
  private observing = false;
  private result: SoakProgress = { observedMs: 0, stalledMs: 0, longestGapMs: 0, stalls: 0 };

  sample(mediaMs: number, at: number): void {
    if (!Number.isFinite(mediaMs)) return;
    const previous = this.previous;
    if (!previous || mediaMs < previous.mediaMs - RESET_MS) {
      this.previous = { mediaMs, at };
      this.observing = false;
      return;
    }
    if (mediaMs <= previous.mediaMs) return;
    // The first advance establishes telemetry. Ignore startup buffering, and
    // re-establish the clock after a backwards timestamp reset or large jump.
    const elapsed = at - previous.at;
    if (this.observing && mediaMs - previous.mediaMs <= elapsed + GAP_MS) {
      this.record(elapsed);
    }
    this.observing = true;
    this.previous = { mediaMs, at };
  }

  finish(at: number): SoakProgress | undefined {
    if (this.observing && this.previous) this.record(at - this.previous.at);
    return this.result.observedMs > 0 ? this.result : undefined;
  }

  private record(gap: number): void {
    const elapsed = Math.max(0, Math.round(gap));
    this.result.observedMs += elapsed;
    this.result.longestGapMs = Math.max(this.result.longestGapMs, elapsed);
    if (elapsed < GAP_MS) return;
    this.result.stalledMs += elapsed;
    this.result.stalls += 1;
  }
}

export function mergeSoakProgress(
  total: SoakProgress | undefined,
  leg: SoakProgress | undefined,
): SoakProgress | undefined {
  if (!total || !leg) return total ?? leg;
  return {
    observedMs: total.observedMs + leg.observedMs,
    stalledMs: total.stalledMs + leg.stalledMs,
    longestGapMs: Math.max(total.longestGapMs, leg.longestGapMs),
    stalls: total.stalls + leg.stalls,
  };
}

export function describeSoakProgress(progress: SoakProgress): string {
  const seconds = (ms: number) => `${Math.round(ms / 1_000)}s`;
  return `${progress.stalls} stalls (${seconds(progress.stalledMs)} total), longest media gap ${seconds(progress.longestGapMs)}, observed ${seconds(progress.observedMs)}`;
}
