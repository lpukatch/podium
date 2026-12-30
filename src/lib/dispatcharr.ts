/**
 * Dispatcharr API client.
 *
 * Endpoint shapes were taken from a live instance, not from documentation:
 *
 *     POST  /api/accounts/token/        {access, refresh} JWT pair
 *     GET   /api/channels/channels/     paged {count,next,results}; results carry
 *                                       an *ordered* `streams: [id, ...]`
 *     GET   /api/channels/streams/      paged; name, url, m3u_account, stream_hash
 *     GET   /api/channels/groups/       paged
 *     GET   /api/m3u/accounts/          carries max_streams -- the lane limits --
 *                                       and profiles, the account's extra logins
 *     POST  /api/epg/current-programs/  real programmes airing now (skips dummy EPG)
 *     GET   /proxy/ts/status            {channels: [...], count} -- who is watching
 *     GET   /api/connect/integrations/  Connect webhooks -- how Podium subscribes
 *                                       to Dispatcharr's live stream events
 *     PATCH /api/channels/channels/{id}/  reorder by writing `streams`
 */

import { normaliseBaseUrl } from './base-url';
import { BULK_RESPONSE_BYTES, boundedResponse, CONTROL_RESPONSE_BYTES } from './upstream-body';

export const PAGE_SIZE = 500;
/**
 * Bounded, not unbounded. Dispatcharr is Django behind a small worker pool:
 * firing all 43 remaining stream pages at once queues them *and* adds
 * contention, measured ~10x slower than fetching serially. A handful in flight
 * is the sweet spot -- this took a cold load from 117s to under 4s.
 */
export const PAGE_CONCURRENCY = 4;
/**
 * How many full reads `paged` makes of a listing that keeps coming back short
 * before it settles for what it has seen. See `paged` for why a read can be
 * short at all.
 */
export const PAGE_ATTEMPTS = 3;

export interface Channel {
  id: number;
  uuid?: string;
  name: string;
  tvgId: string;
  /** Ordered. Writing this array back is what reorders the channel. */
  streams: number[];
  groupId: number | null;
  /**
   * Dispatcharr classifies the channel as radio: audio-only, per its source
   * stream's M3U `radio` attribute, with an operator's channel override winning.
   * v0.32 and later expose it; anything older leaves the key out of the
   * response, which folds to `false` -- the same answer those versions imply.
   */
  isRadio: boolean;
  hidden_from_output?: boolean;
}

/** Raw channel row from Dispatcharr, before the effective_* aliases are folded. */
interface ChannelRow {
  id: number;
  uuid?: string;
  name?: string;
  effective_name?: string;
  tvg_id?: string;
  effective_tvg_id?: string;
  is_radio?: boolean | null;
  effective_is_radio?: boolean | null;
  streams?: number[];
  channel_group_id?: number | null;
  effective_channel_group_id?: number | null;
  hidden_from_output?: boolean;
}

export interface Group {
  id: number;
  name: string;
}

export interface Stream {
  id: number;
  name: string;
  url: string;
  providerId: number;
  /**
   * The only meaningful change signal. `updated_at` is useless here -- the M3U
   * refresh bumps it on every stream every few minutes.
   */
  streamHash: string;
  currentViewers: number;
  /**
   * The provider group the stream was imported under, from the M3U's
   * `group-title`. Same table as a channel's group -- Dispatcharr keeps one
   * group list for both -- but in practice a group holds one or the other.
   */
  groupId: number | null;
  /** The stream profile Dispatcharr applies at playback, when the API provides one. */
  streamProfileId?: number | null;
  is_stale?: boolean;
  /** Dispatcharr's last measurement of the provider's initial burst. */
  joinPrebufferSeconds?: number;
}

export function readJoinPrebufferSeconds(stats: Record<string, unknown>): number | undefined {
  const value = stats.join_prebuffer_seconds;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseStreamStats(raw: unknown): Record<string, unknown> {
  let parsed = raw;
  try {
    // Older writers could leave a double-encoded object in this field.
    if (typeof parsed === 'string') parsed = JSON.parse(parsed);
    if (typeof parsed === 'string') parsed = JSON.parse(parsed);
  } catch {
    throw new Error('Unexpected stream stats format');
  }
  if (parsed == null) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Unexpected stream stats format');
  }
  return parsed as Record<string, unknown>;
}

/**
 * One login under an M3U account -- a "profile" in Dispatcharr.
 *
 * The stored stream URL carries the *default* profile's credentials; every
 * other profile reaches the same upstream by rewriting that URL with the
 * pattern pair, exactly as Dispatcharr does at playback.
 */
export interface ProviderProfile {
  id: number;
  name: string;
  isDefault: boolean;
  isActive: boolean;
  /** That login's own connection cap; null = unlimited, callers fall back to the account max. */
  maxStreams: number | null;
  currentViewers: number;
  searchPattern: string;
  replacePattern: string;
}

export interface Provider {
  id: number;
  name: string;
  maxStreams: number;
  serverGroupId?: number;
  /**
   * `XC` for an Xtream Codes account, `STD` for a plain M3U one. It decides
   * how a profile's pattern reaches playback: an XC account rebuilds the URL
   * from transformed *credentials*, where a standard one rewrites the stored
   * URL itself. See `xtreamPlaybackUrl`.
   */
  accountType: string;
  /**
   * The account's logins, including inactive ones -- `isActive` is the
   * caller's filter, not this mapping's, so an odd state (a disabled default,
   * say) stays visible rather than silently changing the variant count.
   */
  profiles: ProviderProfile[];
}

/**
 * One occupied playback connection, including live, catch-up, and VOD.
 *
 * `profileId` is null when the payload does not name a login -- an entry that
 * is a bare channel id, or a build that does not carry `m3u_profile_id`. The
 * pacer treats those as unattributed rather than assuming a lane.
 *
 * Everything below `profileId` is what the stability ledger reads, and every
 * one of those fields is optional in the same sense: the endpoint has carried
 * them since the builds this was written against, but a bare-id entry has
 * none of them and an older build may omit any. Absent must read as "not
 * observed" rather than as a value -- a missing `totalBytes` is not zero
 * bytes, and the tracker treats it as a sample it cannot draw a conclusion
 * from. See `stability.ts`.
 */
export interface ActiveSession {
  /** VOD has no live channel to protect from a reorder. */
  channelId: number | null;
  profileId: number | null;
  kind?: 'catch-up' | 'VOD';
  /**
   * The stream currently feeding the channel, from Redis metadata.
   *
   * The field the whole passive ledger turns on: this changing under a session
   * that never stopped is Dispatcharr failing over, which is the event no
   * probe can observe and the one worth recording.
   */
  streamId?: number | null;
  /**
   * Epoch milliseconds the *channel session* was initialised, converted from
   * the endpoint's float seconds.
   *
   * Channel init, not connection start: a same-URL reconnect leaves this
   * alone, so it identifies the session rather than the connection. That is
   * exactly what makes it useful -- it is the key that says two samples belong
   * to one viewing, so a failover can be told from a fresh tune-in.
   */
  startedAt?: number | null;
  /** `active`, `connecting`, `initializing`; '' when the payload omits it. */
  state?: string;
  /** The stream manager's own health flag, when the worker owning it answered. */
  healthy?: boolean | null;
  /**
   * Bytes the proxy has pulled for this session so far.
   *
   * The stall signal. A same-URL reconnect moves neither `streamId` nor
   * `startedAt`, so the only trace of ffmpeg timing out and reconnecting is
   * this not advancing while somebody is still watching.
   */
  totalBytes?: number | null;
  /** Clients attached. Zero means the session is winding down, not watching. */
  clientCount?: number;
}

/**
 * One live channel from `/proxy/ts/status`, before anything is resolved.
 *
 * `key` is the endpoint's own identifier -- a channel uuid on current builds --
 * and is what the stability ledger keys legs on. Keeping it means the poller
 * needs no channel catalogue to make sense of a poll, which is the difference
 * between a ten-second timer and one that fetches every channel first.
 *
 * `channelId` is the numeric id when a uuid map was supplied and knew the key,
 * and null otherwise. Null is usable here in a way it is not for the pacer: a
 * leg still records which stream held and for how long, and the channel is
 * only ever context for a person reading the row back.
 */
export interface LiveChannel {
  key: string;
  channelName: string | null;
  channelId: number | null;
  profileId: number | null;
  streamId: number | null;
  /** Epoch milliseconds, converted from the endpoint's float seconds. */
  startedAt: number | null;
  state: string;
  healthy: boolean | null;
  totalBytes: number | null;
  /** Seconds of Dispatcharr's New Client Buffer remaining, when measured. */
  bufferBudgetSeconds: number | null;
  /** Ingest speed as a multiple of real time, when reported. */
  speed: number | null;
  clientCount: number;
  /** True only when the status payload identifies a client other than Podium. */
  viewerConfirmed?: true;
}

/** Status reads may exclude sessions created by Podium's own proxy probes. */
export interface StatusOptions {
  /** Drop an entry only when every reported client uses this User-Agent. */
  ignoreUserAgent?: string;
  /** Check client metadata without retaining any identifying fields. */
  viewerEvidenceUserAgent?: string;
}

function isOwnProbeSession(row: Record<string, unknown>, userAgent: string): boolean {
  const clients = row.clients;
  if (!Array.isArray(clients) || clients.length === 0) return false;
  return clients.every(
    (client) =>
      typeof (client as { user_agent?: unknown })?.user_agent === 'string' &&
      (client as { user_agent: string }).user_agent.trim() === userAgent,
  );
}

/** A numeric field, or null when the payload did not carry a usable one. */
function statusNumber(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val !== 'string' || val.trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function nonnegativeStatusNumber(val: unknown): number | null {
  const number = statusNumber(val);
  return number !== null && number >= 0 ? number : null;
}

function statusRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The stats API groups connections by title (VOD) or session (catch-up). */
function otherPlaybackSessions(value: unknown, kind: 'catch-up' | 'VOD'): ActiveSession[] {
  const section = statusRecord(value);
  const groups = section?.[kind === 'VOD' ? 'vod_connections' : 'timeshift_sessions'];
  if (!Array.isArray(groups)) throw new DispatcharrError(`Invalid ${kind} playback stats`);

  const sessions: ActiveSession[] = [];
  for (const value of groups) {
    const group = statusRecord(value);
    if (!Array.isArray(group?.connections)) {
      throw new DispatcharrError(`Invalid ${kind} playback connections`);
    }
    const channelId = kind === 'catch-up' ? statusNumber(group.channel_id) : null;
    for (const connection of group.connections) {
      const profileId = statusNumber(statusRecord(connection)?.m3u_profile_id);
      sessions.push({ channelId, profileId, kind });
    }
    if ((statusNumber(group.connection_count) ?? 0) > group.connections.length) {
      throw new DispatcharrError(`Incomplete ${kind} playback connections`);
    }
  }
  if ((statusNumber(section?.total_connections) ?? 0) > sessions.length) {
    throw new DispatcharrError(`Incomplete ${kind} playback stats`);
  }
  return sessions;
}

/**
 * Parse a `/proxy/ts/status` body into one row per live channel.
 *
 * Shared by `activeSessions` and `liveChannels` so the two cannot drift: they
 * differ in what they do with an unresolvable id, not in how they read the
 * payload. `rawCount` comes back alongside because the pacer's fail-closed
 * check needs to know the payload *claimed* sessions even when none resolved.
 *
 * Null rather than 0 for every absent number, throughout. A missing
 * `total_bytes` means "this sample says nothing about throughput"; a zero
 * would assert the session has pulled nothing, which reads as a stall and
 * would charge a perfectly good stream with one on every poll of a build that
 * does not report the field.
 */
export function parseStatusPayload(
  body: { channels?: unknown[]; count?: number },
  uuidMap?: Map<string, number> | Record<string, number>,
  options?: StatusOptions,
): { rawCount: number; ignoredCount: number; channels: LiveChannel[] } {
  const rawCount = Math.max(
    typeof body.count === 'number' ? body.count : 0,
    Array.isArray(body.channels) ? body.channels.length : 0,
  );
  const entries = Array.isArray(body.channels) ? body.channels : [];
  const ignoreAgent = options?.ignoreUserAgent?.trim() ?? '';
  const probeAgent = options?.viewerEvidenceUserAgent?.trim();
  let ignoredCount = 0;
  const resolve = (val: unknown): number | null => {
    if (typeof val === 'number') return val;
    if (typeof val !== 'string' || val.trim() === '') return null;
    if (!val.includes('-') && !Number.isNaN(Number(val))) return Number(val);
    if (!uuidMap) return null;
    const mapped = uuidMap instanceof Map ? uuidMap.get(val) : uuidMap[val];
    return typeof mapped === 'number' ? mapped : null;
  };

  const channels: LiveChannel[] = [];
  for (const entry of entries) {
    if (typeof entry === 'number' || typeof entry === 'string') {
      // A bare id carries no login, so it stays unattributed. The uuid form is
      // looser than the object form below, which rejects a bare number string
      // only when it looks like a uuid.
      const channelId =
        typeof entry === 'number'
          ? entry
          : entry.trim() !== '' && !Number.isNaN(Number(entry))
            ? Number(entry)
            : resolve(entry);
      const key = String(entry).trim();
      if (key === '') continue;
      channels.push({
        key,
        channelName: null,
        channelId,
        profileId: null,
        streamId: null,
        startedAt: null,
        state: '',
        healthy: null,
        totalBytes: null,
        bufferBudgetSeconds: null,
        speed: null,
        clientCount: 0,
      });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    if (ignoreAgent && isOwnProbeSession(row, ignoreAgent)) {
      ignoredCount += 1;
      continue;
    }
    let channelId: number | null = null;
    let key = '';
    for (const field of ['channel_id', 'id', 'channel']) {
      const raw = row[field];
      if (raw === undefined || raw === null) continue;
      const asKey = String(raw).trim();
      if (asKey === '') continue;
      // The first field that carries anything wins the key, even when it does
      // not resolve to a number -- the key is what identifies the channel to
      // the ledger, and a uuid nobody has mapped still identifies it fine.
      if (key === '') key = asKey;
      const resolved = resolve(raw);
      if (resolved !== null) {
        channelId = resolved;
        key = asKey;
        break;
      }
    }
    if (key === '') continue;
    const rawProfile = row.m3u_profile_id;
    const profileId =
      typeof rawProfile === 'number'
        ? rawProfile
        : typeof rawProfile === 'string' &&
            rawProfile.trim() !== '' &&
            !Number.isNaN(Number(rawProfile))
          ? Number(rawProfile)
          : null;
    // Seconds on the wire, milliseconds everywhere in this codebase. Floored
    // rather than rounded so two samples of one session agree on the key
    // exactly: the endpoint reports a float and a half-millisecond of drift
    // between polls must not read as a new session.
    const startedAtSec = statusNumber(row.started_at);
    const clientCount = statusNumber(row.client_count) ?? 0;
    const viewerConfirmed =
      probeAgent &&
      clientCount > 0 &&
      Array.isArray(row.clients) &&
      row.clients.some((client: { user_agent?: unknown } | null) => {
        const agent = typeof client?.user_agent === 'string' ? client.user_agent.trim() : '';
        return agent && agent.toLowerCase() !== 'unknown' && agent !== probeAgent;
      });
    channels.push({
      key,
      channelName: typeof row.channel_name === 'string' ? row.channel_name.trim() || null : null,
      channelId,
      profileId,
      streamId: statusNumber(row.stream_id),
      startedAt: startedAtSec === null ? null : Math.floor(startedAtSec * 1000),
      state: typeof row.state === 'string' ? row.state : '',
      healthy: typeof row.healthy === 'boolean' ? row.healthy : null,
      totalBytes: statusNumber(row.total_bytes),
      bufferBudgetSeconds: nonnegativeStatusNumber(row.cushion_remaining),
      speed: nonnegativeStatusNumber(row.ffmpeg_speed),
      clientCount,
      ...(viewerConfirmed && { viewerConfirmed: true as const }),
    });
  }
  return { rawCount, ignoredCount, channels };
}

export class DispatcharrError extends Error {
  /**
   * HTTP status when the error came from a response, for callers that
   * distinguish failure modes (a page past the end of a listing that shrank
   * is a 404; a 500 is not). Absent on errors raised before any response.
   */
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * What a failed Dispatcharr response may say for itself.
 *
 * Every rejection message this class throws reaches a reader outside the
 * process -- the settings test line, the routes that send `responseErrorText`
 * back to their caller, the worker log -- and the base URL these requests
 * were fetched from is settings that point anywhere -- so echoing the raw
 * response body would let a rejection read a slice of any http service the
 * container can reach and any host that answers it. A JSON
 * `detail` is Dispatcharr answering in its own terms (DRF puts its rejection
 * reason there, which is the difference between "login failed" and knowing the
 * account is inactive); anything else gets its status and nothing more, which
 * is all the reader needs to tell a 401 from a 502.
 */
async function responseDetail(resp: Response): Promise<string> {
  const text = await resp.text();
  let detail = 'no JSON detail in the response';
  try {
    const parsed = JSON.parse(text) as { detail?: unknown };
    if (typeof parsed.detail === 'string') detail = parsed.detail.slice(0, 300);
  } catch {
    detail = 'the response was not JSON';
  }
  return detail;
}

/**
 * Translate a profile's search pattern into one JS can compile.
 *
 * Dispatcharr matches with Python's `regex` module, which takes JS spellings
 * natively but also accepts two Python-only ones the RegExp constructor
 * rejects. Both are mechanical rewrites of the same construct.
 */
function toJsSearch(searchPattern: string): string {
  return searchPattern
    .replace(/\(\?P</g, '(?<')
    .replace(/\(\?P=([A-Za-z_][A-Za-z0-9_]*)\)/g, '\\k<$1>');
}

/**
 * Translate a profile's replace pattern into one `String.replace` reads the
 * way Python's `re.sub` reads the original.
 *
 * Dispatcharr converts `$<name>` to `\g<name>` and `$1` to `\1` before handing
 * the pattern to `re.sub`, so a profile may be authored in either style and
 * both must land on the same URL here. That cuts three ways:
 *
 *   - JS spellings (`$1`, `$<name>`) pass through, since `String.replace`
 *     already reads them as Dispatcharr's conversion of them does -- except
 *     a numeric `$<n>`, which becomes `$n`. JS group names cannot be all
 *     digits, so `String.replace` reads `$<n>` as a named reference no
 *     group can carry and copies it through as literal text, where the
 *     `\g<n>` spelling of the same profile substitutes.
 *   - Python spellings (`\1`, `\g<1>`, `\g<name>`) become their JS
 *     equivalents. Left alone they are literal text to `String.replace`, which
 *     is how a working second login ends up probing a URL like
 *     `\1/live/user2/pass2/1234.ts` and reading dead on every stream.
 *   - Every *other* `$` is escaped. `re.sub` gives `$&`, `` $` ``, `$'` and
 *     `$$` no meaning, so a password containing one is copied through
 *     verbatim; `String.replace` would substitute instead.
 *
 * Null for an escape `re.sub` rejects outright ("bad escape"), which is the
 * same class of authoring error as a pattern that will not compile.
 */
function toJsReplacement(replacePattern: string): string | null {
  let out = '';
  let i = 0;
  while (i < replacePattern.length) {
    const rest = replacePattern.slice(i + 1);
    const ch = replacePattern.charAt(i);

    if (ch === '$') {
      const ref = /^(?:(\d{1,2})|<(?:([A-Za-z_][A-Za-z0-9_]*)|(\d{1,2}))>)/.exec(rest);
      if (!ref) {
        out += '$$';
        i += 1;
        continue;
      }
      const [whole, bare, name, bracketed] = ref;
      out += name !== undefined ? `$<${name}>` : `$${bare ?? bracketed}`;
      i += 1 + whole.length;
      continue;
    }
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }

    // An escaped backslash is a literal one, and must be consumed whole or its
    // second half would read as the start of a backreference.
    if (rest.startsWith('\\')) {
      out += '\\';
      i += 2;
      continue;
    }
    const ref = /^(?:g<([A-Za-z_][A-Za-z0-9_]*)>|g<(\d{1,2})>|([1-9]\d?))/.exec(rest);
    if (!ref) return null;
    const [whole, name, bracketed, bare] = ref;
    out += name !== undefined ? `$<${name}>` : `$${bracketed ?? bare}`;
    i += 1 + whole.length;
  }
  return out;
}

/**
 * The Dispatcharr proxy address that plays a stream, for probing through the
 * server rather than at the provider.
 *
 * `/proxy/ts/stream/<id>` resolves its id as a channel UUID first and falls
 * back to a `stream_hash`, so an individual stream plays through it without
 * being attached to a channel -- the same endpoint the Dispatcharr UI's
 * "Preview Stream" action uses on a row in the streams table. What that buys a
 * probe is the stream *profile*: Dispatcharr picks the M3U profile, applies the
 * account's user agent, and runs whatever the stream's profile says (a direct
 * pipe, ffmpeg, streamlink), so what ffprobe measures is what a viewer would
 * actually receive rather than what the origin hands an anonymous GET.
 *
 * Null for a stream Dispatcharr has no hash for, which is the caller's signal
 * to probe the provider URL directly: a hash is written by the M3U refresh, so
 * a stream without one is mid-import rather than unplayable.
 */
export function proxyStreamUrl(
  baseUrl: string,
  streamHash: string | null | undefined,
): string | null {
  if (!streamHash || streamHash.trim() === '') return null;
  // Same refusal as the API base: a base URL carrying a query or fragment
  // truncates the path appended below it, and this one is settable in the UI.
  const base = normaliseBaseUrl(baseUrl, 'Dispatcharr');
  // No trailing slash. Dispatcharr serves the stream at the bare path and does
  // not redirect a slashed one onto it, so the slash is a 404 rather than a
  // cosmetic difference -- and a 404 here reads as a dead stream, which is the
  // worst way for this to fail: every stream on the install ranks as dead and
  // nothing says why.
  // The path alone can still pick up Dispatcharr's default of native HLS.
  // Ask for a continuous MPEG-TS response so closing ffprobe closes the client.
  return `${base}/proxy/ts/stream/${encodeURIComponent(streamHash.trim())}?output_format=mpegts`;
}

/**
 * The URL an Xtream Codes login really plays, which is not simply the
 * rewritten stored URL.
 *
 * On an XC account Dispatcharr never transforms the stored URL at playback.
 * It builds a canonical `{server}/live/{user}/{pass}/1234.ts` from the
 * account's own credentials, applies the profile's pattern to *that*, pulls
 * the username and password back out of the result by position, and rebuilds
 * the URL around the stream's own id (`_resolve_live_stream_url` and
 * `get_transformed_credentials`). The stored URL has the same shape, so a
 * pattern that swaps credentials lands on the same address either way -- but
 * two of the steps are not rewrites at all, and those are what this reproduces:
 *
 *   - The extraction is positional, and the rebuild re-inserts a literal
 *     `/live/`. A pattern that renames that segment is undone.
 *   - If the transformed URL no longer parses as `.../{user}/{pass}/{file}`,
 *     Dispatcharr abandons the profile and plays the *account's* credentials.
 *     Returning the stored URL is how that is said here: the caller's dedupe
 *     then drops the login behind the default it has collapsed onto, rather
 *     than spending a connection probing an address nobody plays.
 *
 * Applied to every stream on an XC account. Dispatcharr takes this path only
 * for streams carrying a provider `stream_id`, which for an XC catalogue is
 * all of them bar a hand-added one; on such a stream the two paths differ only
 * for a pattern already misshaping the URL.
 */
export function xtreamPlaybackUrl(storedUrl: string, rewritten: string): string {
  let target: URL;
  let stored: URL;
  try {
    target = new URL(rewritten);
    stored = new URL(storedUrl);
  } catch {
    return storedUrl;
  }
  const parts = target.pathname.split('/').filter(Boolean);
  const storedParts = stored.pathname.split('/').filter(Boolean);
  const file = storedParts[storedParts.length - 1];
  // Dispatcharr checks its canonical `1234.ts` survived; the stored URL's own
  // file name is the same check against the same rewrite.
  if (parts.length < 4 || file === undefined || parts[parts.length - 1] !== file) {
    return storedUrl;
  }
  const username = parts[parts.length - 3];
  const password = parts[parts.length - 2];
  // Whatever preceded `/live/{user}/{pass}/{file}` is a sub-path on the server
  // and is kept; the segment naming `live` itself is not.
  const basePath = parts.slice(0, parts.length - 4);
  const base = `${target.protocol}//${target.host}${basePath.length > 0 ? `/${basePath.join('/')}` : ''}`;
  return `${base}/live/${username}/${password}/${file}`;
}

/**
 * Rewrite a stream URL with a profile's pattern pair, the way Dispatcharr does
 * at playback (`transform_url` in its live proxy).
 *
 * The patterns may be authored in either JS or Python spelling -- Dispatcharr
 * accepts both, so `toJsSearch` and `toJsReplacement` normalise them before
 * `String.replace` sees them. The `g` flag mirrors Python's `re.sub`, which
 * replaces every occurrence rather than just the first.
 *
 * Null means "no variant from this profile": an empty or invalid pattern is a
 * configuration error, not a request to probe the same URL twice. A pattern
 * that simply doesn't match returns the input unchanged, exactly as
 * Dispatcharr falls back; the caller's dedupe drops it there.
 */
export function transformUrl(
  url: string,
  searchPattern: string,
  replacePattern: string,
): string | null {
  if (!url || !searchPattern) return null;
  const key = `${searchPattern}\0${replacePattern ?? ''}`;
  let compiled = transformCache.get(key);
  if (compiled === undefined) {
    try {
      const replacement = toJsReplacement(replacePattern);
      compiled =
        replacement === null
          ? null
          : { search: new RegExp(toJsSearch(searchPattern), 'g'), replacement };
    } catch {
      compiled = null;
    }
    if (transformCache.size >= 512) transformCache.clear();
    transformCache.set(key, compiled);
  }
  if (!compiled) return null;
  try {
    compiled.search.lastIndex = 0;
    const rewritten = url.replace(compiled.search, compiled.replacement);
    return rewritten;
  } catch {
    // A replacement that throws is the same class of authoring error as a
    // pattern that does not compile.
    return null;
  }
}

const transformCache = new Map<string, { search: RegExp; replacement: string } | null>();

export interface DispatcharrAuth {
  apiKey?: string;
  username?: string;
  password?: string;
}

interface Paged<T> {
  count?: number;
  next?: string | null;
  results?: T[];
}

/**
 * Whether a grid row is a real programme rather than one Dispatcharr generated.
 *
 * Real rows carry the integer primary key of the `program_data` row they came
 * from; the synthesised ones carry a string marker built from the channel and
 * the hour. Anything unrecognised is *kept*: an id shape nobody anticipated is
 * far more likely to be a real programme than a dummy, and dropping real rows
 * would silently stop every gated channel from ever being probed.
 */
function isRealProgramme(row: unknown): boolean {
  const id = (row as { id?: unknown })?.id;
  return !(typeof id === 'string' && id.startsWith('dummy-'));
}

/**
 * Keep only what the eligibility gate reads.
 *
 * The grid is ~8,900 rows carrying descriptions, sub-titles and artwork ids
 * that nothing here looks at, and the worker holds a parsed copy of the whole
 * thing between passes. Trimming at the door takes that from 3.7MB to 1.3MB on
 * a live install, and costs one pass over rows we are already walking.
 */
function trimProgramme(row: Record<string, unknown>): Record<string, unknown> {
  return {
    tvg_id: row.tvg_id,
    start_time: row.start_time,
    end_time: row.end_time,
    title: row.title,
    is_live: row.is_live,
  };
}

/** An id returned either directly or as a compact nested API relation. */
function relatedId(value: unknown): number | null {
  const raw =
    typeof value === 'object' && value !== null && 'id' in value
      ? (value as { id?: unknown }).id
      : value;
  if (typeof raw === 'number') return Number.isInteger(raw) ? raw : null;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const id = Number(raw);
  return Number.isInteger(id) ? id : null;
}

function streamProfileId(row: {
  stream_profile?: unknown;
  stream_profile_id?: unknown;
}): number | null {
  return relatedId(row.stream_profile_id) ?? relatedId(row.stream_profile);
}

export class DispatcharrClient {
  private readonly base: string;
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private authPromise: Promise<void> | null = null;
  private refreshPromise: Promise<boolean> | null = null;
  private combinedStatsUnavailable = false;

  constructor(
    baseUrl: string,
    private readonly auth: DispatcharrAuth,
    private readonly timeoutMs = 60_000,
  ) {
    // Refuses a base that cannot carry a path -- a fragment or query truncates
    // every API path appended below it, and the URL is settable through the
    // API. See `base-url.ts`.
    this.base = normaliseBaseUrl(baseUrl, 'Dispatcharr');
  }

  private headers(): Record<string, string> {
    if (this.accessToken) {
      return { Authorization: `Bearer ${this.accessToken}`, Accept: 'application/json' };
    }
    const key = this.auth.apiKey ?? '';
    // Dispatcharr accepts either header depending on how the key was issued;
    // sending both is harmless and avoids a config knob nobody wants to set.
    return { 'X-API-Key': key, Authorization: `Api-Key ${key}`, Accept: 'application/json' };
  }

  /** Obtain a JWT pair. No-op when only an API key is configured. */
  async login(): Promise<void> {
    if (!this.auth.username || !this.auth.password) return;
    // Concurrent callers must share one login, or a burst of requests each
    // mints a token and the last writer wins.
    if (this.authPromise) return this.authPromise;

    this.authPromise = (async () => {
      const resp = await this.raw('POST', '/api/accounts/token/', {
        username: this.auth.username,
        password: this.auth.password,
      });
      if (!resp.ok) {
        throw new DispatcharrError(
          `login failed: ${resp.status} ${await responseDetail(resp)}`,
          resp.status,
        );
      }
      const body = (await resp.json()) as { access?: string; refresh?: string };
      if (!body.access) throw new DispatcharrError('login response had no access token');
      this.accessToken = body.access;
      this.refreshToken = body.refresh ?? null;
    })();

    try {
      await this.authPromise;
    } finally {
      this.authPromise = null;
    }
  }

  private async refresh(): Promise<boolean> {
    if (!this.refreshToken) return false;
    if (this.refreshPromise) return this.refreshPromise;

    this.refreshPromise = (async () => {
      const resp = await this.raw('POST', '/api/accounts/token/refresh/', {
        refresh: this.refreshToken,
      });
      if (!resp.ok) return false;
      const body = (await resp.json()) as { access?: string; refresh?: string };
      if (!body.access) return false;
      this.accessToken = body.access;
      if (body.refresh) this.refreshToken = body.refresh;
      return true;
    })();

    try {
      return await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  private async raw(method: string, path: string, body?: unknown): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException('Dispatcharr request timed out', 'TimeoutError')),
      this.timeoutMs,
    );
    try {
      const response = await fetch(`${this.base}${path}`, {
        method,
        redirect: 'error',
        signal: controller.signal,
        headers: body ? { ...this.headers(), 'Content-Type': 'application/json' } : this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      // Catalogue and EPG listings scale with library size, and the status
      // read the pacer polls every ten seconds scales with concurrent viewer
      // sessions; all three get the bulk cap. Everything else is small and
      // bounded by the request itself, so the control cap holds there.
      const bulk =
        path.startsWith('/api/channels/') ||
        path.startsWith('/api/epg/') ||
        path === '/proxy/stats/' ||
        path.startsWith('/proxy/ts/status');
      return await boundedResponse(response, bulk ? BULK_RESPONSE_BYTES : CONTROL_RESPONSE_BYTES);
    } catch (error) {
      // A body read can report a generic abort instead of the deadline's reason.
      controller.signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A request that transparently refreshes an expired JWT once. */
  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const retryableStatuses = new Set([500, 502, 503, 504]);
    const retryableCodes = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);
    for (let attempt = 0; ; attempt++) {
      try {
        let response = await this.raw(method, path, body);
        if (response.status === 401 && (await this.refresh())) {
          response = await this.raw(method, path, body);
        }
        if (method !== 'GET' || attempt >= 2 || !retryableStatuses.has(response.status)) {
          return response;
        }
      } catch (error) {
        const failure = error as { code?: string; cause?: { code?: string } } | null;
        const code = failure?.cause?.code ?? failure?.code ?? '';
        if (method !== 'GET' || attempt >= 2 || !retryableCodes.has(code)) throw error;
      }
      const delay = [500, 1500][attempt]! * (0.8 + Math.random() * 0.4);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  private async getJson<T>(path: string): Promise<T> {
    const resp = await this.request('GET', path);
    if (!resp.ok) {
      throw new DispatcharrError(
        `GET ${path} -> ${resp.status}: ${await responseDetail(resp)}`,
        resp.status,
      );
    }
    return (await resp.json()) as T;
  }

  private page<T>(path: string, page: number): Promise<Paged<T> | T[]> {
    const join = path.includes('?') ? '&' : '?';
    return this.getJson<Paged<T> | T[]>(`${path}${join}page=${page}&page_size=${PAGE_SIZE}`);
  }

  /**
   * A page past the end of a listing that shrank while it was being read.
   *
   * Dispatcharr's M3U refresh deletes streams mid-crawl, and DRF answers the
   * now-invalid offset with 404 `{"detail":"Invalid page."}` rather than a
   * short page. Letting that throw failed whole runs over a race the caller
   * already knows how to repair -- `paged` re-reads against a fresh count --
   * so it is reported here as an empty page and the reconciliation left to
   * it. Every other failure keeps raising: a 404 that is not this exact
   * body (a renamed endpoint, a missing object) and every other status mean
   * something is wrong that a re-read will not fix.
   *
   * Only ever asked for pages >= 2: page 1 is always a valid offset, so a
   * 404 there is one of those other meanings and must still raise.
   */
  private async pageOrEnd<T>(path: string, page: number): Promise<Paged<T> | T[]> {
    try {
      return await this.page<T>(path, page);
    } catch (error) {
      if (
        error instanceof DispatcharrError &&
        error.status === 404 &&
        error.message.includes('Invalid page')
      ) {
        return [];
      }
      throw error;
    }
  }

  /**
   * Every row of a paged listing, each exactly once.
   *
   * Dispatcharr pages with an offset over an ordering that is not unique:
   * streams sort by `-name` alone, and a catalogue has several streams called
   * "NBA TV". The database is free to break those ties differently on each
   * query, so two pages fetched separately can both carry one stream and
   * neither carry its twin -- the listing comes back the right length with a
   * stream missing. Measured on a live install, two of three full stream
   * listings dropped two streams each. A dropped stream drops out of the pass:
   * its channel loses its lead for a minute and its verdict is pruned as an
   * orphan, to be probed again on the next pass.
   *
   * The endpoint offers no unique ordering to ask for, so the repair is here:
   * repeats collapse by id, and the listing is read again until every row
   * `count` promised has turned up. A torn read misses different rows each
   * time, so the second read nearly always closes the gap. Rows a later read
   * finds are appended, leaving the first read's order otherwise intact.
   *
   * A read can also come back short because the listing *shrank* under it:
   * an M3U refresh deletes streams mid-crawl and DRF 404s the now-invalid
   * pages. Those pages read as empty (`pageOrEnd`) and the same re-read
   * machinery reconciles against the fresh `count`. Rows the first read saw
   * that the refresh deleted linger in the merge until the next pass prunes
   * them -- the same grace the torn-read repair already gives.
   */
  async paged<T>(path: string, onComplete?: (rows: T[]) => void): Promise<T[]> {
    const first = await this.readPages<T>(path);
    // No count means nothing to measure the read against.
    if (first.count === null) return first.rows;

    const seen = new Set<number>();
    const out: T[] = [];
    const merge = (rows: T[], keepUnkeyed: boolean): void => {
      for (const row of rows) {
        const id = (row as { id?: unknown }).id;
        if (typeof id !== 'number') {
          // Nothing to collapse on, and nothing a re-read could match up.
          if (keepUnkeyed) out.push(row);
          continue;
        }
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(row);
      }
    };

    merge(first.rows, true);
    // A merged retry can fill the count with rows from different snapshots.
    // Only the first, internally consistent listing is evidence of absence.
    if (out.length === first.count && out.length === first.rows.length && seen.size === out.length)
      onComplete?.(out);
    let count = first.count;
    for (let attempt = 1; attempt < PAGE_ATTEMPTS && out.length < count; attempt++) {
      const again = await this.readPages<T>(path);
      // The latest count, so a stream deleted between reads is not waited for.
      count = again.count ?? count;
      merge(again.rows, false);
    }
    // Still short after every attempt: return what was seen, which is no worse
    // than a single read.
    return out;
  }

  /**
   * One read of every page, the remaining ones at bounded concurrency, with the
   * `count` page 1 reported (null when there was none).
   *
   * `count` from page 1 tells us exactly how many remain, so the rest can be
   * planned rather than walked one `next` link at a time.
   */
  private async readPages<T>(path: string): Promise<{ rows: T[]; count: number | null }> {
    const first = await this.page<T>(path, 1);
    if (Array.isArray(first)) return { rows: first, count: null };

    const out: T[] = [...(first.results ?? [])];
    if (!first.next) {
      return { rows: out, count: typeof first.count === 'number' ? first.count : null };
    }

    if (typeof first.count !== 'number') {
      // No count to plan with -- fall back to walking `next` serially.
      let n = 2;
      for (;;) {
        const body = await this.pageOrEnd<T>(path, n);
        if (Array.isArray(body)) return { rows: [...out, ...body], count: null };
        out.push(...(body.results ?? []));
        if (!body.next) return { rows: out, count: null };
        n += 1;
      }
    }

    const lastPage = Math.ceil(first.count / PAGE_SIZE);
    const pending: number[] = [];
    for (let n = 2; n <= lastPage; n++) pending.push(n);

    const collected = new Map<number, T[]>();
    const workers = Array.from({ length: Math.min(PAGE_CONCURRENCY, pending.length) }, async () => {
      for (;;) {
        const n = pending.shift();
        if (n === undefined) return;
        const body = await this.pageOrEnd<T>(path, n);
        collected.set(n, Array.isArray(body) ? body : (body.results ?? []));
      }
    });
    await Promise.all(workers);

    // Reassemble in page order; provider stream order is meaningful upstream.
    for (let n = 2; n <= lastPage; n++) out.push(...(collected.get(n) ?? []));
    return { rows: out, count: first.count };
  }

  /** Fold Dispatcharr's effective_* aliases onto a plain Channel. */
  private mapChannel(row: ChannelRow): Channel {
    return {
      id: row.id,
      uuid: row.uuid ?? '',
      name: row.effective_name || row.name || '',
      tvgId: row.effective_tvg_id || row.tvg_id || '',
      // Not `||`: `false` is a real answer, and only null/absent means "this
      // Dispatcharr does not say".
      isRadio: row.effective_is_radio ?? row.is_radio ?? false,
      streams: row.streams ?? [],
      groupId: row.effective_channel_group_id ?? row.channel_group_id ?? null,
      ...(typeof row.hidden_from_output === 'boolean'
        ? { hidden_from_output: row.hidden_from_output }
        : {}),
    };
  }

  async channels(): Promise<Channel[]> {
    return (await this.paged<ChannelRow>('/api/channels/channels/')).map((row) =>
      this.mapChannel(row),
    );
  }

  /**
   * One channel, live, by id. Null when it no longer exists (404).
   *
   * The paged `channels()` is the cached catalogue the UI shares; a reorder or a
   * channel edit can land between its refreshes, so anything that must reflect
   * "right now" -- the undo order before a destructive write, or the A/B
   * comparison in a check -- reads the single channel through here instead.
   */
  async channel(channelId: number): Promise<Channel | null> {
    const resp = await this.request('GET', `/api/channels/channels/${channelId}/`);
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new DispatcharrError(
        `GET /api/channels/channels/${channelId}/ -> ${resp.status}: ${await responseDetail(resp)}`,
        resp.status,
      );
    }
    return this.mapChannel((await resp.json()) as ChannelRow);
  }

  async streams(onComplete?: (ids: ReadonlySet<number>) => void): Promise<Stream[]> {
    type Row = {
      id: number;
      name?: string;
      url?: string;
      m3u_account?: number | null;
      stream_hash?: string;
      current_viewers?: number;
      channel_group?: number | null;
      stream_profile?: number | { id?: number | string | null } | null;
      stream_profile_id?: number | string | null;
      is_stale?: boolean;
      stream_stats?: unknown;
    };
    const rows = await this.paged<Row>('/api/channels/streams/', (complete) =>
      onComplete?.(new Set(complete.map(({ id }) => id))),
    );
    const out: Stream[] = [];
    for (const row of rows) {
      if (!row.url) continue;
      let joinPrebufferSeconds: number | undefined;
      if (row.stream_hash && !row.is_stale && row.stream_stats != null) {
        try {
          joinPrebufferSeconds = readJoinPrebufferSeconds(parseStreamStats(row.stream_stats));
        } catch {
          // Optional display metadata must not prevent discovery of the stream.
        }
      }
      out.push({
        id: row.id,
        name: row.name ?? '',
        url: row.url,
        providerId: row.m3u_account ?? 0,
        streamHash: row.stream_hash ?? '',
        currentViewers: row.current_viewers ?? 0,
        groupId: row.channel_group ?? null,
        streamProfileId: streamProfileId(row),
        ...(typeof row.is_stale === 'boolean' ? { is_stale: row.is_stale } : {}),
        ...(joinPrebufferSeconds === undefined ? {} : { joinPrebufferSeconds }),
      });
    }
    return out;
  }

  /**
   * Sample the first page of `/api/channels/streams/` to see whether upstream
   * stream URLs are visible to the current credential.
   *
   * Dispatcharr v0.33.0+ redacts `url` for standard (non-admin) users, which
   * causes `streams()` to drop every row and leaves direct probing with nothing
   * to measure.
   */
  async streamUrlsVisible(): Promise<'visible' | 'redacted' | 'empty'> {
    type Row = { url?: string | null };
    const first = await this.page<Row>('/api/channels/streams/', 1);
    const rows = Array.isArray(first) ? first : (first.results ?? []);
    if (rows.length === 0) return 'empty';
    return rows.some((row) => typeof row.url === 'string' && row.url.trim().length > 0)
      ? 'visible'
      : 'redacted';
  }

  /**
   * Resolve the request identity a stream profile contributes without copying
   * its processing command. Missing or inactive rows are omitted so callers
   * can fall back to their ordinary probe user agent.
   */
  async streamProfileUserAgents(): Promise<Map<number, string>> {
    type ProfileRow = {
      id: number;
      user_agent?: number | { id?: number | string | null } | null;
      is_active?: boolean;
    };
    type UserAgentRow = {
      id: number;
      user_agent?: string;
      is_active?: boolean;
    };
    const [profiles, userAgents] = await Promise.all([
      this.paged<ProfileRow>('/api/core/streamprofiles/'),
      this.paged<UserAgentRow>('/api/core/useragents/'),
    ]);
    const agents = new Map<number, string>();
    for (const agent of userAgents) {
      if (agent.is_active === false || !agent.user_agent?.trim()) continue;
      agents.set(agent.id, agent.user_agent.trim());
    }
    const out = new Map<number, string>();
    for (const profile of profiles) {
      if (profile.is_active === false) continue;
      const agentId = relatedId(profile.user_agent);
      const agent = agentId === null ? undefined : agents.get(agentId);
      if (agent) out.set(profile.id, agent);
    }
    return out;
  }

  async groups(): Promise<Group[]> {
    type Row = { id: number; name?: string };
    const rows = await this.paged<Row>('/api/channels/groups/');
    return rows.map((row) => ({ id: row.id, name: row.name || String(row.id) }));
  }

  async providers(): Promise<Provider[]> {
    type ProfileRow = {
      id: number;
      name?: string;
      is_default?: boolean;
      is_active?: boolean;
      max_streams?: number | null;
      current_viewers?: number;
      search_pattern?: string;
      replace_pattern?: string;
    };
    type Row = {
      id: number;
      name?: string;
      max_streams?: number | null;
      is_active?: boolean;
      account_type?: string;
      server_group?: unknown;
      profiles?: ProfileRow[];
    };
    const rows = await this.paged<Row>('/api/m3u/accounts/');
    return rows
      .filter((row) => row.is_active !== false)
      .map((row) => ({
        id: row.id,
        name: row.name || String(row.id),
        // 0 or null in Dispatcharr means "unlimited"; we still cap it, because an
        // unbounded lane just moves the bottleneck onto the network.
        maxStreams: row.max_streams ? Number(row.max_streams) : 4,
        accountType: row.account_type ?? 'STD',
        serverGroupId: relatedId(row.server_group) ?? undefined,
        profiles: (row.profiles ?? []).map((profile) => ({
          id: profile.id,
          name: profile.name || String(profile.id),
          isDefault: Boolean(profile.is_default),
          isActive: profile.is_active !== false,
          // 0 is Dispatcharr's "unlimited", as it is on the account. Preserved
          // as null rather than resolved here: what an unlimited login should
          // actually be capped at is the lane builder's decision, and it makes
          // the same conservative one the account gets.
          maxStreams: profile.max_streams ? Number(profile.max_streams) : null,
          currentViewers: profile.current_viewers ?? 0,
          searchPattern: profile.search_pattern ?? '',
          replacePattern: profile.replace_pattern ?? '',
        })),
      }));
  }

  /**
   * The EPG window: what is airing and what is coming, for after_epg_start.
   *
   * This used to read `current-programs`, which returns only what is airing at
   * the instant it is called. That is unusable for a cached grid, and the bug
   * it caused was not subtle: a countdown block ending drops out of the cached
   * rows, the live programme that replaced it was never fetched, and the
   * channel reads "no EPG data" until the cache expires. Measured on a live
   * install, 38 gated channels were held back that way while their games had
   * been under way for 28 minutes. `grid` carries ~28 hours ahead, so the same
   * rows answer "what is airing" correctly at any instant inside the window --
   * and, for the first time, "when does the next programme start".
   *
   * **Generated dummies are dropped here, and that is load-bearing.** `grid`
   * synthesises programmes for channels with no EPG data and for sources of
   * type `dummy` -- four-hour filler blocks keyed by the channel uuid, which is
   * exactly what a tvg_id falls back to. Left in, they would open the gate on
   * every channel that has no real schedule, which is precisely what
   * after_epg_start exists to prevent. Dispatcharr builds them with a string id
   * (`dummy-standard-{channel}-{hour}`, `dummy-custom-{channel}-{hour}`) where a
   * real programme carries its integer row id, so the two are told apart
   * exactly rather than by shape. Filtering on the marker rather than on
   * `is_live` is deliberate: a *custom* dummy can set `live` true from a pattern
   * in the channel name, so the live flag does not catch them all.
   *
   * Falls back to `current-programs` if `grid` is unavailable, so an older
   * Dispatcharr keeps the behaviour it had rather than losing the gate.
   */
  async epgWindow(): Promise<Array<Record<string, unknown>>> {
    const resp = await this.request('GET', '/api/epg/grid/');
    if (resp.ok) {
      const body = (await resp.json()) as { data?: unknown } | unknown[];
      // `{data: [...]}` today; a bare array is accepted so a shape change on
      // Dispatcharr's side degrades to "fewer rows", never to a crash.
      const rows = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : null;
      if (rows) return rows.filter(isRealProgramme).map(trimProgramme);
    }

    const legacy = await this.request('POST', '/api/epg/current-programs/', {});
    if (!legacy.ok) return [];
    const body = await legacy.json();
    return Array.isArray(body) ? body.map(trimProgramme) : [];
  }

  /**
   * Every live playback session, with the login it is playing through.
   *
   * `m3u_profile_id` is the field that matters here: Dispatcharr picks a
   * profile per session and reports which one, so a viewer can be charged to
   * the lane they are actually occupying rather than guessed at.
   *
   * Pace all playback, not just live channels. A live session without a
   * catalogue match still occupies a connection, just like VOD. `liveChannels`
   * is the live-only read for the stability ledger.
   */
  async activeSessions(
    uuidMap?: Map<string, number> | Record<string, number>,
    options?: StatusOptions,
  ): Promise<ActiveSession[]> {
    let live: ReturnType<typeof parseStatusPayload>;
    let other: ActiveSession[] = [];
    // A client is reused by the in-pass viewer watcher. Older Dispatcharr
    // builds without combined stats only need one capability check per client.
    if (this.combinedStatsUnavailable) {
      live = await this.liveStatus(uuidMap, options);
    } else {
      const resp = await this.request('GET', '/proxy/stats/');
      if (resp.status === 404) {
        this.combinedStatsUnavailable = true;
        live = await this.liveStatus(uuidMap, options);
      } else {
        if (!resp.ok) throw new DispatcharrError(`playback stats -> ${resp.status}`);
        const body = statusRecord(await resp.json());
        const liveStats = statusRecord(body?.live);
        if (!Array.isArray(liveStats?.channels)) {
          throw new DispatcharrError('Invalid live playback stats');
        }
        live = parseStatusPayload(
          { channels: liveStats.channels, count: statusNumber(liveStats.count) ?? undefined },
          uuidMap,
          options,
        );
        other = [
          ...otherPlaybackSessions(body?.vod, 'VOD'),
          ...otherPlaybackSessions(body?.catchup, 'catch-up'),
        ];
      }
    }
    const { rawCount, ignoredCount, channels } = live;
    const sessions: ActiveSession[] = [];
    for (const channel of channels) {
      sessions.push({
        channelId: channel.channelId,
        profileId: channel.profileId,
        streamId: channel.streamId,
        startedAt: channel.startedAt,
        state: channel.state,
        healthy: channel.healthy,
        totalBytes: channel.totalBytes,
        clientCount: channel.clientCount,
      });
    }

    if (rawCount - ignoredCount > sessions.length) {
      throw new DispatcharrError('Incomplete live playback stats');
    }
    return [...sessions, ...other];
  }

  /**
   * The same poll, as the stability ledger wants it.
   *
   * It keys legs on the endpoint's own channel key rather than on a resolved
   * numeric id, so it can run without a catalogue, and it returns what it can
   * read even when some entries are malformed.
   */
  async liveChannels(
    uuidMap?: Map<string, number> | Record<string, number>,
    options?: StatusOptions,
  ): Promise<LiveChannel[]> {
    return (await this.liveStatus(uuidMap, options)).channels;
  }

  /** The shared read and parse behind the two above. */
  private async liveStatus(
    uuidMap?: Map<string, number> | Record<string, number>,
    options?: StatusOptions,
  ): Promise<{ rawCount: number; ignoredCount: number; channels: LiveChannel[] }> {
    const resp = await this.request('GET', '/proxy/ts/status');
    if (!resp.ok) throw new DispatcharrError(`activity probe -> ${resp.status}`);
    const body = (await resp.json()) as { channels?: unknown[]; count?: number };
    return parseStatusPayload(body, uuidMap, options);
  }

  /** Channel ids currently being streamed. Resolves UUIDs if uuidMap is provided. */
  async activeChannelIds(
    uuidMap?: Map<string, number> | Record<string, number>,
    options?: StatusOptions,
  ): Promise<number[]> {
    return (await this.activeSessions(uuidMap, options)).flatMap((session) =>
      session.channelId === null ? [] : [session.channelId],
    );
  }

  /** Read the current identity and stats before replacing or merging stats. */
  async streamStats(streamId: number): Promise<{
    streamHash: string;
    stats: Record<string, unknown>;
  } | null> {
    const path = `/api/channels/streams/${streamId}/`;
    const resp = await this.request('GET', path);
    if (resp.status === 404) return null;
    if (!resp.ok) throw new DispatcharrError(`GET ${path} -> ${resp.status}`, resp.status);
    const row = (await resp.json()) as {
      stream_hash?: string;
      is_stale?: boolean;
      stream_stats?: unknown;
    };
    return {
      streamHash: row.is_stale ? '' : (row.stream_hash ?? ''),
      stats: parseStreamStats(row.stream_stats),
    };
  }

  /**
   * Publish probe results to a stream's `stream_stats`.
   *
   * Must be sent as an object: passing a JSON *string* is accepted with a 200
   * and stored double-encoded, which then reads back as a string and breaks
   * anything parsing it.
   *
   * `stream_stats_updated_at` is sent alongside it. It is a plain DateTimeField,
   * not auto-updated on write, and Dispatcharr's channel table refreshes stats
   * through a delta endpoint keyed on it (`stream_stats_updated_at__gt=since`)
   * while the frontend store skips rows whose timestamp did not change. A write
   * that omits it lands in the column but nothing ever fetches it back -- so to
   * Dispatcharr's UI the stats looked stale or empty until the proxy happened to
   * touch the same stream.
   */
  async setStreamStats(streamId: number, stats: Record<string, unknown>): Promise<void> {
    const resp = await this.request('PATCH', `/api/channels/streams/${streamId}/`, {
      stream_stats: stats,
      stream_stats_updated_at: new Date().toISOString(),
    });
    if (!resp.ok) {
      throw new DispatcharrError(`PATCH stream ${streamId} stats -> ${resp.status}`, resp.status);
    }
  }

  async setStreamOrder(channelId: number, streamIds: number[]): Promise<void> {
    const resp = await this.request('PATCH', `/api/channels/channels/${channelId}/`, {
      streams: streamIds,
    });
    if (!resp.ok) {
      throw new DispatcharrError(
        `PATCH channel ${channelId} -> ${resp.status}: ${await responseDetail(resp)}`,
      );
    }
  }

  /**
   * Dispatcharr's Connect integrations -- the webhooks side of its event
   * system. One webhook integration per event type is how Podium tells
   * deliveries apart: a real delivery's body carries no `event` field (only
   * the connection's own test payload does), so the routing has to live in
   * the URL. See `connect-events.ts`.
   *
   * The list is unpaged and short -- Dispatcharr clutters it with nothing,
   * and integrations an operator made by hand are visible here too, which is
   * why matching by name happens in the caller rather than by id.
   */
  async connectIntegrations(): Promise<
    Array<{
      id: number;
      name: string;
      type: string;
      enabled: boolean;
      config: Record<string, unknown>;
      subscriptions: Array<{ event: string; enabled: boolean }>;
    }>
  > {
    type Row = {
      id: number;
      name?: string;
      type?: string;
      enabled?: boolean;
      config?: unknown;
      subscriptions?: Array<{ event?: string; enabled?: boolean }> | null;
    };
    const body = await this.getJson<Row[] | { results?: Row[] }>('/api/connect/integrations/');
    const rows = Array.isArray(body) ? body : (body.results ?? []);
    return rows.map((row) => ({
      id: row.id,
      name: row.name ?? String(row.id),
      type: row.type ?? '',
      enabled: row.enabled !== false,
      config: (row.config ?? {}) as Record<string, unknown>,
      subscriptions: (row.subscriptions ?? []).map((sub) => ({
        event: sub.event ?? '',
        enabled: sub.enabled !== false,
      })),
    }));
  }

  /** Create a webhook integration. Dispatcharr validates the url is present. */
  async createConnectIntegration(
    name: string,
    webhookUrl: string,
    headers: Record<string, string>,
  ): Promise<{ id: number }> {
    const resp = await this.request('POST', '/api/connect/integrations/', {
      name,
      type: 'webhook',
      enabled: true,
      config: { url: webhookUrl, headers },
    });
    if (!resp.ok) {
      throw new DispatcharrError(
        `POST /api/connect/integrations/ -> ${resp.status}: ${await responseDetail(resp)}`,
      );
    }
    const body = (await resp.json()) as { id?: number };
    if (typeof body.id !== 'number') throw new DispatcharrError('created integration had no id');
    return { id: body.id };
  }

  /** Rewrite a webhook integration's URL, headers and enabled flag. */
  async updateConnectIntegration(
    id: number,
    patch: { webhookUrl?: string; headers?: Record<string, string>; enabled?: boolean },
  ): Promise<void> {
    const existing = await this.getJson<{ config?: Record<string, unknown> }>(
      `/api/connect/integrations/${id}/`,
    );
    const config = { ...(existing.config ?? {}) };
    if (patch.webhookUrl !== undefined) config.url = patch.webhookUrl;
    if (patch.headers !== undefined) config.headers = patch.headers;
    const body: Record<string, unknown> = { config };
    if (patch.enabled !== undefined) body.enabled = patch.enabled;
    const resp = await this.request('PATCH', `/api/connect/integrations/${id}/`, body);
    if (!resp.ok) {
      throw new DispatcharrError(
        `PATCH /api/connect/integrations/${id}/ -> ${resp.status}: ${await responseDetail(resp)}`,
      );
    }
  }

  async deleteConnectIntegration(id: number): Promise<void> {
    const resp = await this.request('DELETE', `/api/connect/integrations/${id}/`);
    if (!resp.ok && resp.status !== 404) {
      throw new DispatcharrError(`DELETE /api/connect/integrations/${id}/ -> ${resp.status}`);
    }
  }

  /**
   * Replace an integration's event subscriptions.
   *
   * The endpoint is replace-all, which is what makes provisioning idempotent:
   * the same PUT sent twice lands on the same subscription set, and a
   * subscription an operator disabled by hand is re-enabled by it -- a state
   * Podium cannot see and they asked for this exact event by turning the
   * setting on, so re-enabling is the honest reading.
   */
  async setConnectSubscriptions(integrationId: number, events: string[]): Promise<void> {
    const resp = await this.request(
      'PUT',
      `/api/connect/integrations/${integrationId}/subscriptions/set/`,
      events.map((event) => ({ event, enabled: true })),
    );
    if (!resp.ok) {
      throw new DispatcharrError(
        `PUT /api/connect/integrations/${integrationId}/subscriptions/set/ -> ${resp.status}: ${await responseDetail(resp)}`,
      );
    }
  }
}
