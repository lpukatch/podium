const WINDOW_SECONDS = 0.1;
const SUSTAINED_SECONDS = 15;
const QUIET_DB = -55;

// Measure peak across all channels, without keeping audio samples or mixing
// channels together (which could cancel out sound).
export const SOAK_AUDIO_FILTER =
  'aresample=16000,asetnsamples=n=1600:p=0,' +
  'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level,' +
  "ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file='pipe\\:4':direct=1";

export interface SoakAudio {
  kind: 'missing' | 'unavailable' | 'quiet' | 'silence' | 'audible';
  /** Zero-based position among the input's audio tracks. */
  track: number;
  observedSeconds: number;
  longestQuietSeconds: number;
}

export class SoakAudioMonitor {
  private timestamp = NaN;
  private previous = NaN;
  private quiet = 0;
  private longest = 0;
  private windows = 0;
  private audible = false;

  line(line: string): void {
    const time = /^frame:.*\bpts_time:(\S+)/.exec(line);
    if (time) {
      this.timestamp = Number(time[1]);
      return;
    }
    const peak = /^lavfi\.astats\.Overall\.Peak_level=(\S+)$/.exec(line);
    if (!peak || !Number.isFinite(this.timestamp)) return;
    const db = peak[1] === '-inf' ? -Infinity : Number(peak[1]);
    if (Number.isNaN(db)) return;

    const gap = this.timestamp - this.previous;
    if (!(gap > 0 && gap < 1.5 * WINDOW_SECONDS)) this.quiet = 0;
    this.previous = this.timestamp;
    this.timestamp = NaN;
    this.windows += 1;
    if (db <= QUIET_DB) {
      this.quiet += 1;
      this.longest = Math.max(this.longest, this.quiet);
    } else {
      this.audible = true;
      this.quiet = 0;
    }
  }

  result(track: number): SoakAudio {
    const observedSeconds = this.windows / 10;
    const longestQuietSeconds = this.longest / 10;
    const kind =
      this.windows === 0
        ? 'unavailable'
        : longestQuietSeconds >= SUSTAINED_SECONDS
          ? 'silence'
          : this.audible
            ? 'audible'
            : 'quiet';
    return { kind, track, observedSeconds, longestQuietSeconds };
  }
}

export function mergeSoakAudio(a: SoakAudio | undefined, b: SoakAudio): SoakAudio {
  if (!a || a.observedSeconds === 0) return b;
  if (b.observedSeconds === 0 || a.track !== b.track) return a;
  const kind =
    a.kind === 'silence' || b.kind === 'silence'
      ? 'silence'
      : a.kind === 'audible' || b.kind === 'audible'
        ? 'audible'
        : 'quiet';
  return {
    kind,
    track: a.track,
    observedSeconds: a.observedSeconds + b.observedSeconds,
    longestQuietSeconds: Math.max(a.longestQuietSeconds, b.longestQuietSeconds),
  };
}

export function describeSoakAudio(audio: SoakAudio): string {
  if (audio.kind === 'missing') return 'No audio track detected';
  if (audio.kind === 'unavailable') return 'Audio analysis unavailable';
  const evidence = `audio track ${audio.track + 1}, ${audio.observedSeconds.toFixed(1)}s observed`;
  if (audio.kind === 'silence') {
    return `Suspected silence (${audio.longestQuietSeconds}s quiet; ${evidence})`;
  }
  return `${audio.kind === 'quiet' ? 'Quiet passage' : 'Audio detected'} (${evidence})`;
}
