import { createHash } from 'node:crypto';

const PLAYLIST_LIMIT = 256 * 1024;
const SEGMENT_LIMIT = 16 * 1024 * 1024;
const READ_TIMEOUT_MS = 3000;
const HEADER = Buffer.from('#EXTM3U');

export interface FeedPlaylist {
  liveEdgeSeconds?: number;
  segment?: URL;
}

function httpUrl(uri: string, base?: URL): URL | undefined {
  const url = URL.parse(uri, base);
  if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
    return url;
  }
}

async function read(
  url: URL,
  userAgent: string | undefined,
  signal: AbortSignal,
  limit: number,
  accept: (chunk: Buffer) => boolean,
) {
  const response = await fetch(url, {
    cache: 'no-store',
    headers: userAgent ? { 'User-Agent': userAgent } : undefined,
    signal,
  });
  const observedAt = Date.now();
  const reader = response.body?.getReader();
  if (!reader) return;

  try {
    if (response.status !== 200 || Number(response.headers.get('content-length')) > limit) return;
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit || !accept(Buffer.from(value))) return;
    }
    if (bytes > 0) return { url: httpUrl(response.url), observedAt };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function readPlaylist(url: URL, userAgent: string | undefined, signal: AbortSignal) {
  const chunks: Buffer[] = [];
  let prefix = Buffer.alloc(0);
  const result = await read(url, userAgent, signal, PLAYLIST_LIMIT, (chunk) => {
    chunks.push(chunk);
    // Direct MPEG-TS and other HTTP streams can run indefinitely.
    if (prefix.length < HEADER.length) {
      prefix = Buffer.concat([prefix, chunk.subarray(0, HEADER.length - prefix.length)]);
    }
    return prefix.equals(HEADER.subarray(0, prefix.length));
  });
  if (!result?.url) return;
  const [header, ...lines] = Buffer.concat(chunks)
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (header === '#EXTM3U') return { ...result, url: result.url, lines };
}

function mediaPlaylist(
  lines: string[],
  url: URL,
  observedAt: number,
  canHash: boolean,
): FeedPlaylist | undefined {
  if (!lines.some((line) => /^#EXT-X-TARGETDURATION:[1-9]\d*$/.test(line))) return;
  let duration = 0;
  let nextStart: number | undefined;
  let lastSegment: URL | undefined;
  let gap = false;
  let live = true;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const date = line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length);
      // Require an explicit clock offset. Local-time parsing would give the
      // same playlist different results on different Podium hosts.
      nextStart = /T.*(?:Z|[+-]\d\d:\d\d)$/.test(date) ? Date.parse(date) : undefined;
    } else if (line.startsWith('#EXTINF:')) {
      duration = Number(line.slice('#EXTINF:'.length).split(',', 1)[0]);
    } else if (line === '#EXT-X-DISCONTINUITY') {
      nextStart = undefined;
    } else if (line === '#EXT-X-GAP') {
      gap = true;
    } else if (line === '#EXT-X-ENDLIST') {
      live = false;
    } else if (/^#EXT-X-(?:KEY|MAP|BYTERANGE):/.test(line)) {
      // Bytes alone cannot compare encrypted, init-dependent or range segments.
      canHash = false;
    } else if (!line.startsWith('#')) {
      const segment = httpUrl(line, url);
      if (!segment || !Number.isFinite(duration) || duration <= 0) return;
      lastSegment = gap ? undefined : segment;
      if (nextStart !== undefined) nextStart += duration * 1000;
      duration = 0;
      gap = false;
    }
  }
  if (!lastSegment) return;
  const age = (observedAt - (nextStart ?? NaN)) / 1000;
  return {
    liveEdgeSeconds: live && Number.isFinite(age) && age >= 0 ? age : undefined,
    segment: canHash ? lastSegment : undefined,
  };
}

export async function inspectFeedPlaylist(
  uri: string,
  userAgent: string | undefined,
): Promise<FeedPlaylist | undefined> {
  const url = httpUrl(uri);
  if (!url) return;
  const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
  try {
    const playlist = await readPlaylist(url, userAgent, signal);
    if (!playlist) return;
    const variant = playlist.lines.findIndex((line) => line.startsWith('#EXT-X-STREAM-INF:'));
    if (variant < 0) return mediaPlaylist(playlist.lines, playlist.url, playlist.observedAt, true);

    // Use one advertised variant, without probing the full adaptive ladder.
    const variantUri = playlist.lines[variant + 1];
    if (!variantUri || variantUri.startsWith('#')) return;
    const variantUrl = httpUrl(variantUri, playlist.url);
    if (!variantUrl) return;
    const media = await readPlaylist(variantUrl, userAgent, signal);
    if (!media) return;
    const hasExternalTracks = playlist.lines.some((line) => line.startsWith('#EXT-X-MEDIA:'));
    return mediaPlaylist(media.lines, media.url, media.observedAt, !hasExternalTracks);
  } catch {
    // An unavailable or unsupported playlist just leaves audio as the fallback.
  }
}

export async function hashFeedSegment(url: URL, userAgent: string | undefined) {
  try {
    const hash = createHash('sha256');
    const packetSize = 188;
    let bytes = 0;
    const result = await read(
      url,
      userAgent,
      AbortSignal.timeout(READ_TIMEOUT_MS),
      SEGMENT_LIMIT,
      (chunk) => {
        // Require MPEG-TS packet sync rather than treating an identical HTTP
        // error page or another playlist as matching content.
        const firstSync = (packetSize - (bytes % packetSize)) % packetSize;
        for (let i = firstSync; i < chunk.length; i += packetSize) {
          if (chunk[i] !== 0x47) return false;
        }
        bytes += chunk.length;
        hash.update(chunk);
        return true;
      },
    );
    if (result && bytes >= 3 * packetSize && bytes % packetSize === 0) return hash.digest('hex');
  } catch {
    // Segment reads are optional evidence too.
  }
}
