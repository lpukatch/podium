/**
 * Settings that can be changed without redeploying.
 *
 * Environment variables seed these; a stored value wins. That ordering is what
 * makes both worlds work: an install configured entirely by environment keeps
 * behaving exactly as before, and a change made in the UI actually takes
 * effect rather than being silently overridden on the next boot.
 *
 * Nearly everything the worker reads per pass is exposed here, so the whole
 * runtime shape of Podium is editable from the settings page; seeding from the
 * environment is what keeps a compose-configured install working untouched.
 * What stays environment-only decides where data lives (PODIUM_DATA_DIR,
 * PODIUM_RULES) or how the processes come up -- moving the database out from
 * under a running process is not a settings change.
 */

import { baseUrlProblem, normaliseBaseUrl } from './base-url';
import { CONFIG_DEFAULTS } from './config';
import { webhookUrlProblem } from './notify';
import type { RequireClause } from './setting-requirements';
import type { Store } from './store';

export type { RequireClause } from './setting-requirements';
// The dependency checks live in a leaf module so the settings form can use
// them without importing this file's server-side config machinery with them.
export { clampNote, unsatisfiedRequires } from './setting-requirements';

export type FieldKind = 'string' | 'secret' | 'boolean' | 'number';

export interface FieldSpec {
  key: string;
  kind: FieldKind;
  label: string;
  /** One sentence: what the setting does. Always shown. */
  help: string;
  /**
   * The why and the edge cases, behind a "More" disclosure. Kept rather than
   * cut: most of it records a failure somebody hit, and it is what stops the
   * next person hitting it -- but a 70-word paragraph under every checkbox made
   * the page unreadable for the question it is usually opened for.
   */
  more?: string;
  /** Grouping for the settings page. */
  section: 'dispatcharr' | 'behaviour' | 'probing' | 'quality' | 'teamarr';
  /**
   * Which named group of the settings page this renders in, by `GroupSpec` id.
   *
   * Carried on the field rather than kept as a side list in the form: the form
   * used to hand-write its own taxonomy of keys, and the first field added
   * without it silently fell into "Other settings". A field with no group here
   * is a bug -- see the group integrity test.
   */
  group: string;
  /**
   * Other fields that must *all* hold for this one to have any effect.
   *
   * Shown in the form as a note rather than an error: the value itself is fine
   * to store, it is just that nothing reads it while the dependency is unmet.
   */
  requiresAll?: RequireClause[];
  /** As requiresAll, but satisfied when any one clause holds. */
  requiresAny?: RequireClause[];
  /**
   * The code bounds this value against another field rather than erroring --
   * a lifetime capped by another, a back-off floored by the wait it backs off
   * from. Saving the out-of-bounds value is allowed; the form notes what will
   * actually take effect.
   */
  clampedBy?: { key: string; direction: 'max' | 'min' };
  /**
   * Stored units per displayed unit.
   *
   * The environment variables are milliseconds because that is what the code
   * does arithmetic in, but nobody thinks about a freshness target in
   * milliseconds. The form shows minutes and this converts on the way in and
   * out, so an install configured by environment keeps its existing value and
   * the field stays readable.
   */
  scale?: number;
  /** Bounds in *displayed* units. Keeps a typo from stalling every pass. */
  min?: number;
  max?: number;
  /**
   * Whole numbers only. For a field counting *events* rather than measuring a
   * quantity -- "after 3 checks" is a real instruction and "after 0.5 checks"
   * is not, and a fraction that floors to zero on the way in is how a
   * threshold turns into "remove on the first one".
   */
  int?: boolean;
}

/**
 * A named block of the settings page, rendered under its section heading.
 *
 * `advanced` groups are real knobs that are rarely revisited once set, so the
 * form starts them collapsed -- the page opens showing the decisions a new
 * install actually makes, not every dial it will ever turn.
 */
export interface GroupSpec {
  id: string;
  /** Which page section the group renders under. */
  section: FieldSpec['section'];
  title: string;
  /** One sentence under the group heading. */
  description: string;
  /** Rendered collapsed by default. */
  advanced?: boolean;
}

/** Displayed units from stored units. */
function toDisplay(raw: string, field: FieldSpec): string {
  if (field.kind === 'boolean' && raw !== '') {
    return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase()) ? 'true' : 'false';
  }
  if (!field.scale || raw === '') return raw;
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  return String(Math.round((n / field.scale) * 1000) / 1000);
}

/** The schema default for a field, in displayed units. */
function defaultFor(field: FieldSpec): string {
  const value = (CONFIG_DEFAULTS as Record<string, unknown>)[field.key];
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return toDisplay(String(value), field);
}

/**
 * The settings page, top to bottom, by group.
 *
 * Fields render in `FIELDS` order within their group; groups render in this
 * order within their section.
 */
export const GROUPS: GroupSpec[] = [
  {
    id: 'server',
    section: 'dispatcharr',
    title: 'Server',
    description: 'The address Podium uses to reach Dispatcharr.',
  },
  {
    id: 'signin',
    section: 'dispatcharr',
    title: 'Signing in',
    description: 'An API key, or a username and password.',
  },
  {
    id: 'channel-changes',
    section: 'behaviour',
    title: 'Changes to channels',
    description:
      'Choose when Podium adds, reorders, or removes streams. Use Dry run to preview those changes.',
  },
  {
    id: 'publishing',
    section: 'behaviour',
    title: 'Publishing measurements',
    description: 'Share check results with Dispatcharr and Prometheus.',
  },
  {
    id: 'notifications',
    section: 'behaviour',
    title: 'Webhook notifications',
    description:
      'Send a JSON message when Podium changes a channel, finds no playable streams, or cannot finish a run.',
  },
  {
    id: 'watching',
    section: 'behaviour',
    title: 'While someone is watching',
    description: 'Limit stream checks while someone is watching.',
  },
  {
    id: 'timing',
    section: 'behaviour',
    title: 'Check schedule and saved results',
    description: 'Set how often Podium checks streams and how long it uses each result.',
    advanced: true,
  },
  {
    id: 'diagnostics',
    section: 'behaviour',
    title: 'Diagnostics',
    description: 'Add check details to the container log.',
  },
  {
    id: 'quick-checks',
    section: 'probing',
    title: 'Quick checks',
    description: 'Set how quick checks run and what counts as a healthy stream.',
  },
  {
    id: 'connect-events',
    section: 'probing',
    title: 'Live stream events',
    description: 'Receive stream switches and failures from Dispatcharr as they happen.',
  },
  {
    id: 'stability-soak',
    section: 'probing',
    title: 'Stability and long checks',
    description: 'Find problems that show up after a stream starts playing.',
    advanced: true,
  },
  {
    id: 'connect-method',
    section: 'probing',
    title: 'Connecting to streams',
    description: 'Choose how Podium connects to providers and which user agent it sends.',
    advanced: true,
  },
  {
    id: 'learn-scope',
    section: 'quality',
    title: 'Which results to learn from',
    description:
      'Choose which check results Podium uses to make quality rules. Podium keeps results you exclude.',
  },
  {
    id: 'teamarr-push',
    section: 'teamarr',
    title: 'Sending rules to Teamarr',
    description: 'Set the Teamarr address and how often Podium sends rules.',
  },
  {
    id: 'teamarr-guards',
    section: 'teamarr',
    title: 'Requirements for sending rules',
    description: 'Set how much data Podium needs before it sends rules to Teamarr.',
    advanced: true,
  },
];

export const FIELDS: FieldSpec[] = [
  {
    key: 'DISPATCHARR_URL',
    kind: 'string',
    label: 'Dispatcharr URL',
    help: 'The base URL of your Dispatcharr server, for example http://dispatcharr:9191.',
    more: 'If both apps run in the same cluster, use the internal service address instead of routing through an Ingress.',
    section: 'dispatcharr',
    group: 'server',
  },
  {
    key: 'DISPATCHARR_API_KEY',
    kind: 'secret',
    label: 'API key',
    help: 'Recommended way to sign in. Leave username and password empty if you use a key.',
    section: 'dispatcharr',
    group: 'signin',
  },
  {
    key: 'DISPATCHARR_USERNAME',
    kind: 'string',
    label: 'Username',
    help: 'Use with a password instead of an API key.',
    section: 'dispatcharr',
    group: 'signin',
  },
  {
    key: 'DISPATCHARR_PASSWORD',
    kind: 'secret',
    label: 'Password',
    help: 'Used with the username to sign in to Dispatcharr.',
    section: 'dispatcharr',
    group: 'signin',
  },
  {
    key: 'PODIUM_DRY_RUN',
    kind: 'boolean',
    label: 'Dry run',
    help: 'Check and rank streams without changing their order in Dispatcharr. Dry run is on by default. Reordering cannot be undone.',
    section: 'behaviour',
    group: 'channel-changes',
  },
  {
    key: 'PODIUM_AUTO_ASSIGN',
    kind: 'boolean',
    label: 'Assign matched streams',
    help: 'Add healthy streams that match a channel rule. If this is off, Podium only ranks streams already assigned.',
    more: 'Podium can add matches from new providers up to the limit below. This setting does not remove streams. A broad alias can match the wrong streams. Check the channel in Dry run first. The log lists the streams Podium plans to add.',
    section: 'behaviour',
    group: 'channel-changes',
  },
  {
    key: 'PODIUM_AUTO_ASSIGN_MAX',
    kind: 'number',
    label: 'Most streams to assign per channel',
    help: 'Limit the number of matching streams per channel, including streams already assigned. Enter 0 for no limit.',
    more: 'Lowering this limit does not remove streams already assigned to a channel.',
    section: 'behaviour',
    group: 'channel-changes',
    min: 0,
    max: 100,
    int: true,
    requiresAll: [{ key: 'PODIUM_AUTO_ASSIGN', state: 'on' }],
  },
  {
    key: 'PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER',
    kind: 'number',
    label: 'Most streams to assign per provider',
    help: 'Limit the number of matching streams from each provider on a channel. Enter 0 for no per-provider limit.',
    more: 'A provider is a Dispatcharr M3U account. If you add the same service as two accounts, Podium counts them separately. Only healthy streams count toward this limit. The channel limit still applies.',
    section: 'behaviour',
    group: 'channel-changes',
    min: 0,
    max: 100,
    int: true,
    requiresAll: [{ key: 'PODIUM_AUTO_ASSIGN', state: 'on' }],
  },
  {
    key: 'PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER',
    kind: 'boolean',
    label: 'Prune streams over the per-provider cap',
    help: 'Remove the lowest-ranked healthy streams above the per-provider limit. If this is off, the limit only applies to new additions.',
    more: 'Podium does not take a provider below its limit. This setting does not remove dead streams or streams below the bitrate minimum. Streams can return when a slot opens. Unassigning cannot be undone.',
    section: 'behaviour',
    group: 'channel-changes',
    requiresAll: [
      { key: 'PODIUM_AUTO_ASSIGN', state: 'on' },
      { key: 'PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER', state: 'gt0' },
    ],
  },
  {
    key: 'PODIUM_REMOVE_UNMATCHED',
    kind: 'boolean',
    label: 'Remove unmatched streams',
    help: 'Unassign streams that match no channel rule. Off keeps them, ranked last. Unassigning cannot be undone.',
    more: 'A stream Dispatcharr has marked stale is never removed however long it stays that way — during a provider outage its whole catalogue goes stale, and unassigning it would survive the outage even though the streams come back.',
    section: 'behaviour',
    group: 'channel-changes',
  },
  {
    key: 'PODIUM_REMOVE_UNMATCHED_AFTER_MS',
    kind: 'number',
    label: 'Wait before removing an unmatched stream (hours)',
    help: 'How long a stream must remain unmatched before it can be unassigned. 0 means immediately. Requires the setting above.',
    more: 'The clock restarts the moment a rule claims it again, so a stream that looks unclaimed for one pass — a rule saved mid-edit, a provider group renamed upstream, a catalogue fetch that came back short — is never removed on the strength of it. 0 is how earlier versions behaved. Checking a channel by hand and ticking the drop box ignores this.',
    section: 'behaviour',
    group: 'channel-changes',
    scale: 3_600_000,
    min: 0,
    max: 720,
    requiresAll: [{ key: 'PODIUM_REMOVE_UNMATCHED', state: 'on' }],
  },
  {
    key: 'PODIUM_REMOVE_DEAD_AFTER_CHECKS',
    kind: 'number',
    label: 'Remove a dead stream after this many checks',
    help: 'Unassign a stream after this many consecutive dead results. 0 turns this off. Unassigning cannot be undone.',
    more: 'Checks, not hours: a dead stream is re-checked after 3h, then 6, 12 and 24, so 5 checks is about two days. Any live verdict resets the count, and a stream that is merely black-screened or under the bitrate floor is live — it sinks, but is never removed. A provider whose catalogue has mostly gone dead is left alone entirely, so an outage cannot strip its streams off every channel.',
    section: 'behaviour',
    group: 'channel-changes',
    min: 0,
    max: 100,
    int: true,
  },
  {
    key: 'PODIUM_DEMOTE_CONTENT_FAULTS',
    kind: 'boolean',
    label: 'Demote confirmed video faults',
    help: 'Prefer a playable backup on Podium-managed channels when independent checks confirm a video loop or freeze. Off by default.',
    section: 'behaviour',
    group: 'channel-changes',
  },
  {
    key: 'PODIUM_WRITE_STATS',
    kind: 'boolean',
    label: 'Publish stats to Dispatcharr',
    help: "Write check results into each stream's stream_stats field.",
    section: 'behaviour',
    group: 'publishing',
  },
  {
    key: 'PODIUM_PUBLISH_CONTENT_STATS',
    kind: 'boolean',
    label: 'Publish advisory content evidence',
    help: 'Share recent confirmed or clear video evidence with Dispatcharr. This does not change stream order.',
    requiresAll: [{ key: 'PODIUM_WRITE_STATS', state: 'on' }],
    section: 'behaviour',
    group: 'publishing',
  },
  {
    key: 'PODIUM_METRICS_CHANNELS',
    kind: 'boolean',
    label: 'Per-channel metrics',
    help: 'Expose one metrics series per managed channel on /api/metrics. Off keeps the export small.',
    more: 'Each channel adds a series to the Prometheus export, so a 449-channel install means 449 more series on every scraper grab. The per-provider and per-state totals stay on either way; this is the raw per-channel detail underneath them.',
    section: 'behaviour',
    group: 'publishing',
  },
  {
    key: 'PODIUM_PAUSE_WHEN_WATCHING',
    kind: 'boolean',
    label: 'Pause while anyone is watching',
    help: 'Stop all checks while someone is watching, so checks do not use their provider connections.',
    section: 'behaviour',
    group: 'watching',
  },
  {
    key: 'PODIUM_MIN_FREE_SLOTS',
    kind: 'number',
    label: 'Connections to keep free on the viewer’s provider',
    help: 'While someone is watching, checks leave this many of that provider’s connections untouched -- a courtesy for a second person tuning in.',
    more: 'The reserve only asks something of providers carrying a viewer, and of all of them only when Podium cannot tell which provider the viewer is on. It applies whenever checks run during viewing at all -- the pause above, or the yield settings below. The watched provider has a separate, larger reserve for the checking it may do.',
    section: 'behaviour',
    group: 'watching',
    int: true,
    min: 0,
    max: 20,
  },
  {
    key: 'PODIUM_PROBE_IDLE_PROVIDERS',
    kind: 'boolean',
    label: 'Keep probing providers nobody is watching',
    help: 'While someone is watching, keep checking providers they are not using. Requires the pause setting above.',
    more: 'If Podium cannot tell which provider a viewer is on, it still pauses everything. Costs a full catalogue fetch on each pass while someone is watching. Does nothing unless the pause above is on.',
    section: 'behaviour',
    group: 'watching',
    requiresAll: [{ key: 'PODIUM_PAUSE_WHEN_WATCHING', state: 'on' }],
  },
  {
    key: 'PODIUM_PROBE_WATCHED_PROVIDER',
    kind: 'boolean',
    label: 'Also check the provider being watched',
    help: 'Also check the provider in use if it has spare connections beyond the reserve below.',
    more: 'Meant for a provider with several connections — the one sorted top is usually both the best and the one being watched, so yielding it whole costs ranking exactly where it matters. An account with nothing spare, a single-connection one above all, still yields. Does nothing unless the setting above is on.',
    section: 'behaviour',
    group: 'watching',
    requiresAll: [{ key: 'PODIUM_PROBE_IDLE_PROVIDERS', state: 'on' }],
  },
  {
    key: 'PODIUM_WATCHED_FREE_SLOTS',
    kind: 'number',
    label: 'Connections to keep free on the watched provider',
    help: 'Extra connections reserved for viewers, in addition to those already in use.',
    more: 'Two, not one: changing channel needs a slot for the new stream before the provider releases the old one, and a provider may hold a dead connection open for another half minute. Podium only knows the cap Dispatcharr was told about — another app on the same credentials is invisible to it, so raise this if anything else uses the account.',
    section: 'behaviour',
    group: 'watching',
    min: 0,
    max: 20,
    int: true,
    requiresAll: [{ key: 'PODIUM_PROBE_WATCHED_PROVIDER', state: 'on' }],
  },
  {
    key: 'PODIUM_MAX_AGE_MS',
    kind: 'number',
    label: 'Freshness target (minutes)',
    help: 'Aim to check every channel within this many minutes. 1440 is one day.',
    more: 'Podium adjusts how many streams it checks each run to meet this target.',
    section: 'behaviour',
    group: 'timing',
    scale: 60_000,
    min: 5,
    max: 43_200,
  },
  {
    key: 'PODIUM_TICK_MS',
    kind: 'number',
    label: 'Check interval (minutes)',
    help: 'How often Podium looks for work to do. Each pass checks only what is needed to meet the freshness target.',
    section: 'behaviour',
    group: 'timing',
    scale: 60_000,
    min: 1,
    max: 1_440,
  },
  {
    key: 'PODIUM_IDLE_MAX_MS',
    kind: 'number',
    label: 'Idle back-off (minutes)',
    help: 'Longest Podium waits when nothing needs checking. Shorter waits notice newly added streams sooner.',
    section: 'behaviour',
    group: 'timing',
    scale: 60_000,
    min: 1,
    max: 1_440,
  },
  {
    key: 'PODIUM_EPG_TTL_MS',
    kind: 'number',
    label: 'EPG grid cache (minutes)',
    help: 'How long to reuse the programme guide before fetching it again. 0 turns caching off.',
    more: 'Podium still calculates what is airing now on every pass. An hour or two is usually fine unless the guide only lists a short window ahead.',
    section: 'behaviour',
    group: 'timing',
    scale: 60_000,
    min: 0,
    max: 1_440,
  },
  {
    key: 'PODIUM_LIVE_TTL_MS',
    kind: 'number',
    label: 'Live verdict lifetime (minutes)',
    help: 'How long a working stream stays trusted before another check. The main control for check frequency.',
    section: 'behaviour',
    group: 'timing',
    scale: 60_000,
    min: 5,
    max: 43_200,
  },
  {
    key: 'PODIUM_DEAD_TTL_MS',
    kind: 'number',
    label: 'Dead verdict lifetime (minutes)',
    help: 'How soon to recheck a stream after its first failed check.',
    section: 'behaviour',
    group: 'timing',
    scale: 60_000,
    min: 5,
    max: 43_200,
  },
  {
    key: 'PODIUM_DEAD_TTL_MAX_MS',
    kind: 'number',
    label: 'Dead verdict lifetime, backed off (minutes)',
    help: 'Longest wait between checks of a stream that keeps failing. Match the first-failure wait to turn back-off off.',
    section: 'behaviour',
    group: 'timing',
    scale: 60_000,
    min: 5,
    max: 43_200,
    clampedBy: { key: 'PODIUM_DEAD_TTL_MS', direction: 'min' },
  },
  {
    key: 'PODIUM_UNKNOWN_BITRATE_TTL_MS',
    kind: 'number',
    label: 'Unmeasured verdict lifetime (minutes)',
    help: 'How soon to recheck a working stream with no bitrate reading. 0 uses the usual expiry time.',
    more: 'Ranking puts these behind every stream it has real data for, so a short lifetime stops a possibly-good stream sitting at the bottom of its channel all day. Never longer than the live lifetime.',
    section: 'behaviour',
    group: 'timing',
    scale: 60_000,
    min: 0,
    max: 43_200,
    clampedBy: { key: 'PODIUM_LIVE_TTL_MS', direction: 'max' },
  },
  {
    key: 'PODIUM_MAX_SLICE',
    kind: 'number',
    label: 'Max streams per pass',
    help: 'Maximum streams checked in one pass, even when Podium is behind its freshness target.',
    section: 'behaviour',
    group: 'timing',
    min: 1,
    max: 10_000,
    int: true,
  },
  {
    key: 'PODIUM_DEBUG',
    kind: 'boolean',
    label: 'Debug logging',
    help: 'Log detailed check results and diagnostics to the container log.',
    more: 'When enabled, every check attempt (successful and failed) is logged with resolution, bitrate and timing detail, and a failed check also logs the last lines of the checker’s error output with connection URLs and credentials removed. Can also be set via the PODIUM_DEBUG or DEBUG environment variables — but once a value is saved here, the saved one wins and the environment is ignored.',
    section: 'behaviour',
    group: 'diagnostics',
  },
  {
    key: 'PODIUM_MAX_CONCURRENT_PROBES',
    kind: 'number',
    label: 'Max checks at once',
    help: 'Maximum checks running at once across all providers. 0 means no overall limit.',
    more: 'Provider limits protect accounts; this limit protects the machine. Each active check runs ffprobe and ffmpeg.',
    section: 'probing',
    group: 'quick-checks',
    min: 0,
    max: 64,
    int: true,
  },
  {
    key: 'PODIUM_ANALYZE_SECONDS',
    kind: 'number',
    label: 'Analyze seconds',
    help: 'How many seconds of stream data ffprobe examines to detect codecs and resolution.',
    more: 'Six seconds is usually enough to reliably determine streams and frame rates. Below about three seconds, healthy streams may be marked dead. Total wall-clock budget is bounded by Check timeout above.',
    section: 'probing',
    group: 'quick-checks',
    min: 1,
    max: 60,
  },
  {
    key: 'PODIUM_PROBE_TIMEOUT_MS',
    kind: 'number',
    label: 'Check timeout (seconds)',
    help: 'How long one check may run before it is called dead. The clock covers connecting, analysing and the bitrate sample together.',
    more: 'A timeout is a dead verdict, and a dead verdict is what sends a stream to the slower recheck clock -- so a tight timeout does not just slow ranking, it benches streams that are merely slow to start. Raise it on 4K-heavy line-ups and slow providers, where the first bytes alone can take seconds.',
    section: 'probing',
    group: 'quick-checks',
    scale: 1_000,
    min: 5,
    max: 120,
  },
  {
    key: 'PODIUM_MEASURE_BITRATE',
    kind: 'boolean',
    label: 'Measure bitrate',
    help: 'Sample each stream to read its bitrate. Live streams rarely declare one, and ranking uses the reading.',
    more: 'Without it, streams are ranked on declared resolution and whatever bitrate the provider claims, and the bitrate floor below has nothing to bite on. The sample is the extra ffmpeg run inside every check, so turning it off makes checks cheaper and blinder at once. Black-screen detection shares the same sample, so the sample stays while that is on.',
    section: 'probing',
    group: 'quick-checks',
  },
  {
    key: 'PODIUM_MEASURE_SECONDS',
    kind: 'number',
    label: 'Sample length (seconds)',
    help: 'How long the bitrate sample runs -- the same window black-screen detection watches.',
    more: 'One sample serves both, so one knob sets both. Five seconds reads a bitrate fine; black detection wants a window long enough that a stream caught mid-slate does not fill all of it, which is what the black ratio below judges. Only read while measuring or black detection is on.',
    section: 'probing',
    group: 'quick-checks',
    int: true,
    min: 1,
    max: 60,
    requiresAny: [
      { key: 'PODIUM_MEASURE_BITRATE', state: 'on' },
      { key: 'PODIUM_DETECT_BLACK', state: 'on' },
    ],
  },
  {
    key: 'PODIUM_MIN_BITRATE_KBPS',
    kind: 'number',
    label: 'Minimum bitrate (kbps)',
    help: 'Treat a stream below this bitrate as unusable, even if it is still playing.',
    section: 'probing',
    group: 'quick-checks',
    min: 0,
    max: 100_000,
    int: true,
  },
  {
    key: 'PODIUM_DETECT_BLACK',
    kind: 'boolean',
    label: 'Detect black screens',
    help: 'Flag streams that play a black screen or slate instead of video.',
    section: 'probing',
    group: 'quick-checks',
  },
  {
    key: 'PODIUM_BLACK_RATIO',
    kind: 'number',
    label: 'Black ratio',
    help: 'Share of the sample that must be black for a stream to be flagged. 0.8 means four fifths.',
    more: 'The room for doubt: broadcast slates and between-programme gaps are black for a few seconds, so a stream sampled mid-break otherwise looks dead. Lower it and more streams get flagged, including ones that were merely sampled during a gap.',
    section: 'probing',
    group: 'quick-checks',
    min: 0,
    max: 1,
    requiresAll: [{ key: 'PODIUM_DETECT_BLACK', state: 'on' }],
  },
  {
    key: 'PODIUM_LANE_STAGGER_MS',
    kind: 'number',
    label: 'Lane stagger (seconds)',
    help: 'Delay between starting each parallel check, so the provider does not see every connection open at once. 0 starts them together.',
    more: 'Most providers accept a burst. One that closes connections when several open in the same instant -- some police connects per second rather than slots -- wants a second or two here. Quick checks and long checks stagger on the same setting.',
    section: 'probing',
    group: 'quick-checks',
    scale: 1_000,
    min: 0,
    max: 60,
  },
  {
    key: 'PODIUM_STABILITY',
    kind: 'boolean',
    label: 'Record stream playback time',
    help: 'Record how long each stream plays before it fails or switches over.',
    more: 'This helps catch streams that pass a quick check but fail during viewing. Podium polls Dispatcharr every few seconds and saves a result when playback ends. The Stability weight on the Ranking page controls whether these results affect stream order. It starts at zero on existing installs. Keep recording on to build up results before raising that weight.',
    section: 'probing',
    group: 'stability-soak',
  },
  {
    key: 'PODIUM_STABILITY_POLL_MS',
    kind: 'number',
    label: 'Session sample interval (seconds)',
    help: 'How often to check live playback sessions. Very short failures may be missed between samples.',
    more: 'A resolution, not a load setting. The failure worth catching runs in tens of seconds, so sampling much slower than ten misses the legs it is meant to measure, and sampling much faster buys precision on a figure that is reported per hour. Takes effect the next time the worker takes its lock.',
    section: 'probing',
    group: 'stability-soak',
    scale: 1_000,
    min: 1,
    max: 300,
    requiresAll: [{ key: 'PODIUM_STABILITY', state: 'on' }],
  },
  {
    key: 'PODIUM_CONNECT_EVENTS',
    kind: 'boolean',
    label: "Use Dispatcharr's live stream events",
    help: 'Use Dispatcharr events to tell when streams switch or fail.',
    more: 'Use a Dispatcharr version that includes stream IDs in Connect events. Set the Podium address below and turn on playback recording. Podium uses events to time switches, tell manual switches from failures, and identify which stream failed. It still uses playback samples to measure how long the stream played.',
    section: 'probing',
    group: 'connect-events',
    requiresAll: [
      { key: 'PODIUM_CONNECT_URL', state: 'set' },
      { key: 'PODIUM_STABILITY', state: 'on' },
    ],
  },
  {
    key: 'PODIUM_CONNECT_URL',
    kind: 'string',
    label: 'Podium address for Dispatcharr to call',
    help: 'The base URL Dispatcharr reaches this install at, e.g. “http://podium:3456”. Empty turns the events off.',
    more: 'Podium subscribes itself — two webhooks under this address, one for stream switches and one for a channel giving up on a stream — and repairs that subscription whenever it drifts. The address must be one Dispatcharr can resolve; inside Kubernetes that is usually the service DNS or a pod address, not the name you type into a browser.',
    section: 'probing',
    group: 'connect-events',
  },
  {
    key: 'PODIUM_SOAK_WINDOW',
    kind: 'string',
    label: 'Soak during these hours',
    help: 'Enter a time range, for example “03:00-06:00”. Leave it blank to turn off the automatic sweep.',
    more: 'A soak keeps one stream open for several minutes. Automatic soaks stop when someone starts watching. If you request a soak, it runs when a connection is free, outside these hours too.',
    section: 'probing',
    group: 'stability-soak',
  },
  {
    key: 'PODIUM_SOAK_EVENT_CHECKS',
    kind: 'boolean',
    label: 'Check live events outside soak hours',
    help: 'Allow one automatic four-minute video check per pass shortly after a live event starts. Checks still need spare provider capacity.',
    section: 'probing',
    group: 'stability-soak',
  },
  {
    key: 'PODIUM_SOAK_SECONDS',
    kind: 'number',
    label: 'Soak length (seconds)',
    help: 'How long each soak keeps a stream open.',
    more: 'The default is three minutes. Shorter soaks can miss streams that drop after tens of seconds.',
    section: 'probing',
    group: 'stability-soak',
    int: true,
    min: 10,
    max: 900,
  },
  {
    key: 'PODIUM_SOAK_AUDIO_EXEMPT_GROUP_IDS',
    kind: 'string',
    label: 'Skip soak audio analysis for groups',
    help: 'Comma-separated Dispatcharr group IDs where silence is expected. A stream shared with another group is still checked.',
    section: 'probing',
    group: 'stability-soak',
  },
  {
    key: 'PODIUM_SOAK_MAX_PER_CHANNEL',
    kind: 'number',
    label: 'Soak the top N streams per channel',
    help: 'How many top-ranked streams per channel the automatic sweep checks. 0 checks all matched streams.',
    more: 'The sweep gives the primary a full-length soak and screens backups for up to 45 seconds. It records screening drops in the stability ledger. A clean screening appears in the results but does not earn stability credit for ranking.',
    section: 'probing',
    group: 'stability-soak',
    int: true,
    min: 0,
    max: 50,
    requiresAll: [{ key: 'PODIUM_SOAK_WINDOW', state: 'set' }],
  },
  {
    key: 'PODIUM_SOAK_MAX_AGE_MS',
    kind: 'number',
    label: 'Re-soak after (days)',
    help: 'Skip streams that passed a long check within this many days, in the automatic sweep.',
    more: 'Defaults to the fortnight the ledger remembers, so the sweep re-measures a stream as its evidence is about to age out rather than churning through whatever happens to be oldest.',
    section: 'probing',
    group: 'stability-soak',
    scale: 86_400_000,
    min: 1,
    max: 365,
    requiresAll: [{ key: 'PODIUM_SOAK_WINDOW', state: 'set' }],
  },
  {
    key: 'PODIUM_SOAK_COOLDOWN_MS',
    kind: 'number',
    label: 'Rest between soak connections (seconds)',
    help: 'Pause between long-check connections so providers can release the previous slot.',
    more: 'Many providers keep a closed connection counted for a few seconds. Open the next one too soon and the provider sees one connection too many and closes another soak — which reconnects, and the account churns. Ten seconds clears that comfortably. Raise it if soaks on one account keep being cut off.',
    section: 'probing',
    group: 'stability-soak',
    scale: 1_000,
    min: 0,
    max: 120,
  },
  {
    key: 'PODIUM_SOAK_SPARE_SLOTS',
    kind: 'number',
    label: 'Connections a soak leaves free',
    help: 'Provider connections reserved for viewers while long checks run.',
    more: 'An account with five connections soaks four at a time at the default of one. A single-connection account still soaks one at a time. 0 runs soaks at the full limit, which is fastest and the most likely to have the provider start closing connections.',
    section: 'probing',
    group: 'stability-soak',
    int: true,
    min: 0,
    max: 10,
  },
  {
    key: 'PODIUM_PROBE_VIA_DISPATCHARR',
    kind: 'boolean',
    label: 'Check through Dispatcharr',
    help: 'Check the playback path viewers use in Dispatcharr instead of the provider URL.',
    more: 'This measures the proxy mode, account user agent and any transcode a viewer receives. It makes each check a real Dispatcharr client and consumes a provider slot while it runs, so leave it off unless that playback path is what you need to rank.',
    section: 'probing',
    group: 'connect-method',
  },
  {
    key: 'PODIUM_DIRECT_PROFILE_USER_AGENT',
    kind: 'boolean',
    label: 'Use stream profile user agent for direct checks',
    help: 'Use the Dispatcharr stream profile’s user agent for direct provider checks.',
    more: 'This mirrors request identity only. It does not run the profile command, proxy mode or any transcode; use proxy checks when those are what you need to measure.',
    section: 'probing',
    group: 'connect-method',
  },
  {
    key: 'PODIUM_SOAK_VIA_DISPATCHARR',
    kind: 'boolean',
    label: 'Soak through Dispatcharr',
    help: 'Run long checks through Dispatcharr instead of connecting directly to the provider.',
    more: 'This uses the stream profile, proxy mode, account user agent and any transcode a viewer receives. It is off by default to preserve direct soak behaviour. Like proxy checks, it becomes a real Dispatcharr client and consumes a provider slot for the full soak.',
    section: 'probing',
    group: 'connect-method',
  },
  {
    key: 'PODIUM_PROBE_CLIENT_USER_AGENT',
    kind: 'string',
    label: 'Dispatcharr check user agent',
    help: 'User agent for checks through Dispatcharr, so Podium can tell them apart from viewers.',
    section: 'probing',
    group: 'connect-method',
    requiresAny: [
      { key: 'PODIUM_PROBE_VIA_DISPATCHARR', state: 'on' },
      { key: 'PODIUM_SOAK_VIA_DISPATCHARR', state: 'on' },
    ],
  },
  {
    key: 'PODIUM_USER_AGENT',
    kind: 'string',
    label: 'Direct check user agent',
    help: 'The user agent direct checks present to the provider. Some providers only serve real streams to a client they recognise.',
    more: 'The default borrows VLC’s, which most providers accept -- a mismatch can look exactly like a dead stream, so this is the first thing to try when every direct check fails. With “use the stream profile’s user agent for direct checks” on, that agent replaces this one.',
    section: 'probing',
    group: 'connect-method',
  },
  {
    key: 'PODIUM_QUALITY_EVENT_ONLY',
    kind: 'boolean',
    label: 'Learn only from event channels',
    help: 'Use only channels in groups set to After kickoff or Assigned when learning quality rules.',
    more: 'On by default, because the exported rules are evaluated at kickoff and a catalogue is mostly VOD and filler. Samples taken before this setting existed carry no policy and show as unrecorded until the patterns below claim them.',
    section: 'quality',
    group: 'learn-scope',
  },
  {
    key: 'PODIUM_QUALITY_INCLUDE_GROUPS',
    kind: 'string',
    label: 'Always learn from groups matching',
    help: 'Always include matching provider or channel groups. Use comma-separated patterns, e.g. “*SPORT*, *PPV*”.',
    more: 'Admits a group whatever its policy says, and it is the only setting that reaches backwards: naming the groups your existing history came from puts those samples in scope immediately.',
    section: 'quality',
    group: 'learn-scope',
  },
  {
    key: 'PODIUM_QUALITY_EXCLUDE_GROUPS',
    kind: 'string',
    label: 'Never learn from groups matching',
    help: 'Exclude matching provider or channel groups, even if included above. Use comma-separated patterns, e.g. “*VOD*, *MOVIE*”.',
    more: 'Excluded results are kept. Changing the patterns later can bring them back into scope.',
    section: 'quality',
    group: 'learn-scope',
  },
  {
    key: 'PODIUM_QUALITY_MIN_SAMPLES',
    kind: 'number',
    label: 'Minimum samples for a rule',
    help: 'Podium needs this many results for a stream name before it creates a quality rule for it.',
    more: 'Names with too few results still appear dimmed on the Quality tab. Rule previews and scheduled sends use the same minimum.',
    section: 'quality',
    group: 'learn-scope',
    min: 1,
    max: 100_000,
    int: true,
  },
  {
    key: 'PODIUM_QUALITY_POINTS_PER_MBPS',
    kind: 'number',
    label: 'Points per Mbps of bitrate',
    help: 'How much a measured Mbps above the median is worth in a pushed rule, and how much a Mbps below costs. 0 drops the account, group and name priors, leaving the measured bitrate ladder on its own.',
    more: 'Only the ratio against your own rules matters; raise it if yours use larger numbers. Generated account, group and name rules are capped at ±15 so they cannot outrank a direct measurement of the stream. The ladder is centred on your median, so a stream Teamarr has no stats for scores 0 and sits level with a median one. Also a Quality-tab box once, for the same reason as the sample floor above.',
    section: 'quality',
    group: 'learn-scope',
    min: 0,
    max: 10_000,
  },
  {
    key: 'PODIUM_TEAMARR_URL',
    kind: 'string',
    label: 'Teamarr URL',
    help: 'The base URL of your Teamarr server, for example http://teamarr:9195. Empty turns pushing off.',
    more: 'A plain http(s) base, with no path fragment, query or credentials in it. Use in-cluster service DNS where possible.',
    section: 'teamarr',
    group: 'teamarr-push',
  },
  {
    key: 'PODIUM_TEAMARR_SYNC',
    kind: 'boolean',
    label: 'Push on a schedule',
    help: 'Send learned rules automatically on the interval below. Off means you push manually from Quality.',
    more: 'Every push is checked first and refused if Podium cannot show that the new rules will preserve or improve the ordering.',
    section: 'teamarr',
    group: 'teamarr-push',
  },
  {
    key: 'PODIUM_TEAMARR_CONTENT_PENALTIES',
    kind: 'boolean',
    label: 'Apply temporary content penalties',
    help: 'Allow Podium to lower confirmed looping or frozen streams in Teamarr. Keep this off until production validation is approved.',
    more: 'Requires a Teamarr URL and dry run off. Podium only writes when it can verify the global scope and a playable alternative.',
    section: 'teamarr',
    group: 'teamarr-push',
  },
  {
    key: 'PODIUM_TEAMARR_LOOP_PENALTY',
    kind: 'number',
    label: 'Loop penalty (points)',
    help: 'Score change for a confirmed loop. Enter a negative number.',
    section: 'teamarr',
    group: 'teamarr-push',
    min: -100_000,
    max: -1,
    int: true,
    requiresAll: [{ key: 'PODIUM_TEAMARR_CONTENT_PENALTIES', state: 'on' }],
  },
  {
    key: 'PODIUM_TEAMARR_FREEZE_PENALTY',
    kind: 'number',
    label: 'Freeze penalty (points)',
    help: 'Score change for a confirmed freeze. Enter a negative number.',
    section: 'teamarr',
    group: 'teamarr-push',
    min: -100_000,
    max: -1,
    int: true,
    requiresAll: [{ key: 'PODIUM_TEAMARR_CONTENT_PENALTIES', state: 'on' }],
  },
  {
    key: 'PODIUM_TEAMARR_PENALTY_MINUTES',
    kind: 'number',
    label: 'Penalty lifetime (minutes)',
    help: 'Time from the last confirmed observation until a temporary rule expires.',
    section: 'teamarr',
    group: 'teamarr-push',
    min: 5,
    max: 30,
    int: true,
    requiresAll: [{ key: 'PODIUM_TEAMARR_CONTENT_PENALTIES', state: 'on' }],
  },
  {
    key: 'PODIUM_TEAMARR_SYNC_MS',
    kind: 'number',
    label: 'Push every (hours)',
    help: 'Time between automatic pushes. 24 means once a day. Requires scheduled pushes above.',
    more: 'Rule scores change slowly from day to day, so pushing more often usually achieves little.',
    section: 'teamarr',
    group: 'teamarr-push',
    scale: 3_600_000,
    min: 1,
    max: 720,
    requiresAll: [{ key: 'PODIUM_TEAMARR_SYNC', state: 'on' }],
  },
  {
    key: 'PODIUM_TEAMARR_MIN_SAMPLES',
    kind: 'number',
    label: 'Fewest samples to push from',
    help: 'Do not push until at least this many eligible results have been collected.',
    more: 'Protects a new or cleared database from producing confident-looking rules from only a few hours of data. Applies to every push, manual ones included.',
    section: 'teamarr',
    group: 'teamarr-guards',
    min: 0,
    max: 1_000_000,
    int: true,
  },
  {
    key: 'PODIUM_TEAMARR_MIN_CHANNELS',
    kind: 'number',
    label: 'Fewest channels to check against',
    help: 'Wait until old and new rules can be compared on at least this many channels before a scheduled push.',
    more: 'It retries within the hour. Only event channels currently carrying two checked streams can be compared, so the number collapses overnight and a push landing then is effectively unchecked. Installs that never reach this many are not held back.',
    section: 'teamarr',
    group: 'teamarr-guards',
    min: 0,
    max: 10_000,
    int: true,
  },
  {
    key: 'PODIUM_TEAMARR_PEAK_FRACTION',
    kind: 'number',
    label: 'Minimum share of recent channels',
    help: 'Wait until Podium can compare rules on this share of its highest channel count in the last seven days. Enter 0 to use only the fixed minimum above.',
    more: 'This applies to scheduled sends and previews. For example, enter 0.5 to wait until at least half as many channels are available to compare. If Podium sends no rules in seven days, it uses the fixed minimum above.',
    section: 'teamarr',
    group: 'teamarr-guards',
    min: 0,
    max: 1,
  },
  {
    key: 'PODIUM_WEBHOOK_URL',
    kind: 'string',
    label: 'Webhook URL',
    help: 'Send a JSON message to this address when Podium changes a channel, finds no playable streams, or a run fails. Leave it blank to turn off notifications.',
    more: 'Use any service that accepts a JSON POST, such as ntfy or Home Assistant. Podium sends the message to the exact URL you enter. Do not put sign-in details in the URL. Both servers can log it in plain text. Use “Send a test event” to try it.',
    section: 'behaviour',
    group: 'notifications',
  },
];

export const FIELD_KEYS = new Set(FIELDS.map((f) => f.key));
const SECRET_KEYS = new Set(FIELDS.filter((f) => f.kind === 'secret').map((f) => f.key));

/** Environment overlaid with stored values, stored winning. */
export function resolveEnv(
  env: Record<string, string | undefined>,
  stored: Record<string, string>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  for (const [key, value] of Object.entries(stored)) {
    // Ignore anything not on the allowlist: the settings table must not be a
    // way to set arbitrary process configuration.
    if (FIELD_KEYS.has(key)) out[key] = value;
  }
  return out;
}

export interface FieldView extends FieldSpec {
  /** Never the secret itself. In displayed units. */
  value: string;
  /** True when a secret has some value, so the UI can say so without showing it. */
  isSet: boolean;
  /** Where the effective value came from. */
  source: 'stored' | 'environment' | 'default';
  /**
   * What a blank field falls back to, in displayed units.
   *
   * Shown as the placeholder: an empty box with no hint of what it means is
   * why "what is analyze seconds actually set to?" was unanswerable from here.
   */
  defaultValue: string;
}

/**
 * The settings page's view of the world.
 *
 * Secrets are reported as set-or-not and never returned, so the API cannot be
 * used to read back a credential that was written through it.
 */
export function describeSettings(
  env: Record<string, string | undefined>,
  stored: Record<string, string>,
): FieldView[] {
  return FIELDS.map((field) => {
    const storedValue = stored[field.key];
    const envValue = env[field.key];
    const effective = storedValue ?? envValue ?? '';
    const source: FieldView['source'] =
      storedValue !== undefined ? 'stored' : envValue ? 'environment' : 'default';
    return {
      ...field,
      value: SECRET_KEYS.has(field.key) ? '' : toDisplay(effective, field),
      isSet: effective !== '',
      source,
      defaultValue: defaultFor(field),
    };
  });
}

export interface ValidationError {
  key: string;
  message: string;
}

/**
 * Validate and normalise an incoming settings patch.
 *
 * An empty string means "clear this and fall back to the environment", which is
 * how a field is handed back rather than pinned to blank.
 */
export function validateSettings(patch: Record<string, unknown>): {
  values: Record<string, string | null>;
  errors: ValidationError[];
} {
  const values: Record<string, string | null> = {};
  const errors: ValidationError[] = [];

  for (const [key, raw] of Object.entries(patch)) {
    const field = FIELDS.find((f) => f.key === key);
    if (!field) {
      errors.push({ key, message: 'not a settable field' });
      continue;
    }
    if (raw === null || raw === '') {
      values[key] = null;
      continue;
    }

    const text = String(raw).trim();
    if (field.kind === 'number') {
      const n = Number(text);
      if (!Number.isFinite(n) || n < 0) {
        errors.push({ key, message: 'must be a non-negative number' });
        continue;
      }
      // Bounds are in displayed units, so they read the way the label does.
      if (field.min !== undefined && n < field.min) {
        errors.push({ key, message: `must be at least ${field.min}` });
        continue;
      }
      if (field.max !== undefined && n > field.max) {
        errors.push({ key, message: `must be at most ${field.max}` });
        continue;
      }
      if (field.int && !Number.isInteger(n)) {
        errors.push({ key, message: 'must be a whole number' });
        continue;
      }
      values[key] = String(field.scale ? Math.round(n * field.scale) : n);
    } else if (field.kind === 'boolean') {
      values[key] = ['1', 'true', 'yes', 'on'].includes(text.toLowerCase()) ? 'true' : 'false';
    } else if (key === 'PODIUM_WEBHOOK_URL') {
      // Posted to verbatim rather than used as a base, so it is checked by its
      // own rules -- see webhookUrlProblem -- and stored as typed, path and all.
      const problem = webhookUrlProblem(text);
      if (problem) errors.push({ key, message: problem });
      else values[key] = text;
    } else if (
      key === 'DISPATCHARR_URL' ||
      key === 'PODIUM_TEAMARR_URL' ||
      key === 'PODIUM_CONNECT_URL'
    ) {
      // All three are bases with an API path appended to them, and all three
      // are checked by the same rules -- see `base-url.ts`. Falling through to
      // the untyped branch below accepted anything at all: the client or
      // webhook provisioner then appended its path to it, and a base ending in
      // `#` threw that path away and sent the request somewhere else entirely.
      const problem = baseUrlProblem(text);
      if (problem) errors.push({ key, message: problem });
      else values[key] = normaliseBaseUrl(text, field.label);
    } else {
      values[key] = text;
    }
  }
  return { values, errors };
}

/** Read stored settings without holding the store open. */
export function readStored(store: Store): Record<string, string> {
  return store.settings();
}

/** The fields that authenticate to Dispatcharr. */
export const CREDENTIAL_KEYS = [
  'DISPATCHARR_API_KEY',
  'DISPATCHARR_USERNAME',
  'DISPATCHARR_PASSWORD',
] as const;

/** The hostname a configured URL points at, or the raw text if it will not parse. */
function hostOfUrl(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return raw.trim().toLowerCase();
  }
}

/**
 * Merge a candidate patch over stored settings for a connection test,
 * withholding saved credentials when the patch names a different host.
 *
 * The connection test exists so a bad URL or a stale key is found at the moment
 * of typing, and to make "test just the key" work it overlays the patch on what
 * is already stored. Overlaid the other way round, that is a credential
 * disclosure: a request carrying nothing but a URL got the saved API key *and*
 * the username and password sent to whatever host it named, in cleartext, with
 * nothing written to the database to show it had happened. Podium has no login,
 * so "whoever can reach the port" is who could ask -- and that turned reaching
 * the port into holding the Dispatcharr credential.
 *
 * So a saved credential is only ever sent back to the host it was saved for.
 * Testing a new host means supplying the credential in the same request, which
 * the person typing it into the form has and an attacker does not.
 *
 * Compared by hostname alone, deliberately -- unlike the Origin check in
 * `access.ts`, which treats a different port as a different application. The
 * question there is which app is talking to Podium; the question here is which
 * *machine* is being handed a secret, and a port change keeps it on the machine
 * that already has it. That keeps the commonest URL edit -- fixing the port --
 * from demanding the key be pasted again.
 */
export function mergeForTest(
  stored: Record<string, string>,
  values: Record<string, string | null>,
  env: Record<string, string | undefined>,
): { merged: Record<string, string>; withheld: boolean } {
  const merged = { ...stored };
  for (const [key, value] of Object.entries(values)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }

  const urlOf = (source: Record<string, string | undefined>): string =>
    source.DISPATCHARR_URL || env.DISPATCHARR_URL || CONFIG_DEFAULTS.DISPATCHARR_URL;
  if (hostOfUrl(urlOf(stored)) === hostOfUrl(urlOf(merged))) {
    return { merged, withheld: false };
  }

  let withheld = false;
  for (const key of CREDENTIAL_KEYS) {
    // Supplied in this very request: the caller already has it, so sending it
    // back out discloses nothing.
    if (values[key]) continue;
    if (merged[key] || env[key]) withheld = true;
    // Blanked rather than deleted: a deleted key falls through to the
    // environment, which is exactly where a compose-configured credential is.
    merged[key] = '';
  }
  return { merged, withheld };
}

/** How a credential key reads in a sentence somebody has to act on. */
const CREDENTIAL_NAMES: Record<(typeof CREDENTIAL_KEYS)[number], string> = {
  DISPATCHARR_API_KEY: 'API key',
  DISPATCHARR_USERNAME: 'username',
  DISPATCHARR_PASSWORD: 'password',
};

/**
 * Credentials this change would hand to a host they were not saved for.
 *
 * `mergeForTest` stops the *test* endpoint sending a stored credential to a
 * newly typed host. Saving had no such guard, and it is the worse half of the
 * pair: a test sends the credential once, a save points every later request at
 * the new host -- the worker's next pass, every page in the UI -- and writes the
 * decision to the database, where nothing shows it happened.
 *
 * The whole attack is one request. `PUT /api/settings` with nothing but a URL
 * in it passed the credential check, because `requireCredentials` looks at the
 * *merged* config and the credentials were still there in the environment,
 * exactly where a compose file puts them. On the next tick the worker built a
 * client for `https://wherever` and sent the Dispatcharr API key to it in
 * cleartext. Restoring a backup is the same request wearing a different hat: it
 * replaces the settings table wholesale, so a bundle carrying a URL and no
 * credentials leaves the environment's in place and pointed somewhere new.
 *
 * What counts as moved is a credential the request does not itself carry. One
 * supplied in the same breath is one the caller already holds -- the person at
 * the form re-entering the key for the host they are moving to, or a backup
 * bundle that carries its own -- and one that ends up empty is sent nowhere.
 * Everything else is inherited: left in the settings table by an earlier save,
 * or sitting in the environment where a compose file put it, which is exactly
 * what the caller would not otherwise have.
 *
 * Compared by hostname only, for the reason `mergeForTest` gives: a port change
 * keeps the secret on the machine that already has it, and fixing a port is the
 * commonest edit there is.
 */
export function movedCredentials(
  before: Record<string, string>,
  after: Record<string, string>,
  supplied: Record<string, string | null | undefined>,
  env: Record<string, string | undefined>,
): string[] {
  const urlOf = (source: Record<string, string | undefined>): string =>
    source.DISPATCHARR_URL || env.DISPATCHARR_URL || CONFIG_DEFAULTS.DISPATCHARR_URL;
  if (hostOfUrl(urlOf(before)) === hostOfUrl(urlOf(after))) return [];

  return CREDENTIAL_KEYS.filter((key) => {
    const effective = after[key] || env[key] || '';
    return effective !== '' && !supplied[key];
  });
}

/** That refusal, as the sentence the caller is shown. */
export function credentialMoveMessage(moved: string[], url: string): string {
  const names = moved.map(
    (key) => CREDENTIAL_NAMES[key as (typeof CREDENTIAL_KEYS)[number]] ?? key,
  );
  const list =
    names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');
  return (
    `This points Dispatcharr at ${hostOfUrl(url)}, and the saved ${list} would be sent there. ` +
    `Enter the ${list} again in the same save to confirm the move, or clear it first.`
  );
}
