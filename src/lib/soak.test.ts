/**
 * The active soak: holding a stream open to find out how long it lasts.
 *
 * Driven against stub ffmpeg scripts rather than a real stream, because what is
 * being tested is the loop's reading of how a connection ended -- ran its
 * course, came back early, or never served at all -- and each of those is a
 * three-line shell script. A real provider could not be made to reproduce them
 * on demand, which is the whole reason this feature exists.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { soakStream } from './probe';
import { SOAK_AUDIO_FILTER } from './soak-audio';
import { SoakVisualMonitor } from './soak-visual';

const usable = process.platform !== 'win32';
const URL_ = 'http://provider.example/live/stream.ts';

let dir: string;

/** A stub ffmpeg that runs the script body and exits. */
function stub(name: string, body: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, ['#!/bin/sh', ...body, ''].join('\n'), { mode: 0o755 });
  return path;
}

function videoFrames(count: number): string[] {
  return [
    `dd if=/dev/zero bs=72 count=${count} >&3 2>/dev/null || exit 1`,
    `i=0; while [ "$i" -lt ${count} ]; do
       printf 'frame:%s pts:%s pts_time:%s\\nlavfi.blackframe.pblack=100\\n' "$i" "$i" "$i" >&5
       i=$((i + 1))
     done`,
  ];
}

describe('soakStream', () => {
  let holds: string;
  let drops: string;
  let returnsAfterOneSecond: string;
  let servesThenRefuses: string;
  let refuses: string;
  let recordsArgs: string;
  let argsFile: string;
  const serveUntilKilled = ['printf "%s\\n" out_time_us=1000000', 'exec sleep 60'];

  beforeAll(() => {
    if (!usable) return;
    dir = mkdtempSync(join(tmpdir(), 'podium-soak-'));
    // A live stream never ends on its own, so neither does this: it serves
    // until the soak's own clock kills it. `exec` so the kill lands on the
    // process holding the pipe -- a `sleep` left behind as a child of `sh`
    // would keep stderr open and the leg would not end until it did.
    holds = stub('holds', serveUntilKilled);
    argsFile = join(dir, 'args.txt');
    recordsArgs = stub('records', [`printf '%s\\n' "$@" > '${argsFile}'`, ...serveUntilKilled]);
    // Serves for three seconds -- past the dial floor -- then the far end
    // closes it.
    drops = stub('drops', [
      'printf "%s\\n" out_time_us=1000000',
      'sleep 3',
      "printf '[in#0/mpegts @ 0x1] Error during demuxing: Connection timed out\\n' >&2",
      'exit 1',
    ]);
    // Comes back after exactly a second: the refused reconnect the first real
    // run recorded at 1.0s and a one-second floor let through as a drop.
    returnsAfterOneSecond = stub('one-second', [
      'sleep 1',
      "printf 'Server returned 429 Too Many Requests\\n' >&2",
      'exit 1',
    ]);
    // The pattern from the first real run: plays, is closed, and then every
    // reconnect is refused.
    const marker = join(dir, 'served-once');
    servesThenRefuses = stub('serves-then-refuses', [
      `if [ ! -e '${marker}' ]; then touch '${marker}'; printf "%s\\n" out_time_us=1000000; sleep 3; exit 1; fi`,
      "printf 'Server returned 503 Service Unavailable\\n' >&2",
      'exit 1',
    ]);
    refuses = stub('refuses', [
      "printf 'Server returned 503 Service Unavailable\\n' >&2",
      'exit 1',
    ]);
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.spyOn(process, 'availableMemory').mockReturnValue(1024 * 1024 * 1024);
  });

  afterEach(() => {
    vi.mocked(process.availableMemory).mockRestore();
  });

  it.runIf(usable)('reports no drops when the connection serves its whole budget', async () => {
    const result = await soakStream(URL_, { seconds: 3, ffmpegPath: holds });
    expect(result.drops).toBe(0);
    expect(result.legs).toHaveLength(1);
    expect(result.legs[0]?.dropped).toBe(false);
    expect(result.unreachable).toBe(false);
  });

  it.runIf(usable)(
    'does not record a clean hold when the deadline arrives without media',
    async () => {
      const ffmpeg = stub('hangs-without-media', ['printf "%s\\n" out_time_us=0', 'exec sleep 60']);
      const closed: number[] = [];
      const result = await soakStream(URL_, {
        seconds: 2.5,
        ffmpegPath: ffmpeg,
        onDisconnect: (heldMs) => closed.push(heldMs),
      });

      expect(closed).toHaveLength(1);
      expect(closed[0]).toBeGreaterThanOrEqual(2_000);
      expect(result.legs).toMatchObject([{ failedDial: true, dropped: false }]);
      expect(result).toMatchObject({ heldMs: 0, drops: 0, failedDials: 1, unreachable: false });
    },
  );

  it.runIf(usable).each(['match', 'different loop', 'fragmented', 'audio enabled'] as const)(
    'ends a known-loop experiment early only on adequate fresh agreement: %s',
    async (scenario) => {
      const frame = (phase: number) => Buffer.alloc(72, 30 + phase * 14);
      const prior = new SoakVisualMonitor();
      for (let i = 0; i < 31; i += 1) {
        prior.timestamp(i);
        prior.write(frame(i % 15));
      }
      const known = prior.candidates.loop;
      expect(known?.periodSeconds).toBe(15);

      const raw = join(dir, 'early-loop.raw');
      writeFileSync(
        raw,
        Buffer.concat(
          Array.from({ length: 31 }, (_, i) => {
            const phase = (i + 4) % 15;
            return frame(scenario === 'different loop' ? 14 - phase : phase);
          }),
        ),
      );
      const jump = scenario === 'fragmented' ? 10 : 0;
      const ffmpeg = stub('early-loop', [
        "printf 'out_time_us=1000000\\n' >&1",
        `cat '${raw}' >&3`,
        `i=0; while [ "$i" -lt 31 ]; do
           t=$i
           if [ "$i" -ge 15 ]; then t=$((i + ${jump})); fi
           printf 'frame:%s pts:%s pts_time:%s\\nlavfi.blackframe.pblack=0\\n' "$i" "$t" "$t" >&5
           i=$((i + 1))
         done`,
        'exec sleep 60',
      ]);
      const result = await soakStream(URL_, {
        seconds: 3,
        ffmpegPath: ffmpeg,
        sampleVideo: true,
        experimentalKnownLoop: known,
        audioTrack: scenario === 'audio enabled' ? 0 : undefined,
      });
      expect(result.legs).toHaveLength(1);
      expect(result.drops).toBe(0);
      expect(result.failedDials).toBe(0);
      if (scenario === 'match') {
        expect(result.contentObservation).toMatchObject({
          loopOnly: true,
          reconnected: false,
          candidates: { loop: { periodSeconds: 15 } },
        });
        expect(result.heldMs).toBeLessThan(3000);
      } else {
        expect(result.contentObservation?.loopOnly).toBeUndefined();
        expect(result.heldMs).toBeGreaterThanOrEqual(2900);
        if (scenario === 'fragmented') {
          expect(result.contentObservation?.candidates.loop).toBeUndefined();
        } else {
          expect(result.contentObservation?.candidates.loop?.periodSeconds).toBe(15);
        }
      }
    },
    10_000,
  );

  it.runIf(usable)(
    'counts a connection that comes back early as a drop',
    async () => {
      const result = await soakStream(URL_, { seconds: 7, ffmpegPath: drops, backoffMs: [0] });
      // It reconnects and drops again until the budget runs out, which is what a
      // flapping feed looks like from this side.
      expect(result.drops).toBeGreaterThanOrEqual(2);
      expect(result.failedDials).toBe(0);
      expect(result.legs[0]?.dropped).toBe(true);
      expect(result.heldMs).toBeGreaterThan(0);
    },
    20_000,
  );

  it.runIf(usable)(
    'keeps what ffmpeg said about the drop',
    async () => {
      const result = await soakStream(URL_, { seconds: 5, ffmpegPath: drops, backoffMs: [0] });
      expect(result.legs[0]?.error).toContain('Connection timed out');
    },
    20_000,
  );

  it.runIf(usable)('stops early, as unreachable, when it cannot connect at all', async () => {
    const result = await soakStream(URL_, { seconds: 60, ffmpegPath: refuses, backoffMs: [0] });
    // Three dead dials and it gives up rather than spending a minute redialling.
    expect(result.unreachable).toBe(true);
    expect(result.legs).toHaveLength(3);
    expect(result.failedDials).toBe(3);
    // None of them is a drop: nothing was ever served.
    expect(result.drops).toBe(0);
    expect(result.legs[0]?.error).toContain('503');
  });

  it.runIf(usable).each([401, 403])(
    'does not reopen an explicit HTTP %i denial',
    async (status) => {
      const ffmpeg = stub('access-denied', [
        `printf '%s\\n' '[http @ 0x1] HTTP error ${status}' 'Error opening input' >&2`,
        'exit 1',
      ]);
      const onConnect = vi.fn();
      const result = await soakStream(URL_, { ffmpegPath: ffmpeg, backoffMs: [0], onConnect });

      expect(onConnect).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        heldMs: 0,
        drops: 0,
        failedDials: 1,
        unreachable: true,
        diagnostics: { accessDeniedStatus: status },
      });
    },
  );

  it.runIf(usable).each([
    [0, 'failed_dial', { heldMs: 0, drops: 0, failedDials: 3, unreachable: true }, 3],
    [1_000_000, 'drop', { heldMs: 240_000, drops: 5, failedDials: 0, unreachable: false }, 5],
  ] as const)(
    'uses media progress (%d µs), not time open, to classify a slow early exit',
    async (mediaTime, cause, expected, attempts) => {
      const ffmpeg = stub('slow-end', [`printf "%s\\n" out_time_us=${mediaTime}`, 'exit 1']);
      const opens: { at: number; cause: string | undefined }[] = [];
      const closed: number[] = [];
      let clock = 0;
      const result = await soakStream(URL_, {
        seconds: 240,
        ffmpegPath: ffmpeg,
        backoffMs: [0],
        // `now` stamps the legs, `monotonic` runs their durations: the point
        // of the fake clock is a held time no wall clock could fake.
        now: () => clock,
        monotonic: () => clock,
        onConnect: (at, retryAfter) => {
          opens.push({ at, cause: retryAfter });
          clock += 48_000;
        },
        onDisconnect: (heldMs) => closed.push(heldMs),
      });

      expect(opens).toEqual(
        Array.from({ length: attempts }, (_, leg) => ({
          at: leg * 48_000,
          cause: leg === 0 ? undefined : cause,
        })),
      );
      expect(closed).toEqual(Array(attempts).fill(48_000));
      expect(result).toMatchObject(expected);
    },
  );

  it.runIf(usable)('honours a lower dead-connection limit', async () => {
    const result = await soakStream(URL_, {
      seconds: 60,
      ffmpegPath: refuses,
      maxDeadConnections: 1,
    });
    expect(result.legs).toHaveLength(1);
    expect(result.unreachable).toBe(true);
  });

  it.runIf(usable)('reports a spawn failure as unreachable rather than hanging', async () => {
    const result = await soakStream(URL_, {
      seconds: 60,
      ffmpegPath: join(dir, 'does-not-exist'),
      backoffMs: [0],
    });
    expect(result.unreachable).toBe(true);
    expect(result.legs[0]?.error).toContain('spawn failed');
  });

  it
    .runIf(usable)
    .each([
      'Error opening output file pipe:3.',
      'Error while opening decoder for input stream #0:0',
    ])('retries without the sampler after a video failure: %s', async (message) => {
    const marker = join(dir, 'video-output-failed');
    const ffmpeg = stub('video-output-fails', [
      'for arg in "$@"; do',
      '  if [ "$arg" = pipe:3 ]; then',
      `    touch '${marker}'`,
      `    printf '%s\\n' '${message}' 'https://provider.example/private-stream: video output failed' >&2`,
      '    exit 1',
      '  fi',
      'done',
      ...serveUntilKilled,
    ]);
    const failures: string[] = [];
    const causes: (string | undefined)[] = [];
    const result = await soakStream(URL_, {
      seconds: 3,
      ffmpegPath: ffmpeg,
      sampleVideo: true,
      onSamplerFailure: (detail) => failures.push(detail),
      onConnect: (_at, retryAfter) => causes.push(retryAfter),
      maxDeadConnections: 1,
      backoffMs: [0],
    });
    expect(readFileSync(marker, 'utf8')).toBe('');
    expect(result).toMatchObject({
      drops: 0,
      failedDials: 0,
      unreachable: false,
      diagnostics: { samplerFailed: 'video', videoCoverage: { reason: 'decoder_error' } },
    });
    expect(failures).toEqual(['video output failed']);
    expect(causes).toEqual([undefined, 'sampler_fallback']);
    expect(result.legs).toHaveLength(1);
  });

  it.runIf(usable)(
    'keeps video sampling after a missing audio track',
    async () => {
      const ffmpeg = stub('missing-audio', [
        'for arg in "$@"; do',
        '  if [ "$arg" = 0:a:0 ]; then',
        `    printf '%s\\n' "Stream map '0:a:0' matches no streams." >&2`,
        '    exit 1',
        '  fi',
        'done',
        ...videoFrames(13),
        'exec sleep 60',
      ]);
      const result = await soakStream(URL_, {
        // The retry must have at least two seconds left to dial. Leave room for
        // the first child to exit and the retry to deliver both video pipes in CI.
        seconds: 7,
        ffmpegPath: ffmpeg,
        audioTrack: 0,
        sampleVideo: true,
        backoffMs: [0],
      });
      expect(result).toMatchObject({
        drops: 0,
        failedDials: 0,
        unreachable: false,
        diagnostics: {
          audio: { kind: 'missing', track: 0, observedSeconds: 0 },
          visual: { kind: 'freeze', seconds: 12 },
          videoCoverage: { usableFrames: 13 },
          samplerFailed: 'audio',
        },
      });
      expect(result.legs).toHaveLength(1);
    },
    15_000,
  );

  it.runIf(usable).each([
    ['decode_budget', 7680, 4320, 1024],
    ['memory_pressure', 3840, 2160, 256],
  ] as const)(
    'keeps the transport and audio when video is deferred: %s',
    async (reason, width, height, freeMiB) => {
      vi.mocked(process.availableMemory).mockReturnValue(freeMiB * 1024 * 1024);
      const result = await soakStream(URL_, {
        seconds: 3,
        ffmpegPath: recordsArgs,
        sampleVideo: { width, height },
        audioTrack: 0,
      });
      const args = readFileSync(argsFile, 'utf8').split('\n');
      expect(args).toContain('0:a:0');
      expect(args).not.toContain('pipe:3');
      expect(args).not.toContain('-max_pixels:v');
      expect(result).toMatchObject({
        drops: 0,
        failedDials: 0,
        diagnostics: { videoCoverage: { reason, usableFrames: 0 } },
      });
    },
  );

  it.runIf(usable)('does not count a decoder size rejection after progress as a drop', async () => {
    const ffmpeg = stub('pixel-limit', [
      'for arg in "$@"; do',
      '  if [ "$arg" = -max_pixels:v ]; then',
      "    printf 'out_time_us=3000000\\n' >&1",
      "    printf 'Picture size 7680x4320 exceeds specified max pixel count 9437184\\n' >&2",
      '    exit 1',
      '  fi',
      'done',
      ...serveUntilKilled,
    ]);
    const result = await soakStream(URL_, {
      seconds: 3,
      ffmpegPath: ffmpeg,
      sampleVideo: { width: 3840, height: 2160 },
      backoffMs: [0],
    });
    expect(result.legs).toHaveLength(1);
    expect(result).toMatchObject({
      drops: 0,
      failedDials: 0,
      diagnostics: { videoCoverage: { reason: 'decode_budget' } },
    });
  });

  it
    .runIf(usable)
    .each([
      '[aist#0:1/aac @ 0x1] Error submitting packet to decoder',
      '[h264 @ 0x1] error while decoding MB 4 9',
    ])('keeps burst coverage despite a recoverable error: %s', async (message) => {
    const ffmpeg = stub('video-burst', [
      'for arg in "$@"; do',
      '  if [ "$arg" = pipe:3 ]; then',
      `    printf '%s\\n' '${message}' >&2`,
      ...videoFrames(46),
      '    break',
      '  fi',
      'done',
      'exec sleep 60',
    ]);
    const options = { seconds: 3, ffmpegPath: ffmpeg, sampleVideo: true, audioTrack: 0 };
    const [sampled, busy, unknown] = await Promise.all([
      soakStream(URL_, options),
      soakStream(URL_, options),
      soakStream(URL_, { ...options, sampleVideo: false }),
    ]);
    expect(sampled.heldMs).toBeLessThan(10_000);
    expect(sampled.diagnostics?.videoCoverage).toMatchObject({
      sampledSeconds: 45,
      usableFrames: 46,
      longestWindowSeconds: 45,
      maxTestedPeriodSeconds: 23,
    });
    expect(sampled.diagnostics?.videoCoverage?.reason).toBeUndefined();
    if (message.startsWith('[aist')) {
      expect(sampled.contentObservation?.coverage.longestWindowSeconds).toBe(45);
    } else {
      expect(sampled.contentObservation).toBeUndefined();
    }
    expect(busy.contentObservation).toBeUndefined();
    expect(busy.diagnostics?.videoCoverage).toMatchObject({
      reason: 'sampler_busy',
      usableFrames: 0,
    });
    expect(unknown.diagnostics?.videoCoverage).toMatchObject({ reason: 'no_known_video' });
  });

  it.runIf(usable)(
    'adds sampled time without joining runs across reconnects',
    async () => {
      const marker = join(dir, 'video-reconnected');
      const ffmpeg = stub('video-reconnect', [
        ...videoFrames(7),
        `[ ! -e '${marker}' ] || exec sleep 60`,
        `touch '${marker}'`,
        'exec sleep 2.1',
      ]);
      const result = await soakStream(URL_, {
        seconds: 4.7,
        ffmpegPath: ffmpeg,
        sampleVideo: true,
        backoffMs: [0],
      });
      expect(result.legs).toHaveLength(2);
      expect(result.diagnostics?.visual).toBeUndefined();
      expect(result.contentObservation).toBeUndefined();
      expect(result.diagnostics?.videoCoverage).toEqual({
        sampledSeconds: 12,
        usableFrames: 14,
        longestWindowSeconds: 6,
        maxTestedPeriodSeconds: 0,
        reason: 'insufficient_coverage',
      });
    },
    10_000,
  );

  it.runIf(usable)(
    'keeps the tested range when an incomplete leg with a decode error precedes a clean reconnect',
    async () => {
      const marker = join(dir, 'video-recovered');
      const ffmpeg = stub('video-recovery', [
        `if [ -e '${marker}' ]; then`,
        ...videoFrames(9),
        '  exec sleep 60',
        'fi',
        `touch '${marker}'`,
        ...videoFrames(5),
        'printf "%s\\n" out_time_us=4000000',
        "printf '%s\\n' '[h264 @ 0x1] error while decoding MB 4 9' >&2",
        'sleep 2.1',
        'exit 1',
      ]);
      const result = await soakStream(URL_, {
        seconds: 5,
        ffmpegPath: ffmpeg,
        sampleVideo: true,
        backoffMs: [0],
      });
      expect(result.legs).toHaveLength(2);
      expect(result.contentObservation?.reconnected).toBe(true);
      expect(result.diagnostics?.videoCoverage).toEqual({
        usableFrames: 14,
        sampledSeconds: 12,
        longestWindowSeconds: 8,
        maxTestedPeriodSeconds: 4,
      });
    },
    10_000,
  );

  it.runIf(usable)('records both sampler failures when each needs a separate retry', async () => {
    const ffmpeg = stub('both-samplers-fail', [
      'for arg in "$@"; do',
      '  case "$arg" in',
      "    pipe:3) printf '%s\\n' 'Error opening output file pipe:3.' >&2; exit 1 ;;",
      "    0:a:0) printf '%s\\n' 'Error initializing filters' >&2; exit 1 ;;",
      '  esac',
      'done',
      ...serveUntilKilled,
    ]);
    const result = await soakStream(URL_, {
      seconds: 3,
      ffmpegPath: ffmpeg,
      audioTrack: 0,
      sampleVideo: true,
      backoffMs: [0],
    });
    expect(result).toMatchObject({
      failedDials: 0,
      unreachable: false,
      diagnostics: { samplerFailed: 'both' },
    });
    expect(result.legs).toHaveLength(1);
  });

  it.runIf(usable)('samples the requested alternate track from fd 4', async () => {
    const ffmpeg = stub('alternate-audio', [
      `printf '%s\\n' "$@" > '${argsFile}'`,
      "printf '%s\\n' 'frame:0 pts:0 pts_time:0' 'lavfi.astats.Overall.Peak_level=-22' >&4",
      'exec sleep 60',
    ]);
    const result = await soakStream(URL_, { seconds: 3, ffmpegPath: ffmpeg, audioTrack: 1 });
    const args = readFileSync(argsFile, 'utf8').trimEnd().split('\n');
    expect(args.slice(args.indexOf('0:a:1') - 1)).toEqual([
      '-map',
      '0:a:1',
      '-af',
      SOAK_AUDIO_FILTER,
      '-filter_threads',
      '1',
      '-f',
      'null',
      '-',
    ]);
    expect(result.diagnostics?.audio).toMatchObject({
      kind: 'audible',
      track: 1,
      observedSeconds: 0.1,
    });
  });

  it
    .runIf(usable)
    .each([
      'Error initializing filter',
      'Error initializing filters',
      '[Parsed_ametadata_3 @ 0x1] Could not open pipe:4: Invalid argument',
    ])('does not charge filter setup to transport: %s', async (message) => {
    const ffmpeg = stub('audio-filter-setup-fails', [
      'for arg in "$@"; do',
      '  if [ "$arg" = 0:a:0 ]; then',
      `    printf '%s\\n' '${message}' >&2`,
      '    exit 1',
      '  fi',
      'done',
      ...serveUntilKilled,
    ]);
    const result = await soakStream(URL_, {
      seconds: 3,
      ffmpegPath: ffmpeg,
      audioTrack: 0,
      backoffMs: [0],
      maxDeadConnections: 1,
    });
    expect(result.legs).toHaveLength(1);
    expect(result).toMatchObject({
      failedDials: 0,
      unreachable: false,
      diagnostics: { audio: { kind: 'unavailable' }, samplerFailed: 'audio' },
    });
  });

  it.runIf(usable)('records a served sampled leg as a drop when the input fails', async () => {
    const ffmpeg = stub('sampled-input-drop', [
      'printf "%s\\n" out_time_us=0',
      'sleep 1',
      'printf "%s\\n" out_time_us=1000000',
      'sleep 2',
      'printf "%s\\n" "Error during demuxing: Connection timed out" >&2',
      'exit 1',
    ]);
    const result = await soakStream(URL_, {
      seconds: 4,
      ffmpegPath: ffmpeg,
      sampleVideo: true,
      backoffMs: [0],
    });
    expect(result.drops).toBe(1);
    expect(result.legs).toMatchObject([{ dropped: true, failedDial: false }]);
    expect(result.diagnostics?.progress).toBeDefined();
    expect(result.diagnostics?.samplerFailed).toBeUndefined();
  });

  it.runIf(usable)(
    'keeps a refused sampled dial separate from sampler setup failures',
    async () => {
      const result = await soakStream(URL_, {
        seconds: 60,
        ffmpegPath: refuses,
        sampleVideo: true,
        maxDeadConnections: 1,
        backoffMs: [0],
      });
      expect(result).toMatchObject({ failedDials: 1, drops: 0, unreachable: true });
      expect(result.legs).toMatchObject([{ failedDial: true }]);
      expect(result.diagnostics?.samplerFailed).toBeUndefined();
    },
  );

  it.runIf(usable)('stops between connections when told to', async () => {
    let calls = 0;
    const result = await soakStream(URL_, {
      seconds: 30,
      ffmpegPath: drops,
      backoffMs: [0],
      // Let the first connection finish, then stop.
      stop: () => ++calls > 3,
    });
    expect(result.legs.length).toBeLessThan(5);
  });

  it.runIf(usable)(
    'counts a refused reconnect as a failed dial, not a drop',
    async () => {
      // The regression, from the first real run: 100 seconds played, one real
      // drop, then three immediate reconnects refused -- recorded as four drops.
      const result = await soakStream(URL_, {
        seconds: 60,
        ffmpegPath: servesThenRefuses,
        backoffMs: [0],
      });
      expect(result.drops).toBe(1);
      expect(result.failedDials).toBe(3);
      expect(result.unreachable).toBe(true);
      expect(result.legs[0]?.dropped).toBe(true);
      expect(result.legs.slice(1).every((leg) => leg.failedDial && !leg.dropped)).toBe(true);
    },
    20_000,
  );

  it.runIf(usable)('treats a leg of exactly one second as a failed dial', async () => {
    // The boundary slip: a refusal at 1.0s cleared a one-second floor.
    const result = await soakStream(URL_, {
      seconds: 60,
      ffmpegPath: returnsAfterOneSecond,
      backoffMs: [0],
      maxDeadConnections: 1,
    });
    expect(result.legs[0]?.failedDial).toBe(true);
    expect(result.drops).toBe(0);
  });

  it.runIf(usable)('waits before each reconnect', async () => {
    const startedAt = Date.now();
    await soakStream(URL_, {
      seconds: 60,
      ffmpegPath: refuses,
      backoffMs: [400, 800],
    });
    // Three dials, so two waits: 400ms then 800ms.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_200);
  });

  it.runIf(usable)('never reconnects sooner than the minimum gap', async () => {
    // The account-wide cooldown overrides a shorter backoff step: a provider
    // still counting the connection that just closed would see an early
    // reconnect as one too many.
    const startedAt = Date.now();
    await soakStream(URL_, {
      seconds: 60,
      ffmpegPath: refuses,
      backoffMs: [0],
      minGapMs: 500,
    });
    // Three dials, two gaps of at least 500ms.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_000);
  });

  it.runIf(usable)('reports each connection as it opens', async () => {
    const opened: number[] = [];
    const result = await soakStream(URL_, {
      seconds: 60,
      ffmpegPath: refuses,
      backoffMs: [0],
      onConnect: (at) => opened.push(at),
    });
    expect(opened).toEqual(result.legs.map((leg) => leg.startedAt));
  });

  it.runIf(usable)('can be stopped during a backoff wait', async () => {
    const startedAt = Date.now();
    const result = await soakStream(URL_, {
      seconds: 60,
      ffmpegPath: refuses,
      backoffMs: [30_000],
      stop: () => Date.now() - startedAt > 500,
    });
    expect(result.stopped).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it.runIf(usable)('stamps each leg with its own start time', async () => {
    const result = await soakStream(URL_, {
      seconds: 60,
      ffmpegPath: refuses,
      backoffMs: [300],
    });
    const [first, second] = result.legs;
    // The second leg starts after the first ended *and* after the wait -- a
    // running sum of durations would put it too early.
    expect(
      (second?.startedAt ?? 0) - ((first?.startedAt ?? 0) + (first?.heldMs ?? 0)),
    ).toBeGreaterThanOrEqual(250);
  });

  it.runIf(usable)('kills a connection already running rather than waiting it out', async () => {
    // The point of the stop hook. runLanes stops *dispatching* on an abort,
    // which is right for a ten-second probe and wrong for a three-minute soak:
    // without this a viewer arriving would wait out every soak in flight
    // before getting the connections back.
    const startedAt = Date.now();
    const result = await soakStream(URL_, {
      seconds: 30,
      ffmpegPath: holds,
      stop: () => Date.now() - startedAt > 1_000,
    });
    // Well inside the 30s budget it was given.
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    // The killed connection is not recorded: charging the stream for a
    // connection this process cut would invent evidence against it.
    expect(result.legs).toEqual([]);
    expect(result.drops).toBe(0);
    // And it says so, which is what keeps the request in the queue. Without
    // this a stopped soak looked identical to a measured clean one and was
    // marked done unmeasured.
    expect(result.stopped).toBe(true);
  });

  it.runIf(usable)('does not stop when the hook stays false', async () => {
    const result = await soakStream(URL_, {
      seconds: 3,
      ffmpegPath: holds,
      stop: () => false,
    });
    expect(result.legs).toHaveLength(1);
    expect(result.legs[0]?.dropped).toBe(false);
    expect(result.stopped).toBe(false);
  });

  it.runIf(usable)('does not hand ffmpeg a media-time length', async () => {
    // The regression. `-t` is media time, and a live provider bursts buffered
    // stream on connect, so a healthy feed reached its `-t` before the wall
    // clock did and every such early finish was recorded as a drop. The first
    // real soak of a feed already seen playing clean for five minutes came back
    // with four drops, every one manufactured.
    await soakStream(URL_, { seconds: 3, ffmpegPath: recordsArgs });
    const args = readFileSync(argsFile, 'utf8').split('\n');
    expect(args).not.toContain('-t');
  });

  it.runIf(usable)('writes to the null muxer, which accepts any track', async () => {
    // A real container refuses some codecs and data tracks, and a refusal
    // makes ffmpeg exit on the spot -- which a soak would record as a drop.
    await soakStream(URL_, { seconds: 3, ffmpegPath: recordsArgs });
    const args = readFileSync(argsFile, 'utf8').split('\n');
    expect(args[args.indexOf('-f') + 1]).toBe('null');
    expect(args).not.toContain('mpegts');
    expect(args).not.toContain('-max_pixels:v');
    expect(args).not.toContain('pipe:3');
    expect(args.some((arg) => arg.startsWith('0:a:'))).toBe(false);
    expect(args).not.toContain(SOAK_AUDIO_FILTER);
  });

  it.runIf(usable)('counts a connection still serving at the deadline as clean', async () => {
    const startedAt = Date.now();
    const result = await soakStream(URL_, { seconds: 3, ffmpegPath: holds });
    expect(result.drops).toBe(0);
    expect(result.legs).toEqual([
      {
        startedAt: expect.any(Number),
        heldMs: expect.any(Number),
        dropped: false,
        failedDial: false,
        error: '',
      },
    ]);
    // Ended by the soak's clock, not by the stub, which would have run a minute.
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  it('refuses a hostile url without spawning anything', async () => {
    const result = await soakStream('file:///etc/passwd', { seconds: 60 });
    expect(result).toEqual({
      legs: [],
      heldMs: 0,
      drops: 0,
      failedDials: 0,
      unreachable: false,
      stopped: false,
    });
  });

  it('does not dial when less than the dial floor is left', async () => {
    // Too little time for a connection to show anything: it could only come
    // back as a failed dial the stream had not earned.
    const result = await soakStream(URL_, { seconds: 1, ffmpegPath: '/bin/false' });
    expect(result.legs).toEqual([]);
  });

  it('spends nothing when the budget is already gone', async () => {
    // A zero-second window is empty before the first dial: no leg runs.
    const result = await soakStream(URL_, { seconds: 0 });
    expect(result.legs).toEqual([]);
    expect(result.heldMs).toBe(0);
  });

  it.runIf(usable)('keeps its window through a wall-clock step backwards', async () => {
    // NTP corrections step Date.now while this process keeps running -- the
    // worker loop treats those steps as real (loop.ts). The soak's budget and
    // the durations it reports are measured on the monotonic clock, so a step
    // backwards mid-leg must neither grant the window extra time nor shrink
    // the held time a drop is judged by. (The leg's own kill is a timer, so
    // it never followed the wall clock.)
    const realNow = Date.now;
    const t0 = realNow();
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      calls += 1;
      return calls === 1 ? t0 : t0 - 30_000;
    });
    const closed: number[] = [];
    try {
      const result = await soakStream(URL_, {
        seconds: 3,
        ffmpegPath: holds,
        onDisconnect: (heldMs) => closed.push(heldMs),
      });
      // One clean leg of the asked-for length: not the extra 30s a backwards
      // step would grant the window, and not a negative or shrunken held time.
      expect(result.legs).toHaveLength(1);
      expect(result.legs[0]?.dropped).toBe(false);
      expect(result.legs[0]?.failedDial).toBe(false);
      expect(result.legs[0]?.heldMs).toBeGreaterThanOrEqual(2_500);
      expect(result.legs[0]?.heldMs).toBeLessThan(10_000);
      expect(result.heldMs).toBe(result.legs[0]?.heldMs);
      expect(closed).toEqual([result.legs[0]?.heldMs]);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
    expect(realNow() - t0).toBeLessThan(10_000);
  });
});
