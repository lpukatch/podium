const MIN_BLACKOUT_SECONDS = 3;
const MAX_SAMPLE_GAP_SECONDS = 1.5;

export const SOAK_BLACKOUT_FILTER =
  "blackframe=amount=0:threshold=24,metadata=print:key=lavfi.blackframe.pblack:file='pipe\\:5':direct=1";

export interface SoakBlackout {
  observedSeconds: number;
  blackSeconds: number;
  longestSeconds: number;
  intervals: number;
  transitions: number;
}

/** Count time only between adjacent samples; gaps and reconnects close a run. */
export class SoakBlackoutMonitor {
  private readonly onSample?: (time: number) => void;

  constructor(onSample?: (time: number) => void) {
    this.onSample = onSample;
  }

  private timestamp = NaN;
  private previous = NaN;
  private previousBlack = false;
  private run = 0;
  private totals: SoakBlackout = {
    observedSeconds: 0,
    blackSeconds: 0,
    longestSeconds: 0,
    intervals: 0,
    transitions: 0,
  };

  line(line: string): void {
    const time = /^frame:.*\bpts_time:(\S+)/.exec(line);
    if (time) {
      this.timestamp = Number(time[1]);
      return;
    }
    const darkness = /^lavfi\.blackframe\.pblack=(\d+)$/.exec(line);
    if (!darkness) return;
    this.onSample?.(this.timestamp);
    if (!Number.isFinite(this.timestamp)) return;

    const gap = this.timestamp - this.previous;
    if (gap > 0 && gap <= MAX_SAMPLE_GAP_SECONDS) {
      this.totals.observedSeconds += gap;
      if (this.previousBlack) this.run += gap;
    } else {
      this.closeRun();
    }
    this.previous = this.timestamp;
    this.timestamp = NaN;
    this.previousBlack = Number(darkness[1]) >= 98;
    if (!this.previousBlack) this.closeRun();
  }

  private closeRun(): void {
    if (this.run >= MIN_BLACKOUT_SECONDS) {
      this.totals.intervals += 1;
      this.totals.blackSeconds += this.run;
      this.totals.longestSeconds = Math.max(this.totals.longestSeconds, this.run);
    } else if (this.run > 0) {
      this.totals.transitions += 1;
    }
    this.run = 0;
  }

  finish(): SoakBlackout {
    this.closeRun();
    return this.totals;
  }
}

export function mergeSoakBlackout(a: SoakBlackout | undefined, b: SoakBlackout): SoakBlackout {
  if (!a) return b;
  return {
    observedSeconds: a.observedSeconds + b.observedSeconds,
    blackSeconds: a.blackSeconds + b.blackSeconds,
    longestSeconds: Math.max(a.longestSeconds, b.longestSeconds),
    intervals: a.intervals + b.intervals,
    transitions: a.transitions + b.transitions,
  };
}

export function describeSoakBlackout(result: SoakBlackout, heldMs: number): string {
  const coverage = `${result.observedSeconds.toFixed(1)}s of video observed`;
  const incomplete = result.observedSeconds < Math.max(5, 0.8 * (heldMs / 1000));
  const detail = incomplete ? `${coverage}; incomplete sampling` : coverage;
  if (result.intervals > 0) {
    const percent = Math.round((100 * result.blackSeconds) / result.observedSeconds);
    return `${result.intervals} blackout(s), longest ${result.longestSeconds.toFixed(1)}s, ${percent}% black (${detail})`;
  }
  if (result.transitions > 0) return `${result.transitions} brief dark transition(s) (${detail})`;
  return incomplete ? `Blackout analysis incomplete (${coverage})` : `No blackouts (${coverage})`;
}
