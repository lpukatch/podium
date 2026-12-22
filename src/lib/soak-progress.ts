export interface SoakProgress {
  /** Absent on older soaks, which counted gaps between reports as stalls. */
  version?: 2;
  observedMs: number;
  stalledMs: number;
  longestGapMs: number;
  stalls: number;
}

const GAP_MS = 4_000;
const RESET_MS = 2_000;
const REPORT_JITTER_MS = 1_000;

/** One connection's media clock. Progress reports can repeat the same timestamp. */
export class SoakProgressMonitor {
  private previous: { mediaMs: number; at: number } | undefined;
  private observing = false;
  private bufferedMs = 0;
  private shortfallMs = 0;
  private reportIntervalMs = 0;
  private result: SoakProgress = {
    version: 2,
    observedMs: 0,
    stalledMs: 0,
    longestGapMs: 0,
    stalls: 0,
  };

  sample(mediaMs: number, at: number): void {
    if (!Number.isFinite(mediaMs)) return;
    const previous = this.previous;
    if (!previous || mediaMs < previous.mediaMs - RESET_MS) {
      this.previous = { mediaMs, at };
      this.observing = false;
      this.resetBalance();
      return;
    }
    if (mediaMs <= previous.mediaMs) return;
    // The first advance establishes telemetry. Ignore startup buffering, and
    // re-establish the clock after a backwards timestamp reset or large jump.
    const elapsed = Math.max(0, at - previous.at);
    const advance = mediaMs - previous.mediaMs;
    if (advance > elapsed + GAP_MS) {
      this.resetBalance();
    } else {
      // Segmented feeds can update the clock in bursts. A gap in reports is
      // not evidence of starvation if the reports account for the media time.
      const balance = this.bufferedMs + advance - elapsed;
      if (this.observing) {
        if (advance >= elapsed - REPORT_JITTER_MS) {
          this.reportIntervalMs = Math.max(this.reportIntervalMs, elapsed);
        }
        this.record(elapsed, Math.max(0, -balance));
      }
      this.bufferedMs = Math.max(0, balance);
    }
    this.observing = true;
    this.previous = { mediaMs, at };
  }

  finish(at: number): SoakProgress | undefined {
    if (this.observing && this.previous) {
      const elapsed = at - this.previous.at;
      // We stopped before the next report. Allow at least as long as an
      // observed healthy interval, or longer if earlier media still covers it.
      const extra = Math.max(0, elapsed - Math.max(this.bufferedMs, this.reportIntervalMs));
      this.record(elapsed, extra);
    }
    return this.result.observedMs > 0 ? this.result : undefined;
  }

  private resetBalance(): void {
    this.bufferedMs = 0;
    this.shortfallMs = 0;
    this.reportIntervalMs = 0;
  }

  private record(elapsed: number, uncovered: number): void {
    this.result.observedMs += Math.max(0, Math.round(elapsed));
    // Consecutive shortfalls can add up to a stall. Once the feed sustains
    // real time again, it need not repay old missing media to end the episode.
    const previousGap = Math.round(this.shortfallMs);
    this.shortfallMs = uncovered > 0 ? this.shortfallMs + uncovered : 0;
    const gap = Math.round(this.shortfallMs);
    this.result.longestGapMs = Math.max(this.result.longestGapMs, gap);
    if (gap < GAP_MS) return;
    if (previousGap < GAP_MS) {
      this.result.stalledMs += gap;
      this.result.stalls += 1;
    } else {
      this.result.stalledMs += gap - previousGap;
    }
  }
}

export function mergeSoakProgress(
  total: SoakProgress | undefined,
  leg: SoakProgress | undefined,
): SoakProgress | undefined {
  if (!total || !leg) return total ?? leg;
  return {
    ...(total.version === 2 && leg.version === 2 && { version: 2 }),
    observedMs: total.observedMs + leg.observedMs,
    stalledMs: total.stalledMs + leg.stalledMs,
    longestGapMs: Math.max(total.longestGapMs, leg.longestGapMs),
    stalls: total.stalls + leg.stalls,
  };
}

export function measuredSoakStalls(progress: SoakProgress | undefined): number | undefined {
  return progress?.version === 2 ? progress.stalls : undefined;
}

export function describeSoakProgress(progress: SoakProgress): string {
  const seconds = (ms: number) => `${Math.round(ms / 1_000)}s`;
  if (progress.version !== 2) {
    return `${progress.stalls} gaps between reports (older soak; playback stalls not measured)`;
  }
  return `${progress.stalls} stalls (${seconds(progress.stalledMs)} total), longest media gap ${seconds(progress.longestGapMs)}, observed ${seconds(progress.observedMs)}`;
}
