import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOAK_BLACKOUT_FILTER, SoakBlackoutMonitor } from '../../src/lib/soak-blackout.ts';
import {
  SOAK_VIDEO_MAX_PIXELS,
  SOAK_VISUAL_FILTER,
  SoakVisualMonitor,
} from '../../src/lib/soak-visual.ts';

const duration = 24;
const fixtures = [
  { name: 'slate', cycle: 1, gop: 60 },
  { name: 'animation', cycle: 6, gop: 60 },
  { name: 'long-gop', cycle: 6, gop: 360 },
  { name: 'sports-motion', cycle: duration, gop: 120 },
];

function fixtureFrames(cycle) {
  const frames = Buffer.alloc(18 * 16 * 60 * duration);
  let offset = 0;
  for (let second = 0; second < duration; second += 1) {
    const scene = second % cycle;
    const tile = Buffer.alloc(18 * 16);
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 18; x += 1) {
        const shade = Math.sin((x >> 1) * 397 + (y >> 1) * 149 + scene * 547) * 10_000;
        tile[y * 18 + x] = shade - Math.floor(shade) > 0.5 ? 215 : 40;
      }
    }
    for (let frame = 0; frame < 60; frame += 1) {
      offset += tile.copy(frames, offset);
    }
  }
  return frames;
}

function ffmpeg(args, stdio, input) {
  const result = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', ...args], { stdio, input });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr?.toString() || `ffmpeg: ${result.status}`);
  return result.output;
}

function measure(file, mode) {
  const video = [
    '-map',
    '0:V:0',
    '-vf',
    `${SOAK_VISUAL_FILTER},${SOAK_BLACKOUT_FILTER}`,
    '-fps_mode',
    'passthrough',
    '-threads',
    '1',
    '-c:v',
    'rawvideo',
    '-f',
    'rawvideo',
    'pipe:3',
  ];
  const [, , stderr, frames, , metadata] = ffmpeg(
    [
      '-v',
      'info',
      '-nostats',
      '-benchmark',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      ...(mode === 'copy' ? [] : ['-max_pixels:v', String(SOAK_VIDEO_MAX_PIXELS)]),
      ...(mode === 'keyframes' ? ['-skip_frame:v', 'nokey'] : []),
      '-i',
      file,
      '-map',
      '0',
      '-c',
      'copy',
      '-f',
      'null',
      '-',
      ...(mode === 'copy' ? [] : video),
    ],
    ['ignore', 'ignore', 'pipe', 'pipe', 'ignore', 'pipe'],
  );
  const timing = /utime=([\d.]+)s stime=([\d.]+)s.*\n.*maxrss=(\d+)KiB/.exec(stderr.toString());
  if (!timing) throw new Error('FFmpeg did not report CPU time and peak RSS');
  const monitor = new SoakVisualMonitor();
  let index = 0;
  let detectedAt;
  const timestamps = new SoakBlackoutMonitor((time) => {
    monitor.timestamp(time);
    monitor.write(frames.subarray(index, index + 72));
    index += 72;
    if (detectedAt === undefined && monitor.finding) detectedAt = time;
  });
  for (const line of metadata.toString().split('\n')) timestamps.line(line);
  if (index !== frames.length) throw new Error('Video frames and timestamps do not match');
  return {
    cpu: ((Number(timing[1]) + Number(timing[2])) * 60) / duration,
    rssMiB: (Number(timing[3]) / 1024).toFixed(1),
    coverage: monitor.result(),
    finding: monitor.finding,
    detectedAt,
  };
}

const directory = mkdtempSync(join(tmpdir(), 'podium-soak-video-'));
try {
  for (const size of ['1920:1080', '3840:2160']) {
    for (const { name, cycle, gop } of fixtures) {
      const file = join(directory, 'fixture.ts');
      const scale = `scale=${size}:flags=bilinear,format=yuv420p10le`;
      // Give the non-repeating fixture moving detail as well as coarse scene changes.
      const filters =
        name === 'sports-motion'
          ? [
              '-f',
              'lavfi',
              '-i',
              'testsrc2=size=320x180:rate=60',
              '-filter_complex',
              `[0:v]scale=320:180:flags=neighbor,format=yuv420p[tiles];[tiles][1:v]blend=all_mode=normal:all_opacity=0.6,${scale}`,
            ]
          : ['-vf', scale];
      ffmpeg(
        [
          '-v',
          'error',
          '-y',
          '-filter_threads',
          '1',
          '-filter_complex_threads',
          '1',
          '-f',
          'rawvideo',
          '-pixel_format',
          'gray',
          '-video_size',
          '18x16',
          '-framerate',
          '60',
          '-i',
          'pipe:0',
          ...filters,
          '-t',
          String(duration),
          '-c:v',
          'libx265',
          '-preset',
          'ultrafast',
          '-x265-params',
          `pools=4:frame-threads=2:keyint=${gop}:scenecut=0:open-gop=0:log-level=error`,
          '-f',
          'mpegts',
          file,
        ],
        ['pipe', 'ignore', 'inherit'],
        fixtureFrames(cycle),
      );
      const copy = measure(file, 'copy');
      for (const mode of ['copy', 'current', 'keyframes']) {
        const result = mode === 'copy' ? copy : measure(file, mode);
        console.log(
          JSON.stringify({
            size,
            fixture: name,
            mode,
            cpuSecondsPerMediaMinute: result.cpu.toFixed(2),
            extraCpuSecondsPerMediaMinute: (result.cpu - copy.cpu).toFixed(2),
            peakRssMiB: result.rssMiB,
            frames: result.coverage.usableFrames,
            coverageReason: result.coverage.reason ?? null,
            finding: result.finding ?? null,
            firstFindingMediaSeconds: result.detectedAt ?? null,
          }),
        );
      }
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
