/**
 * Configuration, entirely from environment variables.
 *
 * Deliberately flat and small. Every knob here changes run time or
 * correctness; anything that only changed cosmetics was left out.
 */

import { join } from 'path';
import { z } from 'zod';

/** An unset or unparseable env var falls back rather than failing the boot. */
const num = (fallback: number): z.ZodType<number> =>
  z.preprocess((raw) => {
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? value : fallback;
  }, z.number());

const bool = (fallback: boolean): z.ZodType<boolean> =>
  z.preprocess((raw) => {
    if (raw === undefined || raw === '') return fallback;
    return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
  }, z.boolean());

const configSchema = z.object({
  DISPATCHARR_URL: z.string().default('http://dispatcharr:9191'),
  DISPATCHARR_API_KEY: z.string().default(''),
  DISPATCHARR_USERNAME: z.string().default(''),
  DISPATCHARR_PASSWORD: z.string().default(''),

  PODIUM_DATA_DIR: z.string().default('/app/data'),
  PODIUM_RULES: z.string().default(''),

  /** The single biggest lever on total run time. */
  PODIUM_ANALYZE_SECONDS: num(6),
  /**
   * Covers ffprobe and the sample that follows it, which is what makes 2160p
   * the sizing case.
   *
   * The blackdetect branch decodes single-threaded, and measured against real
   * 4K HEVC providers that runs at 0.575x-1.12x realtime -- so the five-second
   * sample costs 5-11.7s of wall time, on top of 0.4-3.8s of ffprobe. At the
   * old 12s a 4K stream could not finish: the sample was killed, and since no
   * 4K provider observed declares `bit_rate` in either the stream or the format
   * block, the sample is the only source there is and the stream ranked with an
   * unknown bitrate. 1080p never hit this -- it samples in a fraction of a
   * second.
   *
   * The cost lands on hung streams, which burn the whole budget before being
   * called dead. Measured on a 1926-stream install that is 91 streams, so ~2
   * extra minutes per pass at six concurrent probes; 0.9% of live probes reach
   * the ceiling at all.
   */
  PODIUM_PROBE_TIMEOUT_MS: num(20_000),
  PODIUM_USER_AGENT: z.string().default('VLC/3.0.14'),
  /** Route probes through Dispatcharr to measure the viewer playback path. */
  PODIUM_PROBE_VIA_DISPATCHARR: bool(false),
  /** Apply a stream profile's user agent while still probing its upstream URL directly. */
  PODIUM_DIRECT_PROFILE_USER_AGENT: bool(false),
  /** Route soaks through Dispatcharr to measure the viewer playback path. */
  PODIUM_SOAK_VIA_DISPATCHARR: bool(false),
  /** Identifies proxy-mode probes so they are not counted as viewers. */
  PODIUM_PROBE_CLIENT_USER_AGENT: z.string().default('Podium-Probe/1'),
  /** Live TS/HLS rarely declares a bitrate; measuring it keeps ranking honest. */
  PODIUM_MEASURE_BITRATE: bool(true),
  PODIUM_MEASURE_SECONDS: num(5),
  /** Alive but below this is unwatchable; treated as dead for ranking. */
  PODIUM_MIN_BITRATE_KBPS: num(500),
  /** Detect a black screen: alive and healthy-looking, showing a slate. */
  PODIUM_DETECT_BLACK: bool(true),
  PODIUM_BLACK_RATIO: num(0.8),
  /**
   * Verbose debug logging for stream probing and worker passes.
   * Can be enabled via PODIUM_DEBUG or standard DEBUG env var.
   */
  PODIUM_DEBUG: z.preprocess((raw) => {
    if (raw !== undefined && raw !== '') {
      return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
    }
    const debug = process.env.DEBUG;
    if (debug !== undefined && debug !== '') {
      return ['1', 'true', 'yes', 'on', 'podium', 'podium:*'].includes(
        String(debug).trim().toLowerCase(),
      );
    }
    return false;
  }, z.boolean().default(false)),
  /**
   * Publish probe results back to Dispatcharr's stream_stats.
   *
   * On by default, on the assumption Podium is the only thing writing the
   * field: with two writers it would flap, with one it is the only place these
   * numbers are visible outside this tool. Turn it off if something else owns
   * stream_stats.
   */
  PODIUM_WRITE_STATS: bool(true),
  PODIUM_PUBLISH_CONTENT_STATS: bool(false),
  PODIUM_DEMOTE_CONTENT_FAULTS: bool(false),

  /**
   * Whether a reorder drops streams the rule does not claim.
   *
   * Off by default: writing only the matched set silently unassigns anything
   * else on the channel, which is a destructive surprise on a first run. When
   * off, unclaimed streams are kept and appended after the ranked ones.
   */
  PODIUM_REMOVE_UNMATCHED: bool(false),

  /**
   * How long a stream must have gone unclaimed before removal may take it.
   *
   * Removal used to be instant, which made it a hair trigger on exactly the
   * events that are temporary. A provider outage is the one that hurt: it
   * empties the M3U, Dispatcharr marks that provider's whole catalogue stale,
   * and the next pass unassigned every one of those streams from every channel
   * -- permanently, because coming back does not put an assignment back. That
   * particular case is now fixed outright (`is_stale` protects a stream from
   * removal however long it lasts); this covers the rest, where a rule edit, a
   * renamed provider group or a half-fetched catalogue makes a stream look
   * unclaimed for one pass.
   *
   * A day by default: long enough to outlast an outage and a night's sleep,
   * short enough that a deliberate rule change still takes effect without
   * anyone waiting a week. 0 restores the old instant removal.
   */
  PODIUM_REMOVE_UNMATCHED_AFTER_MS: num(24 * 60 * 60 * 1000),

  /**
   * Unassign a stream after this many consecutive checks found it dead.
   *
   * The other half of removal, and a different question from
   * `PODIUM_REMOVE_UNMATCHED`: this one is about a stream the rule still wants
   * and the provider still lists, which simply does not play any more. Ranking
   * sinks it, which is enough while a channel has something better, but a
   * channel whose whole lineup went dead months ago is carrying streams nobody
   * can watch and nothing else will ever clear them.
   *
   * Counted in checks rather than in time because the checks are already
   * spaced by `deadTtlFor`: a dead stream is re-probed after 3h, then 6, 12 and
   * 24, so the fifth consecutive dead verdict lands about two days after the
   * first. Counting probes therefore costs a provider nothing extra, and a
   * stream dead for a fortnight has still only been asked about a dozen times.
   *
   * Off by default (0). Removal has no undo -- an assignment is something the
   * channel remembers, not something the stream carries, so a stream removed
   * here does not come back on its own when the feed recovers. It can be
   * re-assigned by `PODIUM_AUTO_ASSIGN` once it probes alive again, because
   * this deliberately records no block against it, but only where the rule
   * still matches it: on a channel ranked off its own assignment there is
   * nothing to put it back.
   *
   * Only counts *dead*. A black screen or a stream under the bitrate floor is
   * alive, resets the streak in `Store.put`, and is never removed by this.
   */
  PODIUM_REMOVE_DEAD_AFTER_CHECKS: num(0),

  /**
   * Whether a pass may put a matched stream onto a channel that does not carry
   * it yet.
   *
   * The point of the whole app: write one flat `ESPN` alias, add a provider,
   * and its ESPN streams join the channel on the next pass instead of waiting
   * for someone to wire each one up in Dispatcharr by hand. Without this an
   * alias only ever *reorders* what Dispatcharr already assigned, so a new
   * provider is probed on every pass and can never actually be used.
   *
   * On by default: an alias that finds a better stream and then cannot use it
   * is not what anyone writing the alias meant. The alternative default made
   * every new provider a two-step job -- wire it up in Dispatcharr, then let
   * podium rank it -- and left podium probing streams it had no way to reach.
   *
   * Note what that means on an upgrade: an install pulling a new image gets
   * this on, and its next pass may add streams to channels. Nothing is removed
   * and no channel goes past `PODIUM_AUTO_ASSIGN_MAX`, but the lineups do
   * change. Set it false to keep reorder-only behaviour.
   *
   * The risk it carries is a loose alias: `ESPN` claims ESPN2 and ESPN Deportes
   * too, and with this on that claim becomes a write. Assignment is limited to
   * streams whose verdict is *usable*, capped per channel, and never removes
   * anything -- but an alias that matches the wrong stream will now assign the
   * wrong stream. `PODIUM_DRY_RUN` logs what it would assign without doing it.
   */
  PODIUM_AUTO_ASSIGN: bool(true),
  /**
   * Ceiling on how many matched streams a channel may carry because of
   * auto-assignment. 0 removes the cap (unlimited).
   *
   * The cap limits only what a pass ADDS: a channel already over it keeps
   * everything it has and simply gains nothing, because unassigning is not this
   * setting's job.
   */
  PODIUM_AUTO_ASSIGN_MAX: num(0),
  /**
   * Ceiling on how many matched streams one provider may contribute to a
   * channel, subdividing PODIUM_AUTO_ASSIGN_MAX. 0 removes it.
   *
   * A provider is a Dispatcharr M3U account -- the same upstream added twice
   * as two accounts counts as two, because this is all the cap can see. Like
   * the channel cap it counts usable sources rather than stream links, so a
   * provider whose candidates are all dead or sub-floor neither holds a slot
   * shut nor earns one: the ceiling is diversity among sources a viewer can
   * actually be failed over to, not spread for its own sake. A provider with
   * nothing usable simply contributes nothing.
   *
   * The channel cap stays the outer bound: 6 with 1 per provider fills from
   * up to six providers, in rank order.
   */
  PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER: num(0),
  /**
   * Whether the per-provider ceiling also unassigns: a provider over it loses
   * its worst-ranked usable streams, down to the ceiling and never below it,
   * and the room that releases is filled from other providers on the same
   * pass.
   *
   * Off by default because it is the one auto-assign behaviour that removes a
   * stream nothing is wrong with -- it is only redundant with a better sibling
   * from the same account. Removals it causes are named in the log, like dead
   * ones are. Does nothing without the ceiling above or without
   * PODIUM_AUTO_ASSIGN.
   */
  PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER: bool(false),

  /** Cache TTLs. Dead streams are rechecked far more often than live ones. */
  PODIUM_LIVE_TTL_MS: num(24 * 3_600_000),
  PODIUM_DEAD_TTL_MS: num(3 * 3_600_000),
  /**
   * Ceiling on the dead TTL once it has backed off.
   *
   * A dead verdict starts at PODIUM_DEAD_TTL_MS and doubles per consecutive
   * dead verdict, so a stream that just died is still rechecked promptly while
   * one that has failed every check for a week is not re-probed every three
   * hours forever. This caps the doubling; set it equal to PODIUM_DEAD_TTL_MS
   * to get the old flat behaviour back.
   */
  PODIUM_DEAD_TTL_MAX_MS: num(24 * 3_600_000),
  /**
   * How long a live verdict that never yielded a bitrate is trusted.
   *
   * ffprobe declares no `bit_rate` on most live TS/HLS, so the number comes from
   * the ffmpeg sample -- and when that times out the verdict is "alive, 0kbps",
   * which is a half-measurement rather than a reading. Ranking demotes those
   * behind every stream we have real data for, so leaving one to sit for the
   * full live lifetime parks a possibly-good stream at the bottom of its channel
   * for a day. A short lifetime books it in for another attempt instead.
   *
   * Capped by PODIUM_LIVE_TTL_MS, so it can only ever shorten a live verdict.
   * Set to 0 to disable and let these expire with everything else.
   */
  PODIUM_UNKNOWN_BITRATE_TTL_MS: num(30 * 60_000),
  /**
   * How long the EPG window is reused across passes before re-fetching it.
   *
   * The rows carry each programme's start and end, so a pass re-derives "what
   * is airing now" from the cached copy rather than asking again. That only
   * holds because the window reaches about a day ahead -- which it did not
   * until Podium started reading `/api/epg/grid/`. Against the old
   * `current-programs` source the rows described a single instant, so a
   * programme ending simply vanished from them and the channel read "no EPG
   * data" until this TTL expired: measured on a live install, 38 gated channels
   * held back that way while their games had been on for 28 minutes.
   *
   * So this is now what it always claimed to be -- how fresh a *schedule* is,
   * not how blind the gate is between fetches. It bounds how quickly a fixture
   * added or moved since the last fetch is noticed, and nothing else.
   */
  PODIUM_EPG_TTL_MS: num(60 * 60_000),

  /**
   * Learn quality priors only from channels an operator has marked as events.
   *
   * The priors exist to rank a fixture's streams before anyone has probed
   * them, and the rules built from them are evaluated at kickoff. A catalogue
   * is mostly not that -- VOD, 24/7 filler, entertainment packages -- so
   * learning from all of it measures the wrong population: the baseline every
   * exported delta is quoted against becomes a film library's bitrate.
   *
   * On by default, because a rule fitted on the wrong population is worse than
   * no rule: it is acted on. `after_epg_start` and `assigned` are the modes
   * that qualify, both being ones an operator set deliberately on a named
   * group (see `assignmentIsRule`).
   *
   * Note what that means on an upgrade: samples recorded before this existed
   * carry no policy and cannot be judged, so the Quality tab reports them as
   * unrecorded and leaves them out until either new probes accumulate or
   * PODIUM_QUALITY_INCLUDE_GROUPS names the groups they came from.
   */
  /**
   * Where Teamarr lives, for the rules push. Empty disables it entirely.
   *
   * In-cluster service DNS for the same reason as Dispatcharr's: an Ingress
   * hairpins out and back for a call that never leaves the cluster.
   */
  PODIUM_TEAMARR_URL: z.string().default(''),
  PODIUM_TEAMARR_SYNC: bool(false),
  PODIUM_TEAMARR_CONTENT_PENALTIES: bool(false),
  PODIUM_TEAMARR_LOOP_PENALTY: num(-9999),
  PODIUM_TEAMARR_FREEZE_PENALTY: num(-9999),
  PODIUM_TEAMARR_PENALTY_MINUTES: num(30),
  /**
   * How often the scheduled push runs. Daily by default.
   *
   * A rule set is a slow-moving thing -- it is fitted over months of samples,
   * and the numbers move by single points between one day and the next. Pushing
   * more often would spend Teamarr writes to say nothing.
   */
  PODIUM_TEAMARR_SYNC_MS: num(86_400_000),
  /**
   * Where webhook notifications are POSTed, verbatim -- path included, since
   * for an ntfy topic or a Home Assistant trigger the path *is* the
   * destination. Empty disables notifications entirely.
   *
   * Unlike the three base URLs above this is not normalised and no path is
   * appended, so its validation lives in `notify.ts` and refuses credentials
   * in the URL rather than fragments. Read per event, not captured once:
   * notifications are event-driven, so an edit in the UI takes effect on the
   * next event and turning the URL off mid-incident silences the rest of it.
   */
  PODIUM_WEBHOOK_URL: z.string().default(''),
  /**
   * In-scope samples the profile must be built from before anything is pushed.
   *
   * The guard exists because of a real accident: a database cleared overnight
   * leaves an install fitting confident-looking rules on a few hours of
   * samples, and an unattended push would then hand Teamarr a whole catalogue's
   * ordering derived from one evening. A refusal is recoverable; a bad push
   * that nobody watched happen is not.
   */
  PODIUM_TEAMARR_MIN_SAMPLES: num(200),
  /**
   * Channels the regression guard must be able to score before it is trusted.
   *
   * `checkRules` judges a push over the channels Teamarr orders *that currently
   * carry two probed streams*, and an event channel's streams do not outlast
   * the fixture -- so that population is a function of the time of day the push
   * happens to fire. On a live install it ran between 0 and 236 channels over
   * one week, median 96 in the evening against 24 before breakfast. The guard
   * itself never says so: two channels that agree identically before and after
   * produce the same "no regression" as two hundred.
   *
   * A push that cannot be checked is not refused, because there may be nothing
   * wrong with it -- it is deferred, and retried within the hour, which walks
   * the schedule towards a window where the answer means something. See
   * `underpowered`, which also explains why an install that never has this many
   * channels is not blocked forever by it.
   */
  PODIUM_TEAMARR_MIN_CHANNELS: num(20),

  /**
   * How big a share of this install's best recent population a scheduled push
   * must clear, as a fraction (0-1) of the largest channel count of the last
   * seven days. Zero -- the default -- keeps the floor absolute, which is the
   * behaviour this setting exists to replace without changing it for anyone
   * who has not asked for the new one.
   *
   * The reason a fraction exists: the checkable population is a function of
   * when events are live, and every install's calendar is its own. One runs a
   * hundred channels on autumn Saturdays and a dozen midweek; another peaks
   * every evening at the same hour. An absolute floor ships a push on the
   * first thin day that touches it, while the population that would actually
   * stress-test the rules arrives later, untaken. A fraction of the recent
   * peak delays the write towards whatever this install's own busy spell is --
   * no schedule is hardcoded and no day of the week is named, because the
   * curve differs per install and the data already knows whose it is.
   *
   * A stale escape keeps the fraction from becoming a starvation bug: if no
   * push has landed in seven days -- the same window the peak is measured
   * over -- the bar falls back to the absolute floor, so an install whose
   * big population came and went unpushed still ships its rules eventually.
   * See `populationBar`.
   */
  PODIUM_TEAMARR_PEAK_FRACTION: num(0),

  PODIUM_QUALITY_EVENT_ONLY: bool(true),
  /**
   * Globs that put a group in scope whatever its policy says, comma- or
   * newline-separated -- e.g. `* SPORT*, *PPV*`.
   *
   * Matched against the provider group and the channel group, with the `*`/`?`
   * syntax the group policy patterns already use. This is the only lever that
   * reaches backwards: an install with months of history can name the groups
   * those samples came from and have them count today, rather than waiting for
   * the same measurements to be taken again.
   */
  PODIUM_QUALITY_INCLUDE_GROUPS: z.string().default(''),
  /**
   * Globs that keep a group out however it was admitted -- e.g. `*VOD*,
   * *MOVIE*, *24/7*`.
   *
   * A veto, so it also covers the case an event policy admits wrongly: a
   * fixture channel carrying a filler group's streams contributes the filler
   * to the prior otherwise.
   */
  PODIUM_QUALITY_EXCLUDE_GROUPS: z.string().default(''),
  /**
   * The smallest population a name needs before it earns its own quality rule.
   *
   * Buckets under the floor still show on the Quality tab, dimmed; they just do
   * not vote. This used to be a number typed into the Quality tab, which meant
   * the rules you previewed were not the rules a scheduled push fitted -- the
   * push always ran at this default. As a setting, both paths read the same
   * value and the preview is what you push.
   */
  PODIUM_QUALITY_MIN_SAMPLES: num(20),
  /**
   * Score weight per Mbps away from the profile's median bitrate.
   *
   * The ladder the rules push is built from this: every measured Mbps above the
   * median is worth this many points, every Mbps below costs the same. 0
   * suppresses the ladder entirely and leaves the liveness and name rules.
   * Same story as the sample floor above: a Quality-tab field meant the
   * scheduled push quietly disagreed with what had been previewed.
   */
  PODIUM_QUALITY_POINTS_PER_MBPS: num(5),

  PODIUM_LANE_STAGGER_MS: num(0),
  /**
   * Ceiling on probes in flight at once, across every provider lane.
   *
   * The lane limits protect the *providers*; this protects the machine. Peak
   * concurrency is otherwise the sum of every provider's max_streams, and each
   * probe in flight is an ffprobe plus an ffmpeg decoding video -- which is how
   * a 2GiB container gets OOM-killed by adding a provider. 0 disables the cap.
   */
  PODIUM_MAX_CONCURRENT_PROBES: num(6),

  /**
   * Watch Dispatcharr's live sessions and record how long each stream holds.
   *
   * On by default, and safe to be: it costs one small GET against an endpoint
   * the worker already calls, it writes a row only when a leg *ends* -- so an
   * install nobody is watching writes nothing at all -- and the ranking term it
   * feeds is inert until somebody gives it a weight. Collecting by default is
   * what makes that weight worth turning on: a ledger switched on at the same
   * moment as the weight has nothing in it, and would take a fortnight of
   * viewing before it could say anything.
   *
   * Note the endpoint sweeps its own stale client entries as a side effect of
   * being read. That is cleanup Dispatcharr does anyway and its own stats page
   * polls the same endpoint continuously, so this is well inside normal use --
   * but it is why this is a switch rather than an unconditional behaviour.
   */
  PODIUM_STABILITY: bool(true),
  /**
   * How often live sessions are sampled.
   *
   * Ten seconds, which is a resolution rather than a load decision. The failure
   * this exists to catch runs in tens of seconds -- the feed it was written
   * against held for 36 and 55 seconds between drops -- so a poll much slower
   * than this stops being able to see the legs at all, and one much faster buys
   * precision on a number that is reported per hour. A leg shorter than one
   * interval is never seen; see the note on undercounting in stability.ts.
   */
  PODIUM_STABILITY_POLL_MS: num(10_000),
  /**
   * Subscribe to Dispatcharr's live stream events, and let them charge the
   * ledger directly.
   *
   * Off by default because it is not self-contained: it needs a Dispatcharr
   * new enough to put `stream_id` on its Connect events (#1564), and a
   * `PODIUM_CONNECT_URL` Dispatcharr can reach. On the events it changes two
   * verdicts: a switch closes its leg at the instant it happened and names the
   * stream it left, and -- the reason the feature earns its complexity -- a
   * stream Dispatcharr gave up on stops escaping the ledger uncharged, which
   * is the one undercount the poller cannot fix from outside.
   *
   * The poller stays on underneath this. Events are instants and legs need
   * watched time, so sampling remains the backbone; a Dispatcharr without the
   * feature simply keeps the behaviour it had. Turning it off takes the
   * subscriptions back down again, so the switch is the whole contract.
   */
  PODIUM_CONNECT_EVENTS: bool(false),
  /**
   * The address Dispatcharr should call Podium back on.
   *
   * Not derivable from inside: the address Podium reaches Dispatcharr at says
   * nothing about the reverse path, and behind a proxy or a service DNS the
   * two do not even look related. Empty turns the feature off outright --
   * provisioning stops, and any subscription it left behind is taken down,
   * since a subscription with nowhere to deliver is ceremony.
   */
  PODIUM_CONNECT_URL: z.string().default(''),

  /**
   * Hours the automatic soak sweep may run, as `HH:MM-HH:MM`. Empty is off.
   *
   * A soak holds a provider connection for minutes rather than seconds, and on
   * a typical install the accounts have single-digit connection limits. Doing
   * that at random hours is not a trade anybody would make, so the sweep is
   * confined to hours the operator names -- ranges that wrap past midnight
   * (`22:00-04:00`) are the normal case and are handled as such.
   *
   * Off by default. Nothing should start spending connections because an
   * upgrade landed.
   *
   * It governs the sweep only. A soak somebody asked for by pressing a button
   * is queued and drained whenever there is spare capacity: it already waits
   * for nobody to be watching, which is the same protection the window gives,
   * applied continuously instead of by the clock.
   */
  PODIUM_SOAK_WINDOW: z.string().default(''),
  /** Allow one automatic video investigation per pass around live kickoff. */
  PODIUM_SOAK_EVENT_CHECKS: bool(false),
  /** Keep thumbnails from existing video checks for later operator review. */
  PODIUM_SOAK_SCREEN_REVIEW: bool(false),
  /**
   * How long each soak holds its stream.
   *
   * Three minutes. The failure this exists to catch takes tens of seconds to
   * appear -- the feed it was built against dropped every 36 to 55 seconds --
   * so a shorter soak mostly reports that nothing has gone wrong *yet*, which
   * is the answer that misleads. Longer buys little: by three minutes a
   * flapping feed has dropped three or four times and a steady one has proved
   * it.
   */
  PODIUM_SOAK_SECONDS: num(180),
  /** Comma-separated Dispatcharr group IDs where silence is expected. */
  PODIUM_SOAK_AUDIO_EXEMPT_GROUP_IDS: z.string().default(''),
  /**
   * How deep into each channel's order the sweep bothers to measure.
   *
   * A stream ranked fifth of six will never be served to anybody, so whether
   * it holds changes nothing. Measuring only the top few is what makes the
   * sweep finish: on the install this was built against, every matched stream
   * is 166 hours of connection time where the top three per channel is about
   * three nights of a three-hour window.
   *
   * 0 measures every matched stream, which is honest and takes several times
   * as long.
   * Backup screening records drops. A clean screening alone does not add
   * stability evidence for ranking.
   */
  PODIUM_SOAK_MAX_PER_CHANNEL: num(3),
  /**
   * A stream observed more recently than this is left alone by the sweep.
   *
   * Defaults to the fortnight the ledger remembers, so the sweep's natural
   * cadence is "re-measure a stream as its evidence is about to age out"
   * rather than "re-measure whatever is oldest, forever".
   */
  PODIUM_SOAK_MAX_AGE_MS: num(14 * 86_400_000),
  /**
   * How long a soak connection slot rests after a connection closes, before it
   * opens another -- a reconnect or the next stream alike.
   *
   * Providers often keep a closed connection counted for some seconds, so a
   * slot that hands straight over looks, to the provider, like one connection
   * too many; it closes the oldest, that soak reconnects, and the account
   * churns. On the install this was found on, an account run at its limit with
   * a two-second retry dropped a soak every 6.5 seconds. Ten seconds clears
   * that with room to spare, and costs a few percent of a three-minute soak.
   */
  PODIUM_SOAK_COOLDOWN_MS: num(10_000),
  /**
   * Connections per account a soak leaves unused.
   *
   * One, so an account is never run exactly at its limit for minutes at a
   * time -- the condition under which a provider's lingering connection count
   * tips it over -- and so a real viewer has somewhere to land before the
   * watcher notices them. Never takes an account below one. 0 runs soaks at
   * the full limit.
   */
  PODIUM_SOAK_SPARE_SLOTS: num(1),

  /** Freshness target: every channel checked within this window. */
  PODIUM_MAX_AGE_MS: num(24 * 3_600_000),
  /** How often a pass is considered. Each pass takes a slice, not everything. */
  PODIUM_TICK_MS: num(60_000),
  /**
   * Longest gap between passes when there is genuinely nothing to do.
   *
   * A pass costs a full fetch of every channel and stream from Dispatcharr, so
   * repeating it every minute once every verdict is cached is load with no
   * information in it. When a pass finds nothing due, the loop sleeps until the
   * earlier of the next verdict expiring and the next held-back channel opening
   * -- but never longer than this.
   *
   * This only ever *shortens* a sleep, so it cannot make a channel probe late:
   * a kickoff further out than the cap costs one extra pass, which finds the
   * channel still held back and sleeps again until the kickoff itself. What it
   * buys is the one thing neither the cache nor the EPG can announce -- a
   * stream the provider has just added.
   *
   * Half an hour rather than the quarter it used to be. When a wake-up was the
   * only way to learn anything the cap had to be short, because it *was* the
   * schedule; now the pass that follows one is the rare case where nothing had
   * a time on it, and every real deadline -- a verdict expiring, a kickoff --
   * is waited for exactly. The cost of raising it is bounded and dull: a
   * stream the provider added is measured up to half an hour later than it
   * would have been, having sat unranked at the bottom of its channel until
   * then either way.
   */
  PODIUM_IDLE_MAX_MS: num(30 * 60_000),
  PODIUM_PAUSE_WHEN_WATCHING: bool(true),
  PODIUM_PROBE_IDLE_PROVIDERS: bool(false),
  PODIUM_PROBE_WATCHED_PROVIDER: bool(false),
  PODIUM_WATCHED_FREE_SLOTS: num(2),
  PODIUM_MIN_FREE_SLOTS: num(1),
  PODIUM_MAX_SLICE: num(400),

  /**
   * Dry-run by default, everywhere. Reordering a channel is a write with no
   * undo, so the safe direction for an unconfigured install is to watch and
   * record. The default used to be false with only the compose file setting
   * true, which meant the documented "it starts in dry-run" was untrue of the
   * `docker run` line people actually copy.
   */
  PODIUM_DRY_RUN: bool(true),
  PODIUM_RUN_ONCE: bool(false),
  /**
   * Expose the per-channel source series on /api/metrics -- the ordered list
   * of every managed channel's streams with provider and verdict.
   *
   * Off by default so Prometheus scrapes stay small (only aggregate and
   * per-provider series); the per-channel families are the only ones that
   * scale with the catalogue (managed channels x slots x four families). Turn
   * on when debugging a specific channel or using the per-channel table in the
   * provider dashboard.
   */
  PODIUM_METRICS_CHANNELS: bool(false),
});

export type RawConfig = z.infer<typeof configSchema>;

export interface Config extends RawConfig {
  dbPath: string;
  rulesPath: string;
  /** Where the last Dispatcharr crawl is cached on disk. */
  cataloguePath: string;
  /** Whether there is anything to authenticate to Dispatcharr with. */
  hasCredentials: boolean;
}

/** Every schema default, for surfacing "what happens if I leave this blank". */
export const CONFIG_DEFAULTS: RawConfig = configSchema.parse({});

/** Takes a plain record, not NodeJS.ProcessEnv: nothing here needs NODE_ENV. */
export const NO_CREDENTIALS =
  'set DISPATCHARR_API_KEY, or DISPATCHARR_USERNAME and DISPATCHARR_PASSWORD';

/**
 * Missing credentials are a *state*, not a configuration error.
 *
 * They used to throw here, which meant the container exited before either half
 * started -- including the settings page you would use to enter them. Anyone
 * who cleared the environment variables to set them in the UI instead got a
 * crash loop and no way back in, and every API route that reads `dbPath`
 * through this function failed with them.
 *
 * Same reasoning as `ensureRulesFile`: a fresh install has to come up empty and
 * let you fill it in. The failure belongs at the point something actually tries
 * to reach Dispatcharr -- see `requireCredentials`.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const raw = configSchema.parse(env);
  return {
    ...raw,
    dbPath: join(raw.PODIUM_DATA_DIR, 'podium.db'),
    rulesPath: raw.PODIUM_RULES || join(raw.PODIUM_DATA_DIR, 'rules.json'),
    // The last Dispatcharr crawl, written so a web restart serves the UI from
    // disk instead of re-crawling. Same directory the rest of the state lives
    // in, and safe to delete: it is a cache, not a record.
    cataloguePath: join(raw.PODIUM_DATA_DIR, 'catalogue.json'),
    hasCredentials: Boolean(
      raw.DISPATCHARR_API_KEY || (raw.DISPATCHARR_USERNAME && raw.DISPATCHARR_PASSWORD),
    ),
  };
}

/** Throw where a Dispatcharr call is about to be made, not at boot. */
export function requireCredentials(config: Config): void {
  if (!config.hasCredentials) throw new Error(NO_CREDENTIALS);
}
