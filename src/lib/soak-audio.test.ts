import { describe, expect, it } from 'vitest';
import { mergeSoakAudio, SoakAudioMonitor } from './soak-audio';

function samples(monitor: SoakAudioMonitor, from: number, count: number, peak: string): void {
  for (let i = from; i < from + count; i += 1) {
    monitor.line(`frame:${i} pts:${i * 1600} pts_time:${i / 10}`);
    monitor.line(`lavfi.astats.Overall.Peak_level=${peak}`);
  }
}

describe('soak audio evidence', () => {
  it('separates missing telemetry from a brief quiet passage and sound recovery', () => {
    const monitor = new SoakAudioMonitor();
    expect(monitor.result(1).kind).toBe('unavailable');
    samples(monitor, 0, 80, '-inf');
    expect(monitor.result(1).kind).toBe('quiet');
    samples(monitor, 80, 20, '-30');
    expect(monitor.result(1)).toEqual({
      kind: 'audible',
      track: 1,
      observedSeconds: 10,
      longestQuietSeconds: 8,
    });
  });

  it('retains a sustained finding after audio resumes without joining across gaps', () => {
    const monitor = new SoakAudioMonitor();
    samples(monitor, 0, 100, '-60');
    samples(monitor, 200, 100, '-60');
    expect(monitor.result(0).kind).toBe('quiet');
    samples(monitor, 300, 50, '-60');
    samples(monitor, 350, 10, '-30');
    expect(monitor.result(0)).toMatchObject({
      kind: 'silence',
      observedSeconds: 26,
      longestQuietSeconds: 15,
    });
    expect(mergeSoakAudio(monitor.result(0), new SoakAudioMonitor().result(0))).toEqual(
      monitor.result(0),
    );
  });
});
