/**
 * ffprobe-based stream analysis.
 *
 * Two bounded subprocesses per stream, both hard-killed on timeout: ffprobe for
 * codec/resolution/fps, then one ffmpeg read that yields bitrate and blackness
 * together.
 *
 * Short probes do not look for loops. The longer soak can sample video for
 * advisory findings while it already holds the connection.
 */

import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { type ChildProcess, spawn } from 'child_process';
import { mergeSoakAudio, SOAK_AUDIO_FILTER, type SoakAudio, SoakAudioMonitor } from './soak-audio';
import {
  mergeSoakBlackout,
  SOAK_BLACKOUT_FILTER,
  type SoakBlackout,
  SoakBlackoutMonitor,
} from './soak-blackout';
import type { SoakContentObservation } from './soak-content';
import type { SoakAccessDeniedStatus, SoakSamplerFailure } from './soak-diagnostics';
import { mergeSoakProgress, type SoakProgress, SoakProgressMonitor } from './soak-progress';
import {
  emptySoakVideoCoverage,
  SOAK_VIDEO_MAX_PIXELS,
  type SoakLoopCandidate,
  type SoakVideoCoverage,
  type SoakVideoReason,
  type SoakVisual,
  type SoakVisualCandidates,
  SoakVisualMonitor,
  soakVisualFilter,
} from './soak-visual';

const runningChildren = new Set<ChildProcess>();

/** Keep subprocesses killable if the process exits during a media operation. */
export function trackChild(child: ChildProcess): void {
  runningChildren.add(child);
  child.once('close', () => runningChildren.delete(child));
}

/**
 * Append a chunk, keeping at most the last `max` characters.
 *
 * ffprobe prints its JSON report once, at the end, and its errors line by
 * line before that -- the useful part of either stream is always the tail. A
 * server that answers a probe with an endless error banner was otherwise
 * buffered in full for the whole timeout, tens of MB per probe times the
 * lane width; `sampleStream` already clipped, and `probe` now does too, by
 * the same reasoning.
 */
export function clipTail(current: string, chunk: string, max: number): string {
  return current.length + chunk.length <= max ? current + chunk : (current + chunk).slice(-max);
}

process.on('exit', () => {
  for (const child of runningChildren) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore
    }
  }
});

interface AudioTrack {
  index?: number;
  language?: string;
  codec: string;
  channels: number;
  channelLayout: string;
  bitrateKbps: number;
  sampleRate: number;
}

export interface ProbeResult {
  alive: boolean;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  videoCodec: string;
  audioCodec: string;
  /** All audio tracks in source order. Absent on verdicts cached before multi-track support. */
  audioTracks?: AudioTrack[];
  /** Language of the track selected for the summary. */
  audioLanguage?: string;
  /** Pixel format from ffprobe, e.g. "yuv420p". Published for Dispatcharr's UI. */
  pixelFormat: string;
  /** Audio channel count from ffprobe (2 = stereo, 6 = 5.1). Published for Dispatcharr's UI. */
  audioChannels: number;
  /** ffprobe's layout name for that track, e.g. "stereo" or "5.1(side)". */
  channelLayout: string;
  /** Declared bitrate of that track in kbps, 0 when the container omits it. */
  audioBitrateKbps: number;
  /** Sample rate of that track in Hz, e.g. 48000. */
  audioSampleRate: number;
  elapsedMs: number;
  error: string;
  /** True when bitrate came from reading the stream rather than its metadata. */
  bitrateMeasured?: boolean;
  /**
   * True when the sampled window was mostly a black screen.
   *
   * The failure every quality metric misses: a stream that is alive, correctly
   * sized and comfortably above the bitrate floor, showing a "channel
   * unavailable" slate.
   */
  black?: boolean;
  blackSeconds?: number;
  /**
   * ffprobe's `field_order`: `progressive`, `tt`/`bb`/`tb`/`bt` when
   * interlaced, `unknown` when it could not tell. Optional because every
   * verdict cached before this existed is missing it, and absent must read as
   * "not known to be interlaced" rather than as progressive.
   */
  fieldOrder?: string;
  /**
   * ffprobe's `color_transfer`: `arib-std-b67` for HLG, `smpte2084` for PQ
   * (HDR10), `bt709` for SDR. The one field that separates a provider's HLG
   * variant of a channel from its HDR10 one -- both are hevc / yuv420p10le /
   * 3840x2160 in every other respect. Optional because live TS streams often
   * omit it, and absent must read as "not known" rather than as SDR.
   */
  colorTransfer?: string;
  /** ffprobe's `color_primaries`, e.g. `bt2020` or `bt709`. Optional as above. */
  colorPrimaries?: string;
}

/**
 * Whether the picture is interlaced, from ffprobe's `field_order`.
 *
 * The three answers are not two: `unknown` is common on a short read of a live
 * TS, and treating it as interlaced would halve the frame rate of streams
 * nobody has established anything about. Only an explicit field order counts.
 */
export function isInterlaced(result: Pick<ProbeResult, 'fieldOrder'>): boolean {
  const order = result.fieldOrder;
  if (!order) return false;
  return order === 'tt' || order === 'bb' || order === 'tb' || order === 'bt';
}

export const DEAD: Omit<ProbeResult, 'elapsedMs' | 'error'> = {
  alive: false,
  width: 0,
  height: 0,
  fps: 0,
  bitrateKbps: 0,
  videoCodec: '',
  audioCodec: '',
  pixelFormat: '',
  audioChannels: 0,
  channelLayout: '',
  audioBitrateKbps: 0,
  audioSampleRate: 0,
};

export interface ProbeOptions {
  /**
   * Read a few seconds of the stream to measure bitrate when the container
   * does not declare one.
   *
   * Live TS/HLS almost never reports `bit_rate` in either the stream or the
   * format block, so without this the highest-weighted scoring term is always
   * zero and same-resolution streams cannot be ranked at all. Cheap in
   * practice: these providers deliver far faster than realtime, so five
   * seconds of stream measured in about a third of a second.
   */
  measureBitrate?: boolean;
  measureSeconds?: number;
  ffmpegPath?: string;
  detectBlack?: boolean;
  /** Fraction of the sampled window that must be black to call it black. */
  blackRatio?: number;
  /** Hard ceiling. A stream that has not answered by then is treated as dead. */
  timeoutMs?: number;
  /**
   * The knob that dominates total run time. The tool this replaces used 30s per
   * stream; ffprobe reliably resolves codec, resolution, fps and bitrate well
   * before that on a live HLS/TS source.
   */
  analyzeSeconds?: number;
  userAgent?: string;
  ffprobePath?: string;
  /**
   * When true, allows audio-only streams (no video track) to be considered alive.
   * If false (default), missing video track marks the stream as DEAD.
   */
  audioOnly?: boolean;
  /**
   * Called with the last few lines of ffprobe's stderr when a check exits
   * non-zero, for debug logging. Logging only: what reaches the stored verdict
   * stays the last stderr line alone, so `deadReason` classification never
   * varies with logging settings. Already passed through `deadDetail` -- no
   * connection URLs or credentials.
   */
  onStderrTail?: (tail: string) => void;
}

export interface FfprobeStream {
  index?: number;
  tags?: { language?: string };
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  /**
   * `progressive`, one of `tt`/`bb`/`tb`/`bt` for interlaced, or `unknown`.
   * Already in `-show_streams` output; reading it costs nothing extra.
   */
  field_order?: string;
  /**
   * `arib-std-b67` (HLG), `smpte2084` (PQ) or `bt709` (SDR). Also already in
   * `-show_streams` output; ffprobe omits the key when the stream does not say.
   */
  color_transfer?: string;
  /** `bt2020`, `bt709`. Omitted by ffprobe when unknown, as above. */
  color_primaries?: string;
  bit_rate?: string;
  pix_fmt?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string;
}

interface FfprobePayload {
  streams?: FfprobeStream[];
  format?: { bit_rate?: string };
}

/**
 * `-user_agent` only applies to HTTP inputs.
 *
 * ffmpeg rejects it outright for a file path -- "Option not found" -- so
 * passing it unconditionally makes the probe work only against http(s) URLs.
 * Real provider streams are HTTP, which is why this went unnoticed, but it also
 * meant none of this could be exercised against a local file.
 */
export function userAgentArgs(url: string, userAgent: string): string[] {
  return /^https?:\/\//i.test(url) ? ['-user_agent', userAgent] : [];
}

/**
 * The transports a stream URL may name, and what each one may reach.
 *
 * A stream URL is not ours: it arrives in the provider's M3U, through
 * Dispatcharr, from whoever sells the subscription. The playlist at the end of
 * it is theirs too, and an HLS playlist can name the protocol of each segment
 * -- so a remote input that is allowed `file` can ask ffmpeg to read the
 * container's filesystem and mix it into the decode. Nothing here reads that
 * output back (it goes to /dev/null), but bitrate and blackness both come out
 * of it, which is enough to answer questions about a file a byte at a time.
 *
 * Hence a whitelist per scheme rather than one for "anything remote": an HTTP
 * input can follow a playlist to another HTTP segment, which is how HLS works,
 * and cannot open a UDP socket or a local file on the way. The transports each
 * entry carries are the ones its own protocol needs -- RTSP negotiates RTP over
 * UDP or TCP, RTMPS is RTMP inside TLS -- and no more.
 */
const PROTOCOL_WHITELISTS: Record<string, string> = {
  http: 'http,https,tcp,tls,crypto,data',
  https: 'http,https,tcp,tls,crypto,data',
  rtmp: 'rtmp,rtmpt,tcp,crypto,data',
  rtmps: 'rtmps,rtmpts,tcp,tls,crypto,data',
  rtsp: 'rtsp,rtp,udp,tcp,crypto,data',
  rtsps: 'rtsp,rtsps,rtp,udp,tcp,tls,crypto,data',
  srt: 'srt,udp,crypto,data',
  udp: 'udp,crypto,data',
  rtp: 'rtp,udp,crypto,data',
};

/** The scheme a URL names, lowercased, or empty for a bare path. */
export function schemeOf(url: string): string {
  return /^([a-z][a-z0-9+.-]*):/i.exec(url.trim())?.[1]?.toLowerCase() ?? '';
}

/**
 * The table's entry for a scheme, if it has one of its own.
 *
 * Not a bare index: `constructor:` is a scheme by the regex above, and indexing
 * a plain object with it finds `Object` on the prototype -- truthy, so a check
 * on the result let it through, and `spawn` stringified the function into
 * ffmpeg's whitelist argument.
 */
function whitelistFor(scheme: string): string | undefined {
  return Object.hasOwn(PROTOCOL_WHITELISTS, scheme) ? PROTOCOL_WHITELISTS[scheme] : undefined;
}

export function protocolArgs(url: string): string[] {
  // `rejectUrl` has already refused anything not in the table, so the fallback
  // is unreachable rather than a policy -- and if it ever becomes reachable, it
  // should be the strictest thing here rather than the loosest: no files, and
  // no network.
  return ['-protocol_whitelist', whitelistFor(schemeOf(url)) ?? 'crypto,data'];
}

/**
 * Why a URL cannot be handed to ffmpeg, or empty if it can.
 *
 * `spawn` takes an argv array and never a shell, so there is no injecting a
 * second command here. There is still argument injection: ffprobe takes its
 * input as a positional, so a "URL" of `-report` is read as an option and
 * writes a log file into the working directory instead of probing anything.
 * `--` would also end option parsing, but relying on it means relying on a
 * cmdutils behaviour across every ffmpeg build a self-hoster might have; a
 * stream URL that starts with a dash is not a stream URL, so say so instead.
 *
 * The scheme is checked against the table above rather than against a list of
 * schemes to refuse. Everything that used to fall outside `^https?://` was
 * handed the *local* whitelist, which is two bugs sharing a line: a provider
 * URL of `file:///app/data/podium.db` was probed with `file` allowed, and every
 * real streaming protocol -- rtmp, rtsp, srt, udp -- was refused by ffmpeg with
 * a protocol error that read like the stream was dead. One of those is a
 * disclosure and the other is a whole class of stream Podium could not measure;
 * naming the transports it does support fixes both at once.
 *
 * A bare path is refused with the rest. It used to be let through, with a
 * `file` whitelist, so the probe could be pointed at a sample on disk -- but an
 * M3U line is any string, Dispatcharr stores it as the stream's URL, and ffmpeg
 * opens a string with no scheme as a local file. That was `file://` by another
 * spelling, and nothing in Podium ever probed a sample that way.
 */
export function rejectUrl(url: string): string {
  if (url.trim() === '') return 'empty url';
  if (url.startsWith('-')) return 'refusing a url that begins with "-"';
  const scheme = schemeOf(url);
  if (!scheme) {
    return 'refusing a url with no scheme -- Podium probes network streams only';
  }
  if (!whitelistFor(scheme)) {
    // Worded to start the way the refusal above does: `deadReason` classifies
    // "refusing a url..." as `rejected`, and a message that reads the same to a
    // person but not to that test would land in the `other` bucket.
    return `refusing a url with a "${scheme}:" scheme -- Podium probes network streams only`;
  }
  return '';
}

export function parseFps(rate: string | undefined): number {
  if (!rate || rate === '0/0') return 0;
  if (rate.includes('/')) {
    const [num, den] = rate.split('/', 2);
    const numerator = Number(num);
    const denominator = Number(den);
    if (!denominator || !Number.isFinite(numerator) || !Number.isFinite(denominator)) return 0;
    return Math.round((numerator / denominator) * 100) / 100;
  }
  const value = Number(rate);
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

/**
 * The audio track a viewer will actually hear, out of everything on offer.
 *
 * Providers ship multi-track streams -- one of these carries HE-AAC stereo,
 * E-AC-3 stereo and E-AC-3 5.1 on the same channel -- and taking the first one
 * reported a "5.1 + Stereo" stream as 2-channel aac, because the stereo track
 * happens to be listed first. Most channels means best audio, which is also
 * ffmpeg's own default stream selection, so this is what a player picks too.
 *
 * Ties keep the earlier track: with nothing to separate them, the one the
 * provider listed first is the one a player defaults to.
 */
export function pickAudio(streams: FfprobeStream[]): FfprobeStream | undefined {
  let best: FfprobeStream | undefined;
  for (const stream of streams) {
    if (stream.codec_type !== 'audio') continue;
    if (!best || (stream.channels ?? 0) > (best.channels ?? 0)) best = stream;
  }
  return best;
}

/** A numeric ffprobe field, or 0 when absent or unparseable. */
function toNumber(raw: string | undefined): number {
  if (!raw) return 0;
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

/** ffprobe uses `und` when the language is undetermined. */
function audioLanguage(stream: FfprobeStream | undefined): string | undefined {
  const language = stream?.tags?.language?.trim().toLowerCase();
  return language && language !== 'und' ? language : undefined;
}

export function parsePayload(
  payload: FfprobePayload,
  audioOnly = false,
): Omit<ProbeResult, 'elapsedMs' | 'error'> {
  const video = (payload.streams ?? []).find((s) => s.codec_type === 'video');
  const audio = pickAudio(payload.streams ?? []);
  if (!video && !audio) return { ...DEAD };
  if (!video && !audioOnly) return { ...DEAD };

  let bitrate = 0;
  for (const source of [video?.bit_rate, audio?.bit_rate, payload.format?.bit_rate]) {
    if (!source) continue;
    const value = Number(source);
    if (Number.isFinite(value)) {
      bitrate = value / 1000;
      break;
    }
  }

  return {
    alive: true,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    // `??` alone was wrong: ffprobe returns the *string* `0/0` for an
    // undeterminable rate rather than omitting the key, so a nullish check
    // never reached `r_frame_rate` and the stream scored 0 on fps. Falling
    // back on the parsed value covers both the missing key and `0/0`.
    fps: video ? parseFps(video.avg_frame_rate) || parseFps(video.r_frame_rate) : 0,
    bitrateKbps: Math.round(bitrate * 100) / 100,
    videoCodec: video?.codec_name ?? '',
    audioCodec: audio?.codec_name ?? '',
    audioLanguage: audioLanguage(audio),
    audioTracks: (payload.streams ?? [])
      .filter((stream) => stream.codec_type === 'audio')
      .map((stream) => ({
        ...(stream.index !== undefined ? { index: stream.index } : {}),
        ...(audioLanguage(stream) ? { language: audioLanguage(stream) } : {}),
        codec: stream.codec_name ?? '',
        channels: stream.channels ?? 0,
        channelLayout: stream.channel_layout ?? '',
        bitrateKbps: Math.round(toNumber(stream.bit_rate) / 10) / 100,
        sampleRate: Math.round(toNumber(stream.sample_rate)),
      })),
    pixelFormat: video?.pix_fmt ?? '',
    ...(video?.field_order ? { fieldOrder: video.field_order } : {}),
    ...(video?.color_transfer ? { colorTransfer: video.color_transfer } : {}),
    ...(video?.color_primaries ? { colorPrimaries: video.color_primaries } : {}),
    audioChannels: audio?.channels ?? 0,
    channelLayout: audio?.channel_layout ?? '',
    // Unlike video, audio tracks do declare a bitrate in these streams -- ac3
    // and E-AC-3 carry it in the syncframe and aac in the ADTS header -- so
    // this needs no sampling to be worth reading.
    audioBitrateKbps: Math.round(toNumber(audio?.bit_rate) / 10) / 100,
    audioSampleRate: Math.round(toNumber(audio?.sample_rate)),
  };
}

export interface SampleResult {
  bitrateKbps: number;
  blackSeconds: number;
  /** True when the sample was cut short, so it covers less than the full window. */
  truncated?: boolean;
}

/**
 * Parse what ffmpeg wrote to stderr during a sample.
 *
 * Split out from the spawn so the fiddly parts are testable: the stats line is
 * rewritten repeatedly with \r so only the *last* bitrate is the total for the
 * whole sample, and blackdetect emits one line per black run which must be
 * summed rather than taken singly.
 */
export function parseSampleStderr(stderr: string, blackLines: string): SampleResult {
  const flat = stderr.replace(/\r/g, '\n');
  const rates = [...flat.matchAll(/bitrate=\s*([\d.]+)\s*kbits\/s/g)];
  const bitrateKbps = rates.length > 0 ? Number(rates[rates.length - 1]?.[1] ?? 0) : 0;

  let blackSeconds = 0;
  for (const m of blackLines.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)/g)) {
    blackSeconds += Number(m[2]) - Number(m[1]);
  }
  return { bitrateKbps, blackSeconds: Math.round(blackSeconds * 1000) / 1000 };
}

/**
 * Read a bounded slice of the stream once and derive both bitrate and
 * blackness from it.
 *
 * Two outputs off one input: a stream copy whose muxed size gives the bitrate,
 * and a decoded branch running `blackdetect`. Doing this as two ffmpeg calls
 * would open two connections to the provider and so cost two slots against its
 * concurrency limit -- the reason to fold them together is capacity, not the
 * 0.2s of wall time.
 *
 * A sample that runs out of time still returns what it read. `-stats` rewrites
 * the total continuously, so the last line printed before the kill is an honest
 * average over the portion that was muxed -- and throwing that away is why 4K
 * streams came back with an unknown bitrate. The decode branch feeding
 * `blackdetect` is single-threaded and roughly realtime at 2160p, so a
 * five-second sample of 4K regularly outlasts the budget left over from
 * ffprobe, where the same sample at 1080p finishes in a fraction of a second.
 *
 * Returns zeroes rather than throwing: missing detail degrades ranking, it does
 * not invalidate the probe.
 */
export async function sampleStream(
  url: string,
  options: {
    seconds?: number;
    timeoutMs?: number;
    userAgent?: string;
    ffmpegPath?: string;
    blackMinSeconds?: number;
    blackPixelThreshold?: number;
    hasVideo?: boolean;
  } = {},
): Promise<SampleResult> {
  const {
    seconds = 5,
    timeoutMs = 15_000,
    userAgent = 'VLC/3.0.14',
    ffmpegPath = 'ffmpeg',
    blackMinSeconds = 0.5,
    blackPixelThreshold = 0.1,
    hasVideo = true,
  } = options;

  const nul = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const args = [
    '-y',
    '-hide_banner',
    '-v',
    'info',
    '-stats',
    // One decode thread.
    //
    // Frame-level threading holds a queue of decoded frames per thread, and on
    // a 1080p source that is where nearly all of this process's memory goes.
    // Measured on a 1080p h264 sample: 177MiB default, 99MiB with one thread.
    // The lane limits allow as many concurrent samples as the providers have
    // slots between them, and nine of the former is what took the live pod past
    // its 2GiB limit and got it OOM-killed.
    //
    // Scaling the picture down before blackdetect was tried here too and made
    // no difference at all (179MiB) -- the frames are allocated by the decoder,
    // long before any filter sees them. It cost wall time for nothing, so it is
    // deliberately not here.
    //
    // These streams arrive far faster than realtime, so a single thread costs
    // about 0.2s on a five-second sample.
    '-threads',
    '1',
    ...userAgentArgs(url, userAgent),
    ...protocolArgs(url),
    '-t',
    String(seconds),
    '-i',
    url,
    // Branch 1: stream copy, for an honest byte count.
    '-map',
    '0',
    '-c',
    'copy',
    '-f',
    'mpegts',
    nul,
    // Branch 2: decode video only, for blackdetect (only if video is present).
    ...(hasVideo
      ? [
          '-map',
          '0:v:0',
          '-vf',
          `blackdetect=d=${blackMinSeconds}:pix_th=${blackPixelThreshold}`,
          '-an',
          '-f',
          'null',
          '-',
        ]
      : []),
  ];

  if (rejectUrl(url)) return { bitrateKbps: 0, blackSeconds: 0 };

  return new Promise<SampleResult>((resolve) => {
    // ffmpegPath defaults to a bare `ffmpeg` resolved from PATH, never a file in
    // this project. Without the opt-out Turbopack cannot prove that and traces
    // the whole source tree into the standalone output.
    const child = spawn(/*turbopackIgnore: true*/ ffmpegPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    runningChildren.add(child);

    let stderr = '';
    let blackLines = '';
    let lineBuffer = '';
    let settled = false;

    /**
     * What the child has said so far. `stderr` already holds every chunk;
     * `lineBuffer` is only the tail that has not been split into lines yet, so
     * it is consulted for a blackdetect line the splitter has not seen.
     */
    const parseCollected = (): SampleResult => {
      const trailing = lineBuffer.includes('black_start') ? `${lineBuffer}\n` : '';
      return parseSampleStderr(stderr, blackLines + trailing);
    };

    const finish = (value: SampleResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      runningChildren.delete(child);
      resolve(value);
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ...parseCollected(), truncated: true });
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      stderr = clipTail(stderr, text, 16_384);

      lineBuffer += text;
      const lines = lineBuffer.split(/[\r\n]+/);
      lineBuffer = lines.pop() ?? '';

      for (const line of lines) {
        if (line.includes('black_start')) blackLines += `${line}\n`;
      }
    });

    child.on('error', () => finish({ bitrateKbps: 0, blackSeconds: 0 }));
    child.on('close', () => finish(parseCollected()));
  });
}

export async function probe(url: string, options: ProbeOptions = {}): Promise<ProbeResult> {
  const {
    timeoutMs = 12_000,
    analyzeSeconds = 6,
    userAgent = 'VLC/3.0.14',
    ffprobePath = 'ffprobe',
    measureBitrate: shouldMeasure = true,
    measureSeconds = 5,
    ffmpegPath = 'ffmpeg',
    detectBlack = true,
    blackRatio = 0.8,
    audioOnly = false,
    onStderrTail,
  } = options;

  const refusal = rejectUrl(url);
  if (refusal) return { ...DEAD, elapsedMs: 0, error: refusal };

  const args = [
    // `error`, never `quiet`: a failed probe says why only on stderr, and the
    // last line of it is what `deadReason` classifies. Silence the channel and
    // every dead stream reports `exit 1` -- one `other` bucket where the
    // auth/not-found/server/unreachable split used to be.
    '-v',
    'error',
    ...userAgentArgs(url, userAgent),
    ...protocolArgs(url),
    '-analyzeduration',
    `${Math.round(analyzeSeconds * 1_000_000)}`,
    '-probesize',
    `${Math.round(analyzeSeconds * 1_000_000)}`,
    '-print_format',
    'json',
    '-show_streams',
    '-show_format',
    url,
  ];

  const started = Date.now();
  return new Promise<ProbeResult>((resolve) => {
    // Resolved from PATH, not the project tree -- see the note on the ffmpeg spawn.
    const child = spawn(/*turbopackIgnore: true*/ ffprobePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    runningChildren.add(child);

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result: Omit<ProbeResult, 'elapsedMs'>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      runningChildren.delete(child);
      resolve({ ...result, elapsedMs: Date.now() - started });
    };

    // The child is still live and holding a provider slot after a timeout, so
    // it must be killed explicitly or the lane leaks.
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ...DEAD, error: 'timeout' });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout = clipTail(stdout, String(chunk), 65_536);
    });
    child.stderr.on('data', (chunk) => {
      stderr = clipTail(stderr, String(chunk), 16_384);
    });

    child.on('error', (error) => {
      finish({ ...DEAD, error: `spawn failed: ${error.message}`.slice(0, 200) });
    });

    child.on('close', (code) => {
      if (code !== 0) {
        const lines = stderr.trim().split('\n').filter(Boolean);
        const detail = lines.length > 0 ? lines[lines.length - 1]! : `exit ${code}`;
        if (onStderrTail && lines.length > 1) {
          // Debug context for the line above: what came before it on stderr.
          // Through `deadDetail`, like every other log path -- ffprobe echoes
          // the input URL, and probe URLs carry credentials.
          onStderrTail(deadDetail(lines.slice(-3).join('; ')));
        }
        finish({ ...DEAD, error: detail.slice(0, 200) });
        return;
      }
      try {
        const parsed = parsePayload(JSON.parse(stdout) as FfprobePayload, audioOnly);
        // Clear ffprobe timer once process exits cleanly
        clearTimeout(timer);

        const hasVideo = Boolean(parsed.width || parsed.height || parsed.videoCodec);
        const canDetectBlack = detectBlack && hasVideo;

        // A dead stream has nothing worth sampling; a healthy one still does,
        // because live TS rarely declares a bitrate and never reveals a slate.
        if (!parsed.alive || (!shouldMeasure && !canDetectBlack)) {
          finish({ ...parsed, error: '' });
          return;
        }

        const remainingMs = timeoutMs - (Date.now() - started);
        if (remainingMs <= 0) {
          // Keep ffprobe parsed result with unknown bitrate rather than marking dead
          finish({ ...parsed, bitrateMeasured: false, error: '' });
          return;
        }

        sampleStream(url, {
          seconds: measureSeconds,
          timeoutMs: remainingMs,
          userAgent,
          ffmpegPath,
          hasVideo,
        })
          .then((sample) => {
            // A cut-short sample still measured a real bitrate over the bytes it
            // read, but its black total is only a floor: the run it was in the
            // middle of never ended. Judging that floor against the full window
            // would report a definite "not black" on evidence we do not have, so
            // an unfinished sample that has not already cleared the bar leaves
            // the verdict open instead.
            const blackEnough =
              canDetectBlack && sample.blackSeconds >= measureSeconds * blackRatio;
            finish({
              ...parsed,
              bitrateKbps:
                shouldMeasure && sample.bitrateKbps > 0 ? sample.bitrateKbps : parsed.bitrateKbps,
              bitrateMeasured: shouldMeasure && sample.bitrateKbps > 0,
              black: canDetectBlack && (blackEnough || !sample.truncated) ? blackEnough : undefined,
              blackSeconds: canDetectBlack
                ? Math.round(sample.blackSeconds * 100) / 100
                : undefined,
              error: '',
            });
          })
          .catch(() => {
            // Keep parsed ffprobe result on sample timeout
            finish({ ...parsed, bitrateMeasured: false, error: '' });
          });
      } catch (error) {
        clearTimeout(timer);
        finish({ ...DEAD, error: `unparseable: ${String(error)}`.slice(0, 200) });
      }
    });
  });
}

/** The bounded set `deadReason` maps ffmpeg's stderr onto. */
export const DEAD_REASONS = [
  'auth',
  'not_found',
  'client_error',
  'server_error',
  'timeout',
  'unreachable',
  'unsupported',
  'rejected',
  'probe_error',
  'other',
] as const;
export type DeadReason = (typeof DEAD_REASONS)[number];

/**
 * Why a dead verdict is dead, in a handful of buckets.
 *
 * `result.error` is the last line of ffmpeg's stderr, which is unbounded text
 * and useless as a Prometheus label -- every URL produces its own. The point of
 * folding it is that "this provider's streams do not exist" (`not_found`) and
 * "this provider's servers are falling over" (`server_error`) and "our
 * credentials are wrong" (`auth`) are three completely different answers to
 * "how good is this provider", and a single `dead` count cannot tell them apart.
 *
 * `client_error` is the provider refusing the request for a reason that is
 * neither a login nor a missing stream. ffmpeg names 400, 401, 403 and 404 and
 * folds every other 4xx into "4XX Client Error, but not one of 40{0,1,3,4}".
 * Since 7.1 -- the version this image ships -- a rate limit is named like the
 * other codes and no longer rides that fold. Before the naming existed, the
 * fold was 129 of one live provider's 130 dead streams, all filed under
 * `other`.
 *
 * `probe_error` is deliberately separate: a missing ffprobe or an unparseable
 * payload is our failure, not the provider's, and smearing it across providers
 * would make whichever one happened to be probed look broken.
 */
export function deadReason(error: string): DeadReason {
  const text = error.toLowerCase();
  if (text === '') return 'other';
  // Ours before theirs: these strings are written by this file, not by ffmpeg.
  if (text.startsWith('spawn failed') || text.startsWith('unparseable')) return 'probe_error';
  if (text === 'empty url' || text.startsWith('refusing a url')) return 'rejected';
  // Ahead of the status codes because "Protocol not found" is ffmpeg failing to
  // handle the URL scheme, not a 404, and the substring would say otherwise.
  if (/protocol not found|could not find codec/.test(text)) return 'unsupported';
  // Status codes first -- a 403 body can mention any word below.
  if (/\b(401|403)\b|unauthorized|forbidden/.test(text)) return 'auth';
  if (/\b(404|410)\b|not found/.test(text)) return 'not_found';
  // On ffmpeg's own wording rather than a bare 4\d\d: the stored error carries
  // the stream URL, and a stream id like 429 in its path is not a status code.
  if (/server returned 4(\d\d|xx)\b|bad request/.test(text)) return 'client_error';
  if (/\b5\d\d\b|bad gateway|service unavailable|server error/.test(text)) return 'server_error';
  if (/timed? ?out|etimedout/.test(text)) return 'timeout';
  if (
    /connection refused|econnrefused|connection reset|network is unreachable|no route to host|name or service not known|failed to resolve|temporary failure in name resolution/.test(
      text,
    )
  )
    return 'unreachable';
  if (
    /invalid data found|protocol not found|unknown format|could not find codec|does not contain any stream|end of file|immediate exit/.test(
      text,
    )
  )
    return 'unsupported';
  return 'other';
}

/**
 * The failure text a downstream reader gets, without the stream it came from.
 *
 * ffmpeg's last stderr line is conventionally `<input URL>: <message>`, and the
 * message is the only part that says why the probe failed. The URL is worse
 * than noise in a published stat: the reader is looking at the row for that
 * stream already, it is what makes every dead stream carry its own unique
 * string -- 393 distinct `quality_reason` values across 725 streams on the
 * live instance, collapsing to 10 once the prefix goes -- and provider URLs
 * routinely carry the account credential in their path or query, which this
 * would publish into Dispatcharr's `stream_stats` for every user to read. So
 * the address goes: a leading `<URL>: ` is dropped outright, a URL named in
 * passing loses the address but keeps the words around it, and a
 * credential-shaped query parameter on whatever survives is folded to `...`.
 *
 * The raw text still exists -- the probe ledger keeps it, and `deadReason`
 * reads it -- so nothing diagnostic is lost. This is the publishing shape.
 */
export function deadDetail(error: string): string {
  return error
    .replace(/^[a-z][a-z0-9+.-]*:\/\/\S+?:(?:\s+|$)/i, '')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '')
    .replace(/((?:username|password|token|auth|key|session)=)[^&\s:]+/gi, '$1...')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * The shortest budget worth opening a connection for, and the minimum
 * duration for an early exit to count as a drop.
 *
 * Two seconds rather than one because refusals are not instant. An early exit
 * above this floor still needs evidence of media progress to count as a drop.
 */
const SOAK_DIAL_FLOOR_MS = 2_000;

/**
 * How long to wait before each reconnect after a connection ends, in turn.
 *
 * The first real soak of a one-connection account played for 100 seconds,
 * was closed, and then had three immediate reconnects refused inside two
 * seconds -- a provider cooldown, most likely. Redialling at once turned one
 * failure into four. Waiting lets a cooldown pass, and the last entry repeats
 * for any further retries. The wait comes out of the soak's own budget.
 */
const SOAK_BACKOFF_MS = [2_000, 5_000, 15_000];

interface SoakLeg {
  /** When the connection was opened, on the soak's clock. */
  startedAt: number;
  /** Held time of the attempt, in milliseconds, on the monotonic clock. */
  heldMs: number;
  /**
   * True when a connection that had been serving was ended by the far end
   * before the soak's budget ran out.
   *
   * The whole output of the soak, really: the event a five-second probe can
   * never see. False for a connection the soak itself ended at its deadline,
   * and false for a failed dial -- see `failedDial`.
   */
  dropped: boolean;
  /**
   * True when the leg ended without usable media or exited before the dial floor.
   *
   * The stability ledger skips failed dials. A failed dial at the deadline
   * does not count towards `unreachable`.
   */
  failedDial: boolean;
  /** ffmpeg's last words, when the far end ended it. Empty otherwise. */
  error: string;
}

export type SoakRetryCause = 'drop' | 'failed_dial' | 'sampler_fallback';

export interface SoakDiagnostics {
  selection?: { reason: string; scheduledSeconds: number };
  /** Programme identity, or null for a check of a linear feed. */
  contentContext?: string | null;
  audio?: SoakAudio;
  blackout?: SoakBlackout;
  progress?: SoakProgress;
  visual?: SoakVisual;
  videoCoverage?: SoakVideoCoverage;
  samplerFailed?: SoakSamplerFailure;
  /** Explicit HTTP status from a connection that ended without media. */
  accessDeniedStatus?: SoakAccessDeniedStatus;
}

export interface SoakResult {
  /** Advisory evidence. Missing fields mean that no usable telemetry arrived. */
  diagnostics?: SoakDiagnostics;
  /** Internal visual evidence from one completed connection; never sent to the UI. */
  contentObservation?: SoakContentObservation;
  /** Each connection the soak made, in order. */
  legs: SoakLeg[];
  /** Total time connections were serving. */
  heldMs: number;
  /** Connections that served and were then ended by the far end. */
  drops: number;
  /** Attempts that ended too quickly or without evidence of usable media. */
  failedDials: number;
  /**
   * True when explicit access denial or consecutive failed dials ended the
   * soak before its deadline.
   */
  unreachable: boolean;
  /**
   * True when the `stop` hook cut the soak short.
   *
   * What a caller needs to tell "measured and found nothing" from "never got
   * to measure". Both come back with no legs and no drops, and treating the
   * second as the first is how a queued soak was marked done -- and dropped
   * from the queue -- when a viewer arriving had killed it seconds in.
   */
  stopped: boolean;
}

/**
 * How long a stream actually holds, by holding it.
 *
 * The active counterpart to the passive ledger in `stability.ts`, and the
 * answer to that module's one blind spot: it can only measure streams somebody
 * has watched, which on a channel with six sources is usually one of them. This
 * measures any stream on request.
 *
 * Deliberately *not* on a schedule. It costs a provider connection for its
 * whole window -- minutes, because the failure it is looking for takes tens of
 * seconds to appear -- so running it across a catalogue would cost more slots
 * than probing the catalogue does, and would contend with the viewers the whole
 * pacer exists to stay out of the way of. It is a button, and the operator
 * pressing it is the authorisation.
 *
 * ## Why a loop of short reads rather than one long one with reconnect
 *
 * ffmpeg can be told to reconnect (`-reconnect 1`), and then one invocation
 * covers the whole window -- but what it reports about those reconnections is a
 * log line at a verbosity that changes between builds, and counting drops by
 * parsing it would be guessing. Running one connection at a time and letting it
 * end is the measurement. An early end with media progress is a drop, and the
 * wall time it lasted is the leg. The passive ledger records the same events
 * from the playback side, so both feed the same score.
 *
 * ## Why the deadline is a kill on this process's own clock and not `-t`
 *
 * This used to hand ffmpeg `-t <seconds>` and call any leg that came back early
 * a drop. `-t` is *media* time. A live provider sends a burst of buffered
 * stream the moment a connection opens, so a perfectly healthy feed reaches
 * 180 seconds of media after about 164 of wall clock and exits -- which read
 * as a drop sixteen seconds before the end. Each retry then asked for the
 * remainder, where the same burst is a larger share: sixteen seconds of media
 * arrived in six, nine in under half a second, and two of those sub-second
 * legs in a row were then called unreachable. The first real soak of a feed
 * already watched playing clean for five minutes came back with four drops and
 * no connection, every one of them manufactured.
 *
 * So ffmpeg is given no length at all, and this process kills it on its own
 * clock. The question being asked is "did the connection end before we ended
 * it", and only this process's own deadline can answer that; no media
 * timestamp can. That deadline, and every duration the soak reports, run on
 * the monotonic clock rather than the wall clock: NTP steps both of them, and
 * a step backwards mid-soak would otherwise grant the window extra time and
 * shrink a leg's held time until a real drop read as a failed dial.
 */
export async function soakStream(
  url: string,
  options: {
    /** Total time to spend, across every connection, on the monotonic clock. */
    seconds?: number;
    userAgent?: string;
    ffmpegPath?: string;
    /**
     * Give up after this many consecutive connections that never served.
     *
     * Three, with the backoff between them, gives a provider's reconnect
     * cooldown twenty-odd seconds to pass before the stream is called
     * unreachable. Beyond that the stream is gone for now, and spending the
     * rest of the budget rediscovering it helps nobody.
     */
    maxDeadConnections?: number;
    /** Request visual sampling, with the last probed dimensions when available. */
    sampleVideo?: SoakVideoRequest;
    captureHoldingSample?: boolean;
    captureScreen?: boolean;
    /** Benchmark only: finish a visual-only first leg on fresh agreement with this loop. */
    experimentalKnownLoop?: SoakLoopCandidate;
    /** Zero-based audio track to sample; omitted when analysis is disabled. */
    audioTrack?: number;
    /** Report a sanitized error when a sampler must be disabled. */
    onSamplerFailure?: (detail: string) => void;
    /** Waits before each reconnect. Injected by the tests to keep them quick. */
    backoffMs?: number[];
    /**
     * The least any reconnect waits, whatever the backoff says.
     *
     * A provider that keeps a closed connection counted for a few seconds
     * sees an early reconnect as one connection too many, and closes another.
     * The caller sets this to the account-wide cooldown.
     */
    minGapMs?: number;
    /** Called at each open, with the reason for a retry if this is a reopen. */
    onConnect?: (at: number, retryAfter?: SoakRetryCause) => void;
    /** Held time of every open attempt, including aborted or sampler-failed legs, on the monotonic clock. */
    onDisconnect?: (heldMs: number) => void;
    /**
     * Polled to decide whether to stop early -- a viewer arriving, or the
     * worker shutting down.
     *
     * Checked between connections *and* while one is running, and the running
     * one is killed rather than left to finish. That distinction is the whole
     * point of having this at all: a probe cut short costs the ten seconds it
     * had left, where a soak left to finish holds a provider connection for up
     * to three more minutes after somebody has started watching -- which is
     * precisely the capacity the abort exists to hand back.
     */
    stop?: () => boolean;
    /**
     * Stamps the wall-clock timestamps a soak reports -- each leg's
     * `startedAt`, the `onConnect` calls -- so they line up with the rest of
     * the store. The window itself and every duration are measured on the
     * monotonic clock whatever this returns, so a test cannot drive the
     * budget through it. Injected by the tests; defaults to the real clock.
     */
    now?: () => number;
    /**
     * The clock durations are measured on -- the window, the backoff waits,
     * each leg's held time. The wall clock that `now` reads is stepped by
     * NTP while this process keeps running, so durations may not follow it.
     * Injected by the tests to fake long legs instantly; defaults to the
     * process's monotonic clock.
     */
    monotonic?: () => number;
  } = {},
): Promise<SoakResult> {
  const {
    seconds = 180,
    userAgent = 'VLC/3.0.14',
    ffmpegPath = 'ffmpeg',
    maxDeadConnections = 3,
    onSamplerFailure,
    backoffMs = SOAK_BACKOFF_MS,
    minGapMs = 0,
    onConnect,
    onDisconnect,
    stop,
    now = Date.now,
  } = options;

  const empty: SoakResult = {
    legs: [],
    heldMs: 0,
    drops: 0,
    failedDials: 0,
    unreachable: false,
    stopped: false,
  };
  if (rejectUrl(url)) return empty;

  // The window and every duration below are measured on this process's
  // monotonic clock, not the wall clock the worker loop treats as steppable
  // (loop.ts cites NTP among the steps it must survive). A correction stepped
  // backwards must not let a soak overrun its budget or shrink a leg's held
  // time until the far end's drop reads as a failed dial; one stepped forward
  // must not cut the window short. Only the stamps (`startedAt`, onConnect)
  // stay on the caller's clock, so they keep lining up with the rest of the
  // store. The leg's own kill is already a timer, which no wall-clock step
  // moves.
  const monotonic = options.monotonic ?? (() => performance.now());
  const deadline = monotonic() + seconds * 1000;
  const legs: SoakLeg[] = [];
  let deadInARow = 0;
  let retries = 0;
  let retryAfter: SoakRetryCause | undefined;
  let accessDeniedStatus: SoakAccessDeniedStatus | undefined;
  let wasStopped = false;
  let unreachable = false;
  let progress: SoakProgress | undefined;
  let visual: SoakVisual | undefined;
  let contentObservation: SoakContentObservation | undefined;
  let videoCoverage: SoakVideoCoverage | undefined;
  let audio: SoakAudio | undefined;
  let blackout: SoakBlackout | undefined;
  let sampleVideo = options.sampleVideo ?? false;
  let audioTrack = options.audioTrack;
  let samplerFailed: Exclude<SoakSamplerFailure, true> | undefined;

  const summarise = (): SoakResult => ({
    diagnostics: {
      progress,
      visual,
      videoCoverage:
        videoCoverage ??
        emptySoakVideoCoverage(options.sampleVideo ? 'insufficient_coverage' : 'no_known_video'),
      audio,
      blackout,
      ...(samplerFailed && { samplerFailed }),
      ...(accessDeniedStatus && { accessDeniedStatus }),
    },
    legs,
    contentObservation,
    heldMs: legs.reduce((sum, leg) => sum + (leg.failedDial ? 0 : leg.heldMs), 0),
    drops: legs.filter((leg) => leg.dropped).length,
    failedDials: legs.filter((leg) => leg.failedDial).length,
    unreachable,
    stopped: wasStopped,
  });

  while (monotonic() < deadline) {
    if (stop?.()) {
      wasStopped = true;
      break;
    }

    if (retryAfter) {
      // Every reconnect waits first, so a provider that refuses a quick redial
      // is not charged a failure per attempt. The wait is spent against the
      // budget and still honours `stop`.
      const stepped = backoffMs.length > 0 ? backoffMs[Math.min(retries, backoffMs.length - 1)] : 0;
      const wait = Math.max(stepped ?? 0, minGapMs);
      retries += 1;
      if ((wait ?? 0) > 0) {
        const waitUntil = Math.min(monotonic() + (wait ?? 0), deadline);
        while (monotonic() < waitUntil) {
          if (stop?.()) {
            wasStopped = true;
            break;
          }
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(250, waitUntil - monotonic())),
          );
        }
        if (wasStopped) break;
      }
    }

    const remainingMs = deadline - monotonic();
    // Too little left for a connection to establish and show anything; it
    // would only be recorded as a failed dial it did not earn.
    if (remainingMs < SOAK_DIAL_FLOOR_MS) break;

    const startedAt = now();
    const legStarted = monotonic();
    onConnect?.(startedAt, retryAfter);
    const leg = await runSoakLeg(url, {
      ms: remainingMs,
      userAgent,
      ffmpegPath,
      sampleVideo,
      captureHoldingSample: options.captureHoldingSample,
      captureScreen: options.captureScreen,
      now,
      experimentalKnownLoop:
        legs.length === 0 && !samplerFailed ? options.experimentalKnownLoop : undefined,
      audioTrack,
      stop,
    });
    const { error, stopped, ranOut, matchedLoop } = leg;
    const completed = ranOut || Boolean(matchedLoop);
    const heldMs = Math.round(monotonic() - legStarted);
    onDisconnect?.(heldMs);
    if (stopped) {
      // Killed on the way out, not dropped by the far end. Recording it as a
      // leg at all would charge the stream for a connection this process cut,
      // so the time is discarded rather than counted as clean or as a break --
      // the same refusal to invent evidence the passive ledger makes about a
      // session that merely ended.
      wasStopped = true;
      break;
    }

    if (leg.videoCoverage) {
      videoCoverage = mergeSoakVideoCoverage(videoCoverage, leg.videoCoverage);
      if (leg.visual && visual?.kind !== 'freeze') visual = leg.visual;
      if (completed && !leg.videoCoverage.reason && leg.candidates) {
        contentObservation = {
          id: randomUUID(),
          startedAt,
          endedAt: startedAt + heldMs,
          coverage: leg.videoCoverage,
          candidates: leg.candidates,
          holdingSample: leg.holdingSample,
          screenCapture: leg.screenCapture,
          reconnected: legs.length > 0 || Boolean(samplerFailed),
          ...(matchedLoop && { loopOnly: true }),
        };
      }
    }

    if (leg.retryWithout) {
      // A sampler can fail even if the input works. Keep the other sampler
      // on the next leg and wait the normal gap before recording a verdict.
      samplerFailed = samplerFailed ? 'both' : leg.retryWithout;
      if (leg.retryWithout === 'audio') audioTrack = undefined;
      else sampleVideo = false;
      if (leg.audio) audio = mergeSoakAudio(audio, leg.audio);
      if (leg.blackout) blackout = mergeSoakBlackout(blackout, leg.blackout);
      onSamplerFailure?.(deadDetail(error));
      retryAfter = 'sampler_fallback';
      continue;
    }

    // Waiting until the deadline says nothing about whether media arrived.
    const failedDial = !leg.mediaObserved || (!completed && heldMs < SOAK_DIAL_FLOOR_MS);
    const dropped = !completed && !failedDial;
    legs.push({ startedAt, heldMs, dropped, failedDial, error: completed ? '' : error });
    if (!failedDial) {
      progress = mergeSoakProgress(progress, leg.progress);
      if (leg.audio) audio = mergeSoakAudio(audio, leg.audio);
      if (leg.blackout) blackout = mergeSoakBlackout(blackout, leg.blackout);
    }

    if (completed) break;

    if (failedDial) {
      retryAfter = 'failed_dial';
      deadInARow += 1;
      if (leg.accessDeniedStatus || deadInARow >= maxDeadConnections) {
        accessDeniedStatus = leg.accessDeniedStatus;
        unreachable = true;
        break;
      }
    } else {
      retryAfter = 'drop';
      deadInARow = 0;
      // A connection that served earns a fresh run of patience: the backoff
      // restarts, so a stream that drops every few minutes is not redialled
      // ever more slowly across a long soak.
      retries = 0;
    }
  }

  return summarise();
}

let samplingSoakMedia = false;
type SoakVideoRequest = boolean | Pick<ProbeResult, 'width' | 'height'>;
export const SOAK_VIDEO_MEMORY_RESERVE = 512 * 1024 * 1024;
const SOAK_VIDEO_DECODE_ERROR =
  /error (?:while |during )?decoding|error submitting (?:a )?packet to decoder|(?:error|failed|could not) (?:while )?(?:opening|open|initialize)(?: video)? decoder/i;
const SOAK_AUDIO_LOG_PREFIX = /^\[(?:aist|aost|af)#/;

function mergeSoakVideoCoverage(
  previous: SoakVideoCoverage | undefined,
  leg: SoakVideoCoverage,
): SoakVideoCoverage {
  if (!previous) return leg;
  if (leg.reason === 'sampler_busy') return previous;
  if (previous.reason === 'sampler_busy') return leg;
  return {
    sampledSeconds: previous.sampledSeconds + leg.sampledSeconds,
    usableFrames: previous.usableFrames + leg.usableFrames,
    longestWindowSeconds: Math.max(previous.longestWindowSeconds, leg.longestWindowSeconds),
    maxTestedPeriodSeconds: Math.max(previous.maxTestedPeriodSeconds, leg.maxTestedPeriodSeconds),
    // A failed connection does not invalidate the range another leg tested.
    reason:
      previous.reason &&
      leg.reason &&
      ([previous.reason, leg.reason].find(
        (reason) => reason === 'decode_budget' || reason === 'decoder_error',
      ) ??
        (leg.reason === 'insufficient_coverage' ? previous.reason : leg.reason)),
  };
}

/** Copy the transport and optionally branch one video track to the sampler. */
function runSoakLeg(
  url: string,
  options: {
    /** How long to hold the connection for, after which this process ends it. */
    ms: number;
    userAgent: string;
    ffmpegPath: string;
    sampleVideo: SoakVideoRequest;
    captureHoldingSample?: boolean;
    captureScreen?: boolean;
    now: () => number;
    experimentalKnownLoop?: SoakLoopCandidate;
    audioTrack?: number;
    stop?: (() => boolean) | undefined;
  },
): Promise<{
  error: string;
  stopped: boolean;
  ranOut: boolean;
  mediaObserved: boolean;
  accessDeniedStatus?: SoakAccessDeniedStatus;
  matchedLoop?: SoakLoopCandidate;
  progress?: SoakProgress;
  visual?: SoakVisual;
  candidates?: SoakVisualCandidates;
  holdingSample?: SoakContentObservation['holdingSample'];
  screenCapture?: SoakContentObservation['screenCapture'];
  videoCoverage?: SoakVideoCoverage;
  audio?: SoakAudio;
  blackout?: SoakBlackout;
  retryWithout?: 'audio' | 'video';
}> {
  const video = options.sampleVideo;
  let deferredVideo: SoakVideoReason | undefined;
  if (video) {
    if (typeof video === 'object' && video.width * video.height > SOAK_VIDEO_MAX_PIXELS) {
      deferredVideo = 'decode_budget';
    } else if (samplingSoakMedia) {
      deferredVideo = 'sampler_busy';
    } else if (process.availableMemory() < SOAK_VIDEO_MEMORY_RESERVE) {
      deferredVideo = 'memory_pressure';
    }
  }
  const visual =
    video && !deferredVideo
      ? new SoakVisualMonitor(options.captureHoldingSample, options.captureScreen, options.now)
      : undefined;
  const blackout = visual ? new SoakBlackoutMonitor((time) => visual.timestamp(time)) : undefined;
  const audioTrack = options.audioTrack;
  const audio = audioTrack !== undefined && !samplingSoakMedia ? new SoakAudioMonitor() : undefined;
  const knownLoop =
    !options.captureHoldingSample && !options.captureScreen && audioTrack === undefined
      ? options.experimentalKnownLoop
      : undefined;
  const audioMap = `0:a:${audioTrack}`;
  const args = [
    '-y',
    '-hide_banner',
    '-v',
    'error',
    '-progress',
    'pipe:1',
    '-nostats',
    '-threads',
    '1',
    ...(visual ? ['-max_pixels:v', String(SOAK_VIDEO_MAX_PIXELS)] : []),
    ...userAgentArgs(url, options.userAgent),
    ...protocolArgs(url),
    // Deliberately no `-t`. See "Why the deadline is a kill on this process's
    // own clock" on
    // `soakStream`: a media-time limit is reached early by any feed that
    // bursts on connect, which every live provider does.
    '-i',
    url,
    '-map',
    '0',
    '-c',
    'copy',
    // The null muxer, not MPEG-TS. Nothing reads what a soak writes, and a real
    // container has opinions about what it will carry -- a codec or data track
    // it refuses makes ffmpeg exit on the spot, which this would record as the
    // stream dropping. `null` accepts anything, so the only way a leg ends
    // early is the far end closing it.
    '-f',
    'null',
    '-',
    ...(visual
      ? [
          '-map',
          '0:V:0',
          '-vf',
          `${soakVisualFilter(Boolean(options.captureScreen))},${SOAK_BLACKOUT_FILTER}`,
          '-filter_threads',
          '1',
          '-fps_mode',
          'passthrough',
          '-threads',
          '1',
          '-c:v',
          'rawvideo',
          '-f',
          'rawvideo',
          'pipe:3',
        ]
      : []),
    ...(audio
      ? ['-map', audioMap, '-af', SOAK_AUDIO_FILTER, '-filter_threads', '1', '-f', 'null', '-']
      : []),
  ];

  return new Promise((resolve) => {
    // See `sampleStream` for why the path is opted out of Turbopack's tracing.
    const child = spawn(/*turbopackIgnore: true*/ options.ffmpegPath, args, {
      stdio: [
        'ignore',
        'pipe',
        'pipe',
        visual ? 'pipe' : 'ignore',
        audio ? 'pipe' : 'ignore',
        blackout ? 'pipe' : 'ignore',
      ],
    });
    runningChildren.add(child);
    if (visual || audio) samplingSoakMedia = true;

    let servedMedia = false;
    let stderr = '';
    let decoderError = false;
    let pixelLimit = false;
    let settled = false;
    let stopped = false;
    let ranOut = false;
    let matchedLoop: SoakLoopCandidate | undefined;
    const checkKnownLoop = () => {
      if (
        !knownLoop ||
        !servedMedia ||
        settled ||
        stopped ||
        ranOut ||
        matchedLoop ||
        decoderError ||
        pixelLimit ||
        child.exitCode !== null ||
        child.signalCode !== null ||
        options.stop?.()
      )
        return;
      const fresh = visual?.matchKnownLoop(knownLoop);
      if (fresh && child.kill('SIGKILL')) matchedLoop = fresh;
    };

    if (visual)
      child.stdio[3]?.on('data', (chunk: Buffer) => {
        visual.write(chunk);
        checkKnownLoop();
      });
    const audioPipe = child.stdio[4];
    const audioLines =
      audio && audioPipe instanceof Readable ? createInterface({ input: audioPipe }) : null;
    audioLines?.on('line', (line) => audio?.line(line));
    // The Node types model up to five descriptors, but spawn accepts more.
    const pipes: ReadonlyArray<unknown> = child.stdio;
    const blackoutPipe = pipes[5];
    const blackoutLines =
      blackout && blackoutPipe instanceof Readable
        ? createInterface({ input: blackoutPipe })
        : null;
    blackoutLines?.on('line', (line) => {
      blackout?.line(line);
      checkKnownLoop();
    });

    const monitor = new SoakProgressMonitor();
    const lines = createInterface({ input: child.stdout! });
    lines.on('line', (line) => {
      const match = /^out_time_us=(-?\d+)$/.exec(line);
      if (!match) return;
      const mediaMs = Number(match[1]) / 1_000;
      if (mediaMs > 0) servedMedia = true;
      monitor.sample(mediaMs, performance.now());
      checkKnownLoop();
    });
    const finish = (error: string, failed = false) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(deadline);
      lines.close();
      audioLines?.close();
      blackoutLines?.close();
      runningChildren.delete(child);
      if (visual || audio) samplingSoakMedia = false;
      const progress = monitor.finish(performance.now());
      // The transport copy and sampler share an exit code. Only retry for an
      // error specific to sampler setup, before any media was served.
      const audioTrackMissing = stderr.includes(`Stream map '${audioMap}' matches no streams`);
      const videoTrackMissing = stderr.includes("Stream map '0:V:0' matches no streams");
      const videoSetupFailed =
        visual &&
        (videoTrackMissing ||
          /Error opening output file pipe:3\b|Unrecognized option 'fps_mode'|No such filter: '(?:blackframe|metadata)'|\[(?:Parsed_)?metadata[^\]\r\n]*\][^\r\n]*Could not open pipe:5\b/i.test(
            stderr,
          ));
      const videoDecodeFailed =
        visual && (videoSetupFailed || decoderError || /^spawn failed:/.test(error));
      const audioSetupFailed =
        audio &&
        (audioTrackMissing ||
          /No such filter: '(?:astats|aresample|asetnsamples|ametadata)'|Error initializing filters?\b/i.test(
            stderr,
          ) ||
          /\[(?:Parsed_)?ametadata(?:_\d+)? @ [^\]]+\][^\r\n]*(?:error|fail|not found|cannot|could not|invalid)/i.test(
            stderr,
          ));
      const videoCoverage = visual?.result();
      const audioResult = audio && audioTrack !== undefined ? audio.result(audioTrack) : undefined;
      const mediaObserved =
        servedMedia ||
        Boolean(progress || videoCoverage?.usableFrames || audioResult?.observedSeconds);
      let accessDeniedStatus: SoakAccessDeniedStatus | undefined;
      let retryWithout: 'video' | 'audio' | undefined;
      if (failed && !stopped && !ranOut && !matchedLoop) {
        const denial = !mediaObserved
          ? /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?: error)?|Server returned)\s+(401|403)\b/i.exec(stderr)
          : null;
        if (denial) {
          accessDeniedStatus = denial[1] === '401' ? 401 : 403;
        } else if (pixelLimit) {
          // A mid-stream size change can stop the sampler after media was served.
          retryWithout = 'video';
        } else if (!servedMedia && !progress) {
          if (videoSetupFailed || (decoderError && videoCoverage?.reason)) retryWithout = 'video';
          else if (audioSetupFailed) retryWithout = 'audio';
        }
      }
      // FFmpeg can log decode errors even when enough usable frames arrived.
      const videoReason: SoakVideoReason | undefined = videoTrackMissing
        ? 'no_known_video'
        : pixelLimit
          ? 'decode_budget'
          : videoDecodeFailed && videoCoverage?.reason
            ? 'decoder_error'
            : videoCoverage?.reason;
      resolve({
        error,
        stopped,
        ranOut,
        mediaObserved,
        accessDeniedStatus,
        matchedLoop,
        progress,
        visual: matchedLoop
          ? {
              kind: 'loop',
              periodSeconds: Math.round(matchedLoop.periodSeconds),
              confidence: matchedLoop.confidence,
            }
          : visual?.finding,
        candidates:
          !videoDecodeFailed && !pixelLimit
            ? matchedLoop
              ? { loop: matchedLoop }
              : visual?.candidates
            : undefined,
        holdingSample: !videoDecodeFailed && !pixelLimit ? visual?.holdingSample : undefined,
        screenCapture: !videoDecodeFailed && !pixelLimit ? visual?.screenCapture : undefined,
        videoCoverage: videoCoverage
          ? { ...videoCoverage, reason: videoReason }
          : deferredVideo
            ? emptySoakVideoCoverage(deferredVideo)
            : undefined,
        blackout: blackout?.finish(),
        audio:
          audioResult && audioTrackMissing && audioTrack === 0
            ? { ...audioResult, kind: 'missing' }
            : audioResult,
        retryWithout,
      });
    };

    // The deadline is our stop, so it cannot count as a drop.
    const deadline = setTimeout(
      () => {
        if (settled || matchedLoop) return;
        ranOut = true;
        child.kill('SIGKILL');
      },
      Math.max(0, options.ms),
    );

    // A second is fine: the thing being handed back is a provider connection,
    // and a second of one is not worth a tighter loop on every soak in flight.
    const poll = setInterval(() => {
      if (settled || !options.stop?.()) return;
      stopped = true;
      child.kill('SIGKILL');
    }, 1_000);
    poll.unref?.();

    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      if (visual && !pixelLimit) pixelLimit = stderr.includes('exceeds specified max pixel count');
      if (visual && !decoderError) {
        decoderError = stderr
          .split('\n')
          .some((line) => !SOAK_AUDIO_LOG_PREFIX.test(line) && SOAK_VIDEO_DECODE_ERROR.test(line));
      }
      // The tail is what matters: the last thing ffmpeg said before it gave up.
      if (stderr.length > 8192) stderr = stderr.slice(-4096);
    });
    child.on('error', (err) => finish(`spawn failed: ${String(err)}`));
    child.on('close', (code) => finish(stderr.trim().split('\n').at(-1)?.trim() ?? '', code !== 0));
  });
}
