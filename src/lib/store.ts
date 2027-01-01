/**
 * Probe result cache and run history.
 *
 * The cache is the second big lever after provider lanes. A full pass over a
 * few thousand mapped streams is a day of probe work at tens of seconds each,
 * no matter how well it is scheduled. But provider stream sets barely change
 * between runs, so most of that work is repeated for nothing.
 *
 * Dispatcharr gives every stream a `stream_hash`. Keying the cache on
 * `(streamId, streamHash, variantId)` means a stream is re-probed only when
 * the provider actually changes it, or when the cached verdict ages out.
 * `variantId` is always 0 now that the logins on an account are pooled rather
 * than each probed in turn -- a verdict describes the stream, not the login
 * that fetched it -- and the column survives only to key the rows the earlier
 * per-login probing wrote, which `pruneVariants` sweeps. Dead streams get a
 * much shorter TTL than live ones: a dead stream is the thing most likely to
 * have come back, and the thing most worth rechecking.
 *
 * That last part is only true of a stream that *just* died. A stream dead on
 * twenty consecutive checks is not coming back between now and the next one,
 * and rechecking it every three hours forever is the single largest source of
 * pointless work here: a small set of permanently dead streams can account for
 * something like 40% of all probes in a day, every one of them re-confirming
 * HTTP 4XX and "Invalid data found" against the same URLs. Worse, that trickle
 * is never empty, so the worker's idle sleep never engages and every pass pays
 * a full catalogue crawl. So the dead TTL doubles per consecutive dead verdict,
 * up to a cap: quick to notice a stream that comes back, cheap about one that
 * does not. See `deadTtlFor`.
 *
 * Together the cache and the backoff keep the large majority of streams out of
 * the queue on a steady-state pass.
 */

import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'crypto';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import type { BufferingMetrics, ConnectEventName } from './connect-events';
import type {
  ConnectActivity,
  ConnectDelivery,
  ConnectSummary,
  LivePlaybackSnapshot,
  ViewerBufferingEvent,
} from './connect-status';
import type { LiveChannel } from './dispatcharr';
import { errorText } from './error-text';
import {
  HOLDING_REFERENCE_LIMIT,
  HOLDING_SAMPLE_TTL_MS,
  type HoldingFingerprint,
  type HoldingReference,
  holdingFingerprint,
  matchesHoldingScreen,
  matchingStaticHoldingScreens,
} from './holding-screens';
import {
  type PassFailureReason,
  type PassReliability,
  passFailureReason,
} from './pass-reliability';
import {
  type PlaybackReport,
  queuesPlaybackDiagnostic,
  REPORT_REPEAT_MS,
  TARGETED_SOAK_SECONDS,
} from './playback-reports';
import type { PrimaryState } from './primary-retention';
import type { ProbeResult, SoakDiagnostics, SoakResult } from './probe';
import {
  INCIDENT_HISTORY_MS,
  INCIDENT_WINDOW_MS,
  type ProviderObservation,
} from './provider-incidents';
import {
  isReorderOnly,
  type RecentReorder,
  type ReorderCause,
  type ReorderHistoryEntry,
} from './reorder-history';
import {
  SCREEN_REVIEW_LIMIT,
  SCREEN_REVIEW_TTL_MS,
  type ScreenCapture,
  type ScreenReviewGroup,
  type ScreenReviewSource,
} from './screen-capture';
import {
  SOAK_BASELINE_EVENT_LIMIT,
  SOAK_BASELINE_HOUR_MS,
  SOAK_BASELINE_HOURS,
  type SoakBaseline,
} from './soak-baseline';
import {
  observeSoakContent,
  SOAK_CONTENT_EXPIRY_MS,
  type SoakContentEvidence,
  type SoakContentSummary,
  summarizeSoakContent,
} from './soak-content';
import {
  FOLLOW_UP_VERDICTS,
  FOLLOW_UP_WORKS,
  type FollowUpVerdict,
  type FollowUpWork,
  followUpVerdict,
  type SoakFollowUp,
} from './soak-follow-ups';
import {
  LOOP_HISTORY_LIMIT,
  LOOP_HISTORY_TTL_MS,
  observeLoopHistory,
  type SoakLoopHistory,
} from './soak-loop-history';
import type { SoakVideoCoverage, SoakVisual } from './soak-visual';
import type { Leg, StabilityRecord } from './stability';
import type { TeamarrPenalty } from './teamarr-penalties';
import { pickBestVariant, type VariantVerdict, verdictStatus } from './variants';

/**
 * How many Teamarr sync attempts the history keeps. A deferral retries within
 * the hour, so this is a little over a week of an install that never pushes --
 * enough to see "deferred all week, pushed Saturday night" without keeping a
 * row per attempt forever.
 */
const TEAMARR_SYNC_LOG_ROWS = 200;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS probe_cache (
    stream_id    INTEGER NOT NULL,
    stream_hash  TEXT    NOT NULL,
    -- 0 = the stored (default-login) URL; otherwise a Dispatcharr profile id
    -- whose pattern rewrites that URL to another login. A profile's pattern
    -- being edited does not change stream_hash, so a variant row can hold a
    -- verdict for a different effective URL until its TTL expires -- bounded
    -- by the live lifetime and self-healing.
    variant_id   INTEGER NOT NULL DEFAULT 0,
    probed_at    INTEGER NOT NULL,
    alive        INTEGER NOT NULL,
    -- Materialised from the verdict json at write time: whether ffprobe saw
    -- black frames. Lets "which streams have a black variant" be answered by
    -- an aggregate instead of a full-table json_extract.
    black        INTEGER NOT NULL DEFAULT 0,
    result       TEXT    NOT NULL,
    -- Consecutive dead verdicts, reset to 0 by any alive one. Drives the
    -- backoff in deadTtlFor(). Per variant: one login dying says nothing
    -- about when another login should be rechecked.
    dead_streak  INTEGER NOT NULL DEFAULT 0,
    -- Whether this verdict was taken under the audio-only assumption (the
    -- channel counts as radio, or its group does). A probe told to expect no
    -- video and a probe told to require it can reach opposite verdicts about
    -- the same URL, so a cached row answers only the question it was asked:
    -- a reader whose assumption has flipped treats the row as stale, and the
    -- first pass after the flip re-probes. Rows written before the column
    -- existed all read 0, which is the truth -- audio-only was opt-in per
    -- group, so every verdict then in the cache was taken video-strict.
    audio_only   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (stream_id, stream_hash, variant_id)
);
CREATE INDEX IF NOT EXISTS probe_cache_probed_at ON probe_cache (probed_at);

-- Every verdict put() writes, kept for a while after the next one replaces it.
--
-- probe_cache is upserted, so it only ever answers "what is this stream now".
-- A stream that flipped dead at 19:58 and back at 20:05, or whose bitrate
-- halved on Tuesday, has already been overwritten by the time anyone asks --
-- the cache was built to decide what to probe next, not to remember. This is
-- the same verdict appended rather than replaced, written in the same
-- transaction with the same probed_at. The newest row here is the stream's
-- latest probe, which is not always the verdict verdicts() reports: that one
-- folds every row the cache holds for the stream, a hash it has moved on from
-- included, and an older hash's alive row can win.
--
-- Bounded twice: PROBE_HISTORY_PER_STREAM rows per stream, trimmed as each is
-- written, and PROBE_HISTORY_MS of age, swept during periodic maintenance. Unlike
-- quality_samples it describes a stream rather than its provenance, so it
-- goes with the stream: pruneOutside and resetData clear it as they clear
-- probe_cache. There is no variant_id: both callers of put() write pooled
-- verdicts, and the per-login rows pruneVariants sweeps predate this table.
CREATE TABLE IF NOT EXISTS probe_history (
    stream_id INTEGER NOT NULL,
    probed_at INTEGER NOT NULL, -- epoch ms, the same value written to probe_cache
    alive     INTEGER NOT NULL,
    black     INTEGER NOT NULL,
    result    TEXT    NOT NULL  -- JSON ProbeResult, as in probe_cache
);
CREATE INDEX IF NOT EXISTS probe_history_stream ON probe_history (stream_id, probed_at DESC);
CREATE INDEX IF NOT EXISTS probe_history_time   ON probe_history (probed_at);

CREATE TABLE IF NOT EXISTS runs (
    run_id           TEXT PRIMARY KEY,
    started_at       INTEGER NOT NULL,
    finished_at      INTEGER,
    outcome          TEXT,
    channels         INTEGER NOT NULL DEFAULT 0,
    probed           INTEGER NOT NULL DEFAULT 0,
    cached           INTEGER NOT NULL DEFAULT 0,
    dead             INTEGER NOT NULL DEFAULT 0,
    reordered        INTEGER NOT NULL DEFAULT 0,
    unchanged        INTEGER NOT NULL DEFAULT 0,
    assigned         INTEGER NOT NULL DEFAULT 0,
    -- Streams taken off a channel for being dead too long. Its own column
    -- rather than folded into the reorder count, because removal is the one
    -- write a pass makes that nothing puts back: the log line naming the
    -- stream ids rotates with the container, and this is what outlives it.
    removed          INTEGER NOT NULL DEFAULT 0,
    -- Channels probed under a measure-only policy and deliberately not written.
    measured         INTEGER NOT NULL DEFAULT 0,
    skipped          INTEGER NOT NULL DEFAULT 0,
    deferred         INTEGER NOT NULL DEFAULT 0,
    backlog          INTEGER NOT NULL DEFAULT 0,
    next_due_at      INTEGER,
    oldest_probed_at INTEGER,
    error            TEXT,
    failure_reason   TEXT
);
CREATE INDEX IF NOT EXISTS runs_started_at ON runs (started_at DESC);
CREATE INDEX IF NOT EXISTS runs_finished_at ON runs (finished_at) WHERE finished_at IS NOT NULL;

-- Single-row live progress. The worker and the UI are separate processes
-- sharing this database, so progress goes through SQLite (WAL) rather than
-- in-process state the UI could never see.
-- Singleton worker lock. Two workers would double-probe every stream and race
-- each other's reorders into Dispatcharr, and their progress rows would stomp
-- on one another. A rolling deploy briefly runs two, so this cannot rely on
-- replicas=1 alone.
CREATE TABLE IF NOT EXISTS worker_lock (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    owner       TEXT    NOT NULL,
    heartbeat   INTEGER NOT NULL
);

-- Settings edited in the UI. Env vars seed these; a stored value wins, so an
-- install configured by environment keeps working and a change made in the UI
-- actually takes effect.
CREATE TABLE IF NOT EXISTS settings (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS progress (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    updated_at  INTEGER NOT NULL,
    payload     TEXT    NOT NULL
);

-- "Re-check this, whatever the cache says."
--
-- A mark is one instant. Every verdict older than it is treated as expired by
-- the planner, which is deliberately the *only* thing it does: the work then
-- flows through the ordinary pass, so lane limits, the viewer pause and the EPG
-- gate all keep applying to it. A button that probed on the spot instead would
-- be a second scheduler, and the one thing this whole codebase is about is not
-- having one of those.
--
-- Stamping an instant rather than clearing rows is what makes it cancellable.
-- The verdicts are all still there, still ranking the channel, and deleting the
-- mark puts them straight back in service -- where deleting from probe_cache
-- would have thrown away the measurements and the ages the freshness numbers
-- are computed from.
CREATE TABLE IF NOT EXISTS refresh_marks (
    -- A Dispatcharr group id, or ALL_GROUPS for the whole catalogue.
    group_id   INTEGER PRIMARY KEY,
    forced_at  INTEGER NOT NULL
);

-- The same request, scoped to one channel. A table of its own rather than more
-- rows in refresh_marks because channel ids and group ids are both Dispatcharr's
-- positive integers, and sharing a key column would let channel 7 answer for
-- group 7.
CREATE TABLE IF NOT EXISTS channel_refresh_marks (
    channel_id INTEGER PRIMARY KEY,
    forced_at  INTEGER NOT NULL
);

-- Streams a person explicitly took off a channel, so auto-assign does not put
-- them back. Without this the unassign button is useless whenever
-- PODIUM_AUTO_ASSIGN is on: the stream is still matched by the alias and still
-- has a usable verdict, so the very next pass re-assigns it and the removal
-- looks like it never happened. Podium cannot tell "never added" from
-- "deliberately removed" by looking at the channel, so the decision is recorded
-- here at the moment it is made.
--
-- Deliberately permanent, and deliberately only written by the unassign
-- endpoint: a reorder that drops a stray under PODIUM_REMOVE_UNMATCHED is
-- podium's own ranking decision and must stay reversible, but a person removing
-- one stream from one channel is an instruction.
CREATE TABLE IF NOT EXISTS assign_blocks (
    channel_id INTEGER NOT NULL,
    stream_id  INTEGER NOT NULL,
    blocked_at INTEGER NOT NULL,
    PRIMARY KEY (channel_id, stream_id)
);

-- When each stream on each channel was first seen to be unclaimed by its rule.
--
-- The clock behind PODIUM_REMOVE_UNMATCHED_AFTER_MS. Removal is destructive and
-- has no undo, so it is not allowed to fire on one pass's opinion: a rule edit
-- mid-save, a provider group renamed upstream, or a catalogue fetch that came
-- back short can all make a perfectly good stream look unclaimed exactly once.
-- A row appears the first pass a stream goes unmatched, survives as long as it
-- stays that way, and is deleted the moment the rule claims it again -- so the
-- grace period measures continuous absence and a stream that flickers back into
-- the match set starts its clock over.
--
-- Written only while PODIUM_REMOVE_UNMATCHED is on. An install that never
-- removes anything has no use for the clock and should not pay to keep it.
CREATE TABLE IF NOT EXISTS unmatched_since (
    channel_id INTEGER NOT NULL,
    stream_id  INTEGER NOT NULL,
    since      INTEGER NOT NULL,
    PRIMARY KEY (channel_id, stream_id)
);

-- The managed catalogue as of the last pass that fetched it: one row per
-- (channel, slot), slot being the index in the channel's streams array, so
-- slot 0 is what Dispatcharr plays first. Provider attribution lives here and
-- nowhere else -- probe_cache keys on stream id alone, and the id -> provider
-- mapping only exists in the Dispatcharr catalogue the runner fetches and used
-- to hold in memory for the length of a pass. Without a persisted copy there is
-- no way to ask "how good are this provider's streams" after the fact, which is
-- the question the metrics endpoint exists to answer.
--
-- A single replace-all snapshot, not per-run history: one current view, rewritten
-- per pass and patched per reorder, so it never grows.
CREATE TABLE IF NOT EXISTS catalogue (
    channel_id    INTEGER NOT NULL,
    channel_name  TEXT    NOT NULL,
    slot          INTEGER NOT NULL,
    stream_id     INTEGER NOT NULL,
    provider_id   INTEGER NOT NULL,
    provider_name TEXT    NOT NULL,
    PRIMARY KEY (channel_id, slot)
);
CREATE INDEX IF NOT EXISTS catalogue_stream ON catalogue (stream_id);

-- When the snapshot above was last written as a whole, and by which pass. The
-- per-channel patches a reorder makes do not touch it: the age this carries is
-- "how long since a full catalogue refresh", which is the staleness signal.
CREATE TABLE IF NOT EXISTS catalogue_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    written_at INTEGER NOT NULL,
    run_id     TEXT
);

-- Latest successful Dispatcharr order per channel, independent of the
-- worker's full metrics catalogue and its pass boundaries.
CREATE TABLE IF NOT EXISTS catalogue_order_updates (
  channel_id INTEGER PRIMARY KEY,
  revision INTEGER NOT NULL UNIQUE,
  streams TEXT NOT NULL
);

-- The worker and HTTP routes can change the same channel from separate processes.
CREATE TABLE IF NOT EXISTS channel_order_locks (
  channel_id INTEGER PRIMARY KEY,
  owner      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_pauses (
    channel_id INTEGER PRIMARY KEY,
    paused_until INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stream_stats_locks (
  source     TEXT    NOT NULL,
  stream_id  INTEGER NOT NULL,
  owner      TEXT    NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (source, stream_id)
);

CREATE TABLE IF NOT EXISTS reorder_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id    INTEGER NOT NULL,
  channel_key   TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('worker', 'apply')),
  written_at    INTEGER NOT NULL,
  before_order  TEXT NOT NULL,
  after_order   TEXT NOT NULL,
  cause         TEXT,
  restored_at   INTEGER
);
CREATE INDEX IF NOT EXISTS reorder_history_channel ON reorder_history (channel_id, id DESC);
CREATE INDEX IF NOT EXISTS reorder_history_time ON reorder_history (written_at);

CREATE TABLE IF NOT EXISTS primary_retention (
  channel_id INTEGER PRIMARY KEY,
  state      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS primary_retention_time ON primary_retention (updated_at);

-- Measured quality kept by provenance rather than by stream identity.
--
-- probe_cache answers "what is this stream", and is deliberately thrown away
-- with the stream: pruneOutside drops verdicts for anything no longer in the
-- catalogue. On an install carrying event channels that is most of them -- a
-- fixture's streams exist for one afternoon -- so by the time "how good are
-- this provider's 1080p feeds" is worth asking, every measurement that could
-- have answered it has been swept. Probing harder does not fix that; the
-- verdict was never going to outlive the stream it described.
--
-- What generalises is not the measurement but its provenance. The stream from
-- account 4 whose name says FHD came off the same encoder as next Saturday's,
-- so (provider, tier) is a bucket worth keeping after the stream is gone,
-- and a stream nobody has ever probed can be ranked off the bucket it arrives
-- in. That is the whole point: the ranking has to be available *before* the
-- probe, because for an event stream there is no before.
--
-- Rows are individual samples, not a running mean, because the useful summary
-- is a percentile and percentiles need the distribution. They are capped per
-- bucket at SAMPLES_PER_BUCKET and trimmed oldest-first: a bucket that has
-- seen ten thousand streams is not better described by all ten thousand than
-- by its most recent few hundred, and the recent ones are the ones that
-- describe the encoder the provider is running *now*.
CREATE TABLE IF NOT EXISTS quality_samples (
    provider_id   INTEGER NOT NULL,
    -- Denormalised on purpose. The export keys on account *name* because that
    -- is what Teamarr's rules match on, and the id -> name mapping lives only
    -- in Dispatcharr -- which is exactly the thing that may not be reachable,
    -- or may have renumbered, when the export is built.
    provider_name TEXT    NOT NULL,
    -- The quality token parsed out of the stream's own name (normalize), not
    -- the measured height. Deliberately: this is the dimension a consumer can
    -- still see on an unprobed stream, so it has to be one that is legible
    -- from the name alone. The measured height goes in its own column, and the
    -- gap between the two is the lie the provider told.
    tier          TEXT    NOT NULL,
    -- The provider group the stream was imported under (its group-title).
    --
    -- Not a bucketing dimension anybody consumes -- Teamarr can only match a
    -- group on channel-source streams -- but recorded because leaving it out
    -- silently biases the dimensions that ARE consumed. An account's measured
    -- quality is really the quality of whichever groups it happens to carry,
    -- so an account selling one radio package reads as a worse video provider
    -- than it is. Measured on a live install, omitting this flipped the sign
    -- of an account's exported effect: the rules said promote where the video
    -- evidence said demote. It is here to be held constant, not to be shipped.
    group_id      INTEGER,
    group_name    TEXT    NOT NULL DEFAULT '',
    -- The channel this probe was run for, and the probing policy its group
    -- resolved to at that moment.
    --
    -- The provider group above says where a stream came from; this says what it
    -- was being ranked *for*, which is the question the export actually answers.
    -- A Teamarr rule is evaluated behind a fixture channel, so a sample taken
    -- for a film library describes a population the rule will never meet, and
    -- pooling the two makes the baseline every exported delta is quoted against
    -- a number from the wrong catalogue.
    --
    -- The policy is denormalised alongside the id for the same reason the
    -- provider name is: it is what the group was set to when the probe ran, and
    -- re-reading it later would re-judge months of history against a rule that
    -- has since been edited. Empty on rows written before this column existed,
    -- which is a third state -- unjudgeable, not out of scope -- and is
    -- reported as such rather than silently dropped.
    channel_group_id   INTEGER,
    channel_group_name TEXT NOT NULL DEFAULT '',
    policy_mode        TEXT NOT NULL DEFAULT '',
    -- The stream's name as the provider wrote it, truncated.
    --
    -- Kept because the name is the only per-stream thing a consumer can match
    -- on -- Teamarr's account and group rules are wholesale, its regex rules
    -- read this -- and because what generalises out of a name is not knowable
    -- yet. Storing the raw name rather than extracted tokens is the whole
    -- point: the token vocabulary will improve, and a stored token set freezes
    -- today's extractor while a stored name lets months of history be re-mined
    -- for nothing. Same argument as keeping samples instead of a running mean.
    stream_name        TEXT NOT NULL DEFAULT '',
    -- Radio and music feeds carry no video track at all, so their bitrate is
    -- an audio bitrate: a few hundred kbps that means "fine" rather than
    -- "throttled". Pooled into a video model they read as catastrophic, and on
    -- a real install they were 30% of the untagged tier. Kept rather than
    -- dropped -- Podium ranks these streams on their own terms and a prior for
    -- them is worth having -- but kept separable.
    audio_only    INTEGER NOT NULL DEFAULT 0,
    sampled_at    INTEGER NOT NULL,
    alive         INTEGER NOT NULL,
    black         INTEGER NOT NULL,
    bitrate_kbps  INTEGER NOT NULL,
    -- Whether that bitrate came from reading the stream or from a container
    -- that declared one. Only measured values feed the percentiles; live TS
    -- rarely declares a bitrate, and averaging in the ones that do biases the
    -- bucket towards whichever streams happened to be muxed with metadata.
    measured      INTEGER NOT NULL,
    height        INTEGER NOT NULL,
    fps           REAL    NOT NULL,
    -- The codec ffprobe actually found, not the one the name claims.
    --
    -- Here because bitrate is only comparable within a codec. HEVC carries
    -- roughly the same picture in roughly half the bits, so a bitrate ranking
    -- reads an HEVC feed as materially worse than an H.264 one it is in fact
    -- equal to. That is tolerable while codec is invisible and every bucket
    -- mixes them evenly; it stops being tolerable the moment a name token like
    -- [H265] gets mined into a rule, because then the export states the
    -- confound as a fact and applies it to every provider.
    --
    -- Recording the measured codec is the way out, and it is the same move the
    -- rest of this table makes: the name says HEVC, the probe knows. Empty on
    -- every row written before this column existed, so consumers must treat ''
    -- as unknown rather than as a codec.
    video_codec   TEXT    NOT NULL DEFAULT ''
);
-- The Teamarr rule set to check each pass against, and what the checks found.
--
-- A pass is the only moment the comparison can be made at all. Teamarr's rules
-- are evaluated against streams, Podium's verdict describes the same stream, and
-- for a fixture channel both exist for one afternoon: pruneOutside sweeps the
-- verdict when the stream leaves the catalogue, so by Monday there is nothing
-- left to compare and the question "did my rules serve the right stream on
-- Saturday" has no answer anywhere. Running the check while the verdicts are hot
-- and keeping the result is the only way that question survives the fixture.
--
-- The rule set is stored because the check has to run unattended. It arrives by
-- upload -- there is no way to read it out of Teamarr -- so the last one
-- uploaded is the one every later pass is measured against, and the date it
-- arrived is reported next to the findings.
CREATE TABLE IF NOT EXISTS teamarr_rules (
    id           INTEGER PRIMARY KEY CHECK (id = 1),
    rules        TEXT    NOT NULL,
    generated    TEXT    NOT NULL DEFAULT '[]',
    uploaded_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS teamarr_rule_locks (
  target TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS teamarr_penalties (
  target TEXT NOT NULL,
  stream_id INTEGER NOT NULL,
  record TEXT NOT NULL,
  PRIMARY KEY (target, stream_id)
);

CREATE TABLE IF NOT EXISTS teamarr_penalty_controls (
  target TEXT NOT NULL,
  stream_id INTEGER NOT NULL,
  stream_hash TEXT NOT NULL,
  suppressed_at INTEGER NOT NULL,
  exempt INTEGER NOT NULL,
  PRIMARY KEY (target, stream_id, stream_hash)
);

CREATE TABLE IF NOT EXISTS teamarr_penalty_audit (
  target TEXT PRIMARY KEY,
  checked_at INTEGER NOT NULL,
  status TEXT NOT NULL
);

-- What the last push to Teamarr did, including the ones that declined to write.
--
-- One row, overwritten. A refusal is the interesting case and the one with no
-- other trace: a push that declines leaves Teamarr byte-identical, so without
-- this the only evidence a scheduled sync ran at all -- and chose not to act --
-- is a log line that has long since rotated.
CREATE TABLE IF NOT EXISTS teamarr_sync (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    ran_at      INTEGER NOT NULL,
    outcome     TEXT    NOT NULL
);

-- Every sync attempt the install has made lately, one row each, oldest dropped.
--
-- teamarr_sync above keeps only the latest outcome, which answers "what did the
-- last attempt do" and nothing else. The questions that need history -- when
-- did a push last actually happen, how often is the thin-coverage guard
-- deferring, has a scheduled sync been silently failing all week -- are the
-- ones the metrics answer, and the metrics are derived from the database, so
-- the database is where the trail has to live. The outcome flags are pulled
-- out into columns because a GROUP BY over three integers is the whole query.
CREATE TABLE IF NOT EXISTS teamarr_sync_log (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    ran_at   INTEGER NOT NULL,
    pushed   INTEGER NOT NULL,
    deferred INTEGER NOT NULL,
    failed   INTEGER NOT NULL,
    outcome  TEXT    NOT NULL
);

-- Lifetime counters, durable against the pruning of everything they count.
--
-- The runs table is trimmed to RUN_HISTORY_MS and teamarr_sync_log to its
-- newest few hundred rows, so a total computed over those tables walks
-- backwards as rows age out -- and a Prometheus counter that decreases is a
-- rate() poison: the reset it implies never happened. These rows are the
-- counter's memory instead, incremented as each run finishes and each sync is
-- recorded, and seeded once from whatever history is retained so an upgrade
-- does not read as a reset. The INSERT OR IGNORE seeds are re-executed on
-- every boot and no-op once the keys exist, so a later boot can never
-- double-count.
CREATE TABLE IF NOT EXISTS lifetime_totals (
    key TEXT PRIMARY KEY,
    n   INTEGER NOT NULL DEFAULT 0
);

-- One row per *distinct* check result, not per pass that ran one.
--
-- A pass runs the check whenever a rule set has been uploaded, which on a
-- settled install is every couple of minutes and around 500 times a day -- all
-- of them saying the same thing. Storing each would put a row and a fresh copy
-- of every miss on disk to record that nothing had changed since the last one;
-- measured on a live install it was 2,658 checks and 137,571 misses inside six
-- days, on course for roughly a million rows against the 90-day window.
--
-- So an identical result updates the row it repeats instead of inserting after
-- it: repeated counts the passes that agreed and last_checked_at says when it
-- was last confirmed. The history then reads as the sequence of things that
-- changed, which is what anybody scrolling it is looking for anyway.
CREATE TABLE IF NOT EXISTS rule_checks (
    checked_at      INTEGER PRIMARY KEY,
    run_id          TEXT,
    -- Digest of the summary and the miss set: what "identical" means above.
    fingerprint     TEXT    NOT NULL DEFAULT '',
    -- Further passes that reached the same result. 0 means seen once.
    repeated        INTEGER NOT NULL DEFAULT 0,
    last_checked_at INTEGER,
    channels        INTEGER NOT NULL,
    agreed          INTEGER NOT NULL,
    -- The same counts over the channels Teamarr actually orders, which is the
    -- population its rules are evaluated on and the one worth reading first.
    managed_channels   INTEGER NOT NULL DEFAULT 0,
    managed_agreed     INTEGER NOT NULL DEFAULT 0,
    managed_dead_first INTEGER NOT NULL DEFAULT 0,
    managed_gap_kbps   INTEGER NOT NULL DEFAULT 0,
    disagreed       INTEGER NOT NULL,
    ambiguous       INTEGER NOT NULL,
    dead_first      INTEGER NOT NULL,
    gap_kbps        INTEGER NOT NULL,
    approximate     INTEGER NOT NULL,
    rules_evaluated INTEGER NOT NULL,
    rules_skipped   INTEGER NOT NULL
);

-- The disagreements themselves, which is the half worth reading.
--
-- Only the disagreements: an agreeing channel is fully described by the counts
-- above, and storing every channel every pass would write the whole catalogue
-- to disk hourly to record that nothing was wrong.
CREATE TABLE IF NOT EXISTS rule_check_misses (
    checked_at       INTEGER NOT NULL,
    channel_id       INTEGER NOT NULL,
    channel_name     TEXT    NOT NULL,
    managed          INTEGER NOT NULL DEFAULT 0,
    teamarr_stream   INTEGER NOT NULL,
    teamarr_name     TEXT    NOT NULL,
    teamarr_provider TEXT    NOT NULL,
    teamarr_points   INTEGER NOT NULL,
    teamarr_bitrate  INTEGER NOT NULL,
    teamarr_alive    INTEGER NOT NULL,
    teamarr_black    INTEGER NOT NULL,
    -- The rules that scored Teamarr's pick, as JSON: the blame line. Kept with
    -- the miss because the rule set is editable, so re-deriving it later would
    -- explain a past miss with a rule that was not in force when it happened.
    teamarr_matched  TEXT    NOT NULL DEFAULT '[]',
    podium_stream    INTEGER NOT NULL,
    podium_name      TEXT    NOT NULL,
    podium_provider  TEXT    NOT NULL,
    podium_bitrate   INTEGER NOT NULL,
    gap_kbps         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rule_check_misses_at ON rule_check_misses (checked_at DESC);

-- How long each stream actually held, from watching Dispatcharr watch it.
--
-- One row per *leg*: a continuous span in which one stream served one channel
-- session, closed when Dispatcharr failed over, the viewer retuned, or the
-- session ended. Written by the worker's status poller, never by a pass --
-- this is the one table here whose contents come from observing real viewing
-- rather than from probing. See stability.ts for what is and is not charged
-- against a stream, and why a session merely ending is charged to nobody.
--
-- Legs rather than a running per-stream mean, for the reason quality_samples
-- keeps samples: the useful summary is a rate over a window, and a stored mean
-- freezes the choice of window forever. It costs little -- a leg is written
-- only when one ends, so an install nobody is watching writes nothing at all,
-- and a heavy evening's viewing is a few dozen rows.
--
-- ended is the column the whole thing turns on and is deliberately kept
-- rather than folded into a boolean: failover is evidence the feed broke,
-- gone is a session that stopped for reasons this process cannot see, and
-- collapsing the two would let every channel anyone ever switches off read as
-- a stream that failed.
CREATE TABLE IF NOT EXISTS stream_legs (
    stream_id   INTEGER NOT NULL,
    -- Which channel it was serving. Not used by the ranking -- a stream's
    -- stability is a property of the stream -- but kept because "which channel
    -- was this happening on" is the first question anyone asks of a bad row,
    -- and the catalogue that could answer it later may have moved on.
    --
    -- The key is the status endpoint's own identifier, a uuid, and is always
    -- present because the poller needs no catalogue to read one. The numeric
    -- id is null until something has fetched the channels that could resolve
    -- it, which is why it is nullable and the key is not.
    channel_key TEXT    NOT NULL,
    channel_id  INTEGER,
    started_at  INTEGER NOT NULL,
    ended_at    INTEGER NOT NULL,
    watched_ms  INTEGER NOT NULL,
    stalled_ms  INTEGER NOT NULL,
    stalls      INTEGER NOT NULL,
    -- 'failover' | 'dropped' | 'retune' | 'gone' | 'drain'; the first two are
    -- the ones that count against the stream. See BREAKING_ENDS.
    ended       TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS stream_legs_stream ON stream_legs (stream_id, ended_at);

-- "Soak these, when there is room."
--
-- The same bargain refresh_marks strikes, for the same reason. A soak holds a
-- provider connection for minutes, so a button that ran one on the spot would
-- be a second scheduler -- one that knows nothing about lane limits, the pause
-- while somebody is watching, or how many connections the account has. It would
-- also be a three-minute HTTP request, which most ingresses cut off long before
-- it answers. So the button writes rows and returns; the ordinary pass drains
-- them under every gate it already applies.
--
-- Keyed on stream_id alone, so asking twice is idempotent: a group and one of
-- its channels both queued leaves one row per stream, not two. queued_at is the
-- drain order, oldest first, so an earlier request is not starved by a later
-- one over a catalogue that takes several nights to cover.
--
-- source separates the two callers for reporting only -- 'manual' is somebody
-- pressing a button, 'sweep' is the nightly window filling spare capacity. The
-- drain treats them alike; what differs is that a sweep only ever enqueues
-- inside its window, where a manual request waits for capacity and nothing else.
CREATE TABLE IF NOT EXISTS soak_requests (
    stream_id  INTEGER PRIMARY KEY,
    channel_id INTEGER,
    queued_at  INTEGER NOT NULL,
    -- 'manual' | 'now' | 'sweep'. See SoakSource.
    source     TEXT    NOT NULL DEFAULT 'manual',
    -- How long this one should be held open, overriding PODIUM_SOAK_SECONDS.
    --
    -- Per row rather than per pass because the useful baseline run and the
    -- useful routine one are different lengths: a first sweep of a whole
    -- catalogue at three minutes a stream is over half a day of wall clock,
    -- where the same sweep at sixty seconds is a night and still catches a feed
    -- that dies at forty. NULL means "whatever the setting says", which is what
    -- every row queued before this existed meant.
    seconds    INTEGER
);
CREATE INDEX IF NOT EXISTS soak_requests_queued ON soak_requests (queued_at);

CREATE TABLE IF NOT EXISTS provider_observations (
    source TEXT NOT NULL,
    provider_id INTEGER NOT NULL,
    profile_id INTEGER NOT NULL,
    route TEXT NOT NULL,
    stream_id INTEGER NOT NULL,
    channel_id INTEGER NOT NULL,
    bucket INTEGER NOT NULL,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    PRIMARY KEY (source, provider_id, profile_id, route, stream_id, bucket)
);
CREATE INDEX IF NOT EXISTS provider_observations_at ON provider_observations (at);

CREATE TABLE IF NOT EXISTS soak_follow_ups (
    key TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    work TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    first_started_at INTEGER,
    finished_at INTEGER,
    verdict TEXT,
    superseded_at INTEGER
);
CREATE INDEX IF NOT EXISTS soak_follow_ups_due ON soak_follow_ups (due_at);
CREATE INDEX IF NOT EXISTS soak_follow_ups_scope ON soak_follow_ups (scope, work);

CREATE TABLE IF NOT EXISTS playback_reports (
    id           INTEGER PRIMARY KEY,
    channel_id   INTEGER NOT NULL,
    stream_id    INTEGER,
    symptom      TEXT    NOT NULL,
    reported_at  INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    occurrences  INTEGER NOT NULL DEFAULT 1,
    cancelled    INTEGER NOT NULL DEFAULT 0,
    result       TEXT
);
CREATE INDEX IF NOT EXISTS playback_reports_channel ON playback_reports (channel_id, last_seen_at);
CREATE INDEX IF NOT EXISTS playback_reports_stream ON playback_reports (stream_id);
CREATE INDEX IF NOT EXISTS playback_reports_time ON playback_reports (last_seen_at);

CREATE TABLE IF NOT EXISTS holding_screen_references (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    label           TEXT NOT NULL,
    fingerprint     TEXT NOT NULL,
    kind            TEXT NOT NULL,
    captured_at     INTEGER NOT NULL,
    enabled         INTEGER NOT NULL DEFAULT 1,
    last_matched_at INTEGER
);

CREATE TABLE IF NOT EXISTS screen_review (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    stream_id   INTEGER NOT NULL,
    captured_at INTEGER NOT NULL,
    source      TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    png         BLOB
);

CREATE TABLE IF NOT EXISTS viewer_diagnostic_signals (
    stream_id  INTEGER PRIMARY KEY,
    matched_at INTEGER NOT NULL
);

-- The latest completed active measurement for each stream. The stability ledger
-- keeps every leg for ranking; this small summary lets the channel editor show
-- the result of one soak without guessing its boundaries from those legs.
CREATE TABLE IF NOT EXISTS soak_results (
    stream_id    INTEGER PRIMARY KEY,
    completed_at INTEGER NOT NULL,
    held_ms      INTEGER NOT NULL,
    drops        INTEGER NOT NULL,
    failed_dials INTEGER NOT NULL,
    unreachable  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS soak_results_completed_at ON soak_results (completed_at);
CREATE TABLE IF NOT EXISTS soak_baseline (
    hour INTEGER NOT NULL,
    measure TEXT NOT NULL,
    value INTEGER NOT NULL,
    PRIMARY KEY (hour, measure)
);
CREATE TABLE IF NOT EXISTS soak_baseline_programmes (
    programme TEXT PRIMARY KEY,
    last_eligible_hour INTEGER NOT NULL,
    last_attempted_hour INTEGER NOT NULL,
    last_adequate_hour INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS soak_baseline_programmes_hour ON soak_baseline_programmes (last_eligible_hour);
CREATE TABLE IF NOT EXISTS soak_loop_history (
    source TEXT NOT NULL,
    stream_id INTEGER NOT NULL,
    stream_hash TEXT NOT NULL,
    programme TEXT,
    observed_at INTEGER NOT NULL,
    summary TEXT NOT NULL,
    PRIMARY KEY (source, stream_id)
);
CREATE INDEX IF NOT EXISTS soak_loop_history_observed_at ON soak_loop_history (observed_at);
CREATE TABLE IF NOT EXISTS scoped_content_evidence (
    source       TEXT NOT NULL,
    stream_id    INTEGER NOT NULL,
    stream_hash  TEXT NOT NULL,
    scope        TEXT NOT NULL,
    observed_at  INTEGER NOT NULL,
    evidence     TEXT NOT NULL,
    PRIMARY KEY (source, stream_id)
);
CREATE INDEX IF NOT EXISTS scoped_content_observed_at ON scoped_content_evidence (observed_at);
CREATE TABLE IF NOT EXISTS published_content_stats (
    source    TEXT NOT NULL,
    stream_id INTEGER NOT NULL,
    PRIMARY KEY (source, stream_id)
);
CREATE TABLE IF NOT EXISTS attention_holds (
    channel_key TEXT NOT NULL,
    kind        TEXT NOT NULL,
    until       INTEGER,
    PRIMARY KEY (channel_key, kind)
);
CREATE TABLE IF NOT EXISTS shared_claim_acknowledgments (
    source    TEXT NOT NULL,
    stream_id INTEGER NOT NULL,
    claim_key TEXT NOT NULL,
    PRIMARY KEY (source, stream_id)
);
CREATE INDEX IF NOT EXISTS stream_legs_ended_at ON stream_legs (ended_at);

-- Dispatcharr's own account of a stream failure, between webhook and ledger.
--
-- Connect deliveries land here from the web half, which has no tracker to fold
-- them into -- the stability tracker lives in the worker, and both halves share
-- this database and nothing else. The worker drains the table on the same
-- ten-second timer that samples /proxy/ts/status, folds each row into the
-- tracker, and the row is deleted in the same transaction: a message, not a
-- record. The leg the event produced is the durable thing, in stream_legs.
--
-- One row per delivery rather than upserting per channel: two switches can
-- land between drains (A->B->C), and folding them in arrival order is what
-- keeps the intermediate leg chargeable at all.
CREATE TABLE IF NOT EXISTS connect_events (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    -- 'stream_switch' | 'channel_error' -- the two event types the ledger
    -- reads. Diagnostic buffering events only go into delivery history.
    event              TEXT    NOT NULL,
    -- The channel uuid, spelled as /proxy/ts/status spells its keys, so the
    -- worker's tracker finds the open leg without a catalogue.
    channel_key        TEXT    NOT NULL,
    stream_id          INTEGER,
    previous_stream_id INTEGER,
    -- The switch reason verbatim ('buffering_timeout', 'manual', ...); '' when
    -- the event carries none, as channel_error does not.
    reason             TEXT    NOT NULL DEFAULT '',
    received_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS connect_events_received ON connect_events (received_at);

CREATE TABLE IF NOT EXISTS live_playback_snapshot (
    id            INTEGER PRIMARY KEY CHECK (id = 1),
    source        TEXT NOT NULL,
    sampled_at    INTEGER NOT NULL,
    channels_json TEXT NOT NULL
);

-- Observability is deliberately separate from the consumed event queue.
-- Totals start on upgrade; old deliveries cannot be reconstructed from legs.
CREATE TABLE IF NOT EXISTS connect_activity (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    tracking_since INTEGER NOT NULL,
    accepted INTEGER NOT NULL DEFAULT 0,
    rejected INTEGER NOT NULL DEFAULT 0,
    last_received_at INTEGER,
    last_rejected_at INTEGER,
    last_rejection TEXT,
    sync_errors INTEGER NOT NULL DEFAULT 0,
    last_sync_at INTEGER,
    last_sync_success_at INTEGER,
    sync_error TEXT,
    sync_wanted INTEGER NOT NULL DEFAULT 0,
    sync_podium_url TEXT NOT NULL DEFAULT '',
    sync_dispatcharr_url TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO connect_activity (id, tracking_since)
    VALUES (1, CAST(strftime('%s', 'now') AS INTEGER) * 1000);
CREATE TABLE IF NOT EXISTS connect_delivery_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event TEXT NOT NULL,
    channel_key TEXT,
    channel_name TEXT,
    stream_id INTEGER,
    previous_stream_id INTEGER,
    reason TEXT NOT NULL DEFAULT '',
    received_at INTEGER NOT NULL,
    status INTEGER NOT NULL,
    error TEXT,
    speed REAL,
    empty_for_seconds REAL,
    since_last_buffering_seconds REAL,
    viewer_source TEXT
);
CREATE INDEX IF NOT EXISTS connect_delivery_history_received
    ON connect_delivery_history (received_at);

-- Which webhook transitions have already been announced.
--
-- The degraded-channel sweep is diff-based: a channel is announced when it
-- *enters* the down state and recovered when it leaves it, which needs last
-- sweep's answer to compare against. That answer survives here rather than in
-- the worker's memory, so a restart mid-outage does not re-announce every
-- down channel and a recovery that happened while the worker was down is
-- announced at the next pass instead of being lost. The value column carries
-- the channel name as it was when the row was written, because a recovery has
-- to be able to name a channel the catalogue may no longer carry.
CREATE TABLE IF NOT EXISTS notify_state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    at    INTEGER NOT NULL
);

DROP INDEX IF EXISTS quality_samples_bucket;
CREATE INDEX IF NOT EXISTS quality_samples_partition
    ON quality_samples (provider_id, tier, policy_mode, sampled_at DESC);
CREATE INDEX IF NOT EXISTS quality_samples_time
    ON quality_samples (sampled_at);
`;

/**
 * How far back the stability ledger looks, for both scoring and retention.
 *
 * Two weeks. Long enough for an evening's viewing here and there to add up to
 * evidence, short enough that it describes the provider's feed as it is now
 * rather than as it was last season -- the same reason `quality_samples` trims
 * to its most recent few hundred per bucket. A stream that flapped a fortnight
 * ago and has behaved since is not punished for it: the old failures age out
 * while the new watch time does not.
 */
export const STABILITY_HISTORY_MS = 14 * 86_400_000;

/**
 * Which drain takes a request, and when.
 *
 * `manual` -- a stream, channel or group somebody asked about. Runs whenever a
 * pass has spare capacity, at any hour: somebody is waiting for the answer and
 * it is a handful of streams.
 *
 * `sweep` -- the nightly planner's own choices, and the whole-catalogue button.
 * Waits for `PODIUM_SOAK_WINDOW`, because it is days of provider connection
 * time and draining it through a weekday afternoon is the one way this feature
 * could run away with an account.
 *
 * `now` -- the whole catalogue, deliberately un-gated, for an operator who
 * knows the house is empty and wants a baseline tonight rather than over the
 * next fortnight. It ignores the window and takes the same generous per-pass
 * budget a window sweep gets. It does *not* ignore anything that protects a
 * viewer: `pauseWhenWatching`, the yielded providers and the reserve all still
 * apply, because those are decided by `laneLimits` long before the queue is
 * read. The only thing it overrides is the clock.
 */
export type SoakSource = 'manual' | 'now' | 'sweep' | 'diagnostic' | 'viewer_failure';

/** One stream waiting to be soaked. */
export interface SoakRequest {
  streamId: number;
  channelId?: number | null;
  streamHash?: string | null;
  /** Overrides PODIUM_SOAK_SECONDS for this row; omitted means use the setting. */
  seconds?: number | null;
}

export interface StoredSoakRequest extends SoakRequest {
  channelId: number | null;
  seconds: number | null;
  queuedAt: number;
  source: SoakSource;
  reportedLoop?: true;
  startedAt?: number;
  pendingReport?: true;
}

/** The last fully completed active soak for a stream. */
export interface StoredSoakResult {
  diagnostics?: SoakDiagnostics;
  contentHealth?: SoakContentSummary;
  observationId?: string;
  previousVideo?: StoredVideoObservation;
  holdingScreenMatch?: { label: string; observedAt: number };
  streamId: number;
  completedAt: number;
  heldMs: number;
  drops: number;
  failedDials: number;
  unreachable: boolean;
}

interface StoredVideoObservation {
  observationId: string;
  completedAt: number;
  coverage: SoakVideoCoverage;
  visual?: SoakVisual;
}

export interface StoredPlaybackReport extends PlaybackReport {
  id: number;
  reportedAt: number;
  lastSeenAt: number;
  occurrences: number;
  status: 'suggested' | 'queued' | 'running' | 'complete' | 'cleared';
  result?: StoredSoakResult;
  holdingSampleAt?: number;
}

interface StagedHoldingSample {
  fingerprint: HoldingFingerprint;
  streamHash: string;
}

/** A sanitized delivery; only ledger events are queued for folding. */
export interface ConnectEventRow {
  event: ConnectEventName;
  channelName?: string;
  channelKey: string;
  streamId: number | null;
  previousStreamId: number | null;
  reason: string;
  buffering?: BufferingMetrics;
  receivedAt: number;
}

/**
 * The `group_id` a whole-catalogue refresh is stored under.
 *
 * Negative because Dispatcharr's ids are positive, so it cannot collide with a
 * real group, and in the same table as the per-group marks so one read answers
 * both questions.
 */
export const ALL_GROUPS = -1;

/** Outstanding re-check requests. */
export interface RefreshMarks {
  /** The whole-catalogue mark, if one is set. */
  all: number | null;
  /** Per-group marks, by group id. */
  byGroup: Map<number, number>;
  /** Per-channel marks, by channel id. */
  byChannel: Map<number, number>;
}

export const NO_MARKS: RefreshMarks = { all: null, byGroup: new Map(), byChannel: new Map() };

/** The configurable half of the database, as a backup bundle carries it. */
export interface ConfigSnapshot {
  settings: Record<string, string>;
  teamarrRules: { rules: unknown[]; uploadedAt: number } | null;
  assignBlocks: Array<{ channelId: number; streamId: number; blockedAt: number }>;
}

/**
 * The instant a channel was last told to re-check from scratch.
 *
 * The latest of the marks that can cover it -- the catalogue's, its group's and
 * its own -- and 0 when none does, so a caller compares `probedAt <= forcedAt`
 * unconditionally rather than branching on whether a mark exists, since no real
 * verdict is stamped at or before the epoch. A channel with no group at all is
 * still covered by a whole-catalogue mark; it is in the catalogue.
 */
export function forcedAtFor(
  marks: RefreshMarks,
  groupId: number | null | undefined,
  channelId?: number,
): number {
  let forcedAt = marks.all ?? 0;
  if (groupId !== null && groupId !== undefined) {
    forcedAt = Math.max(forcedAt, marks.byGroup.get(groupId) ?? 0);
  }
  if (channelId !== undefined) {
    forcedAt = Math.max(forcedAt, marks.byChannel.get(channelId) ?? 0);
  }
  return forcedAt;
}

export interface Progress {
  runId: string | null;
  phase: 'idle' | 'fetching' | 'planning' | 'probing' | 'soaking' | 'paused' | 'done' | 'failed';
  startedAt: number | null;
  probed: number;
  total: number;
  dead: number;
  reordered: number;
  /** Channels checked and found already in the right order. */
  unchanged: number;
  /**
   * Channels probed under a measure-only policy, whose order was withheld.
   *
   * Optional because a pass that has not reached the writing phase has no
   * answer yet, and a zero there would read as "none" rather than "not known".
   */
  measured?: number;
  cached: number;
  deferred: number;
  /**
   * Streams waiting for a probe, and when the next verdict expires.
   *
   * Both count only streams a pass could actually probe -- matched by a rule
   * and on an eligible channel. The cache as a whole cannot answer this: a
   * verdict on an excluded channel expires like any other and is never
   * refreshed, so a cache-wide number would report work that never happens.
   */
  backlog: number;
  /**
   * Verdicts a re-check request has retired and not yet replaced -- the honest
   * "still to go" for the banner, and unlike `backlog` it includes channels
   * the EPG gate is holding back, whose verdicts are retired but cannot be
   * probed until something airs. Absent on a row from an older worker, and
   * zero whenever no request is outstanding.
   */
  retired?: number;
  /**
   * The soak phase, while one is running.
   *
   * Its own counters rather than reusing `probed`/`total`, because the two
   * measure different work at different scales: a pass probes hundreds of
   * streams at seconds each and soaks tens of them at minutes each, and folding
   * them into one bar makes both unreadable. All three are absent on a pass
   * that is not soaking, which is how the view knows not to draw the block
   * rather than drawing an empty one.
   */
  soaked?: number;
  soakTotal?: number;
  /** Drops recorded so far this phase -- the reason anybody watches it. */
  soakDrops?: number;
  soakVideo?: { checked: number; suspected: number; incomplete: number };
  soakDeferred?: string;
  soakHolds?: {
    runnable?: number;
    retired?: number;
    total: number;
    requests: Array<{ streamId: number; reason: string; retryAt: number | null }>;
  };
  dueAt: number | null;
  heldBack: Record<string, number>;
  lanes: Array<{
    id: number;
    name: string;
    limit: number;
    /** Probes that returned a verdict this run, alive or dead (reads as progress). */
    done: number;
    /** Probes that came back dead. Absent on a row from an older worker. */
    dead?: number;
    /** Probes that errored rather than returning a verdict -- an actual failure. */
    failed: number;
    queued: number;
    /**
     * Channels this lane is probing right now.
     *
     * The runner has always emitted this and the progress view has always read
     * it; the type simply never declared it, which slipped through because it
     * arrives from a function return rather than an object literal.
     */
    current: string[];
  }>;
  /**
   * Streams the pass holds open per lane, keyed `provider:profile`
   * (`laneKey`), updated on every probe the pass starts and finishes.
   *
   * This is the pass's side of the provider-capacity bargain: a manual check
   * reads it alongside the phase and charges it to the lane before offering
   * slots, so a lane the pass is working is not offered at its paper cap.
   * Absent on a row from an older worker, and on any row whose pass is not
   * probing -- every hold is released when its probe lands.
   */
  laneHolds?: Record<string, number>;
  message: string;
  /**
   * When the next pass is due, and the cadence and target it is working to.
   *
   * Without these the UI could say what a run *did* but never when the next one
   * happens, which makes a paced trickle look like a loop firing at random.
   */
  nextRunAt: number | null;
  tickMs: number;
  maxAgeMs: number;
  /**
   * The least-recently probed *managed* stream, or null before the first pass.
   *
   * The cache-wide MIN(probed_at) also counts verdicts on excluded, unmatched,
   * or removed streams that the pacer never rechecks, so it drifts past the
   * target whatever the real freshness. This is that number restricted to the
   * streams the worker actually manages (matched + eligible), sourced from
   * `plan()` -- the same set `backlog` and `dueAt` already describe. Absent on a
   * progress row written by an older worker, so readers fall back to the cache.
   */
  oldestManagedProbedAt?: number | null;
  updatedAt: number;
}

/**
 * Beyond this with no heartbeat, the worker holding the lock is considered gone.
 *
 * One definition for the lock's own takeover window, the health endpoint, the
 * metrics gauge and the progress page, so the four cannot disagree about
 * whether a worker is alive. Generous next to the 30s heartbeat interval: a
 * missed beat under load is not an outage.
 */
export const STALE_LOCK_MS = 120_000;

/**
 * How long a writer waits for another writer's transaction before giving up.
 *
 * Podium runs two processes against one database file: the web server and the
 * worker. WAL lets them read while one writes, but it does not queue writers --
 * SQLite's default `busy_timeout` is 0, so the *instant* the worker is inside a
 * write transaction, a settings save or an on-demand check from the web half
 * throws `SQLITE_BUSY: database is locked` rather than waiting the millisecond
 * or two the worker needs to finish. Nothing in the app retries that, so it
 * surfaces as a 500 on a button press with no explanation.
 *
 * Five seconds covers ordinary writes, including a restore of a few hundred
 * rows, and is shorter than a request timeout. Maintenance VACUUM is the
 * exception: it holds the write lock for the entire rebuild. If it outlasts
 * the timeout, a waiting web write can fail with SQLITE_BUSY and return a 500.
 */
export const BUSY_TIMEOUT_MS = 5_000;

/**
 * How much run history to keep.
 *
 * One row per pass, and nothing reads further back than a day: the progress
 * page asks for the last 30 rows, a 24-hour tally and a 24-hour activity
 * series. A month is generous enough to answer "what did it do last week" by
 * hand and still bounds a table that would otherwise grow for the life of the
 * install -- a pass a minute is half a million rows a year.
 */
export const RUN_HISTORY_MS = 30 * 86_400_000;

/**
 * How long a stream's past verdicts are kept in `probe_history`.
 *
 * A month, the same as run history: long enough to look back at "when did it
 * start dying" a week or two after the fact. On the default TTLs a healthy
 * stream is reprobed daily, so this is the bound that bites for most streams:
 * thirty-odd rows each.
 */
export const PROBE_HISTORY_MS = 30 * 86_400_000;

/**
 * How many past verdicts `probe_history` keeps per stream, newest first.
 *
 * The bound for the streams probed far more often than daily -- a stream
 * whose bitrate ffprobe could not read is retried every half hour, and the
 * channel editor's check probes on demand -- which an age bound alone would
 * let grow by the thousand. A hundred is still two days of half-hourly probes.
 * Trimmed as each verdict is written, so the table never holds more than this
 * times the number of streams.
 */
export const PROBE_HISTORY_PER_STREAM = 100;

export const REORDER_HISTORY_MS = 30 * 86_400_000;
export const REORDER_HISTORY_PER_CHANNEL = 20;
export const RECENT_REORDERS_LIMIT = 100;
// Longer than a Dispatcharr channel read (including retries and JWT refresh)
// plus one write. Renew immediately before the write, in case the read stalled.
const CHANNEL_ORDER_LOCK_MS = 15 * 60_000;
const STREAM_STATS_LOCK_MS = 5 * 60_000;

interface ReorderHistoryRow {
  id: number;
  source: ReorderHistoryEntry['source'];
  written_at: number;
  before_order: string;
  after_order: string;
  cause: string | null;
  restored_at: number | null;
}

function reorderHistoryEntry(row: ReorderHistoryRow): ReorderHistoryEntry {
  return {
    id: row.id,
    source: row.source,
    at: row.written_at,
    before: JSON.parse(row.before_order) as number[],
    after: JSON.parse(row.after_order) as number[],
    cause: row.cause ? (JSON.parse(row.cause) as ReorderCause) : null,
    restoredAt: row.restored_at,
  };
}

const SQLITE_VACUUM_MIN_FREE_PAGES = 256;
const SQLITE_VACUUM_MIN_FREE_RATIO = 0.15;

export const IDLE_PROGRESS: Progress = {
  runId: null,
  phase: 'idle',
  startedAt: null,
  probed: 0,
  total: 0,
  dead: 0,
  reordered: 0,
  unchanged: 0,
  cached: 0,
  deferred: 0,
  backlog: 0,
  dueAt: null,
  heldBack: {},
  lanes: [],
  message: '',
  nextRunAt: null,
  tickMs: 0,
  maxAgeMs: 0,
  oldestManagedProbedAt: null,
  updatedAt: 0,
};

export interface RunRow {
  run_id: string;
  started_at: number;
  finished_at: number | null;
  outcome: RunOutcome | null;
  channels: number;
  probed: number;
  cached: number;
  dead: number;
  reordered: number;
  unchanged?: number;
  /** Streams taken off a channel for being dead too long. */
  removed?: number;
  skipped: number;
  deferred?: number;
  backlog?: number;
  next_due_at?: number | null;
  oldest_probed_at?: number | null;
  error: string | null;
  failure_reason: PassFailureReason | null;
}

type RunOutcome = 'running' | 'completed' | 'failed' | 'interrupted';

/**
 * What the cache says about the library as a whole.
 *
 * The progress page used to answer only "what is this pass doing", which on a
 * settled install is "nothing, again" once a minute. These are the numbers that
 * are still interesting when there is no work to do: how much is alive, how
 * stale it is getting, and when anything next falls due.
 */
export interface CacheHealth {
  total: number;
  alive: number;
  dead: number;
  oldestProbedAt: number | null;
  newestProbedAt: number | null;
  /** Verdicts already past their TTL: the work the next pass would pick up. */
  due: number;
  /** When the earliest verdict expires. Null when the cache is empty. */
  nextDueAt: number | null;
  /** Verdict ages in coarse buckets, so freshness reads as a distribution. */
  ages: { hour: number; sixHours: number; day: number; older: number };
}

export interface RunStats {
  passes: number;
  /** Passes that actually probed or rewrote something. */
  working: number;
  probed: number;
  dead: number;
  reordered: number;
  failed: number;
  interrupted: number;
}

/** One hour of run history, for the activity chart. */
export interface ActivityBucket {
  from: number;
  probed: number;
  dead: number;
}

/** One (channel, slot) entry of the persisted catalogue snapshot. */
export interface CatalogueRow {
  channelId: number;
  channelName: string;
  slot: number;
  streamId: number;
  providerId: number;
  providerName: string;
  streamHash?: string | null;
}

export interface RunUpdate {
  channels?: number;
  probed?: number;
  cached?: number;
  dead?: number;
  reordered?: number;
  unchanged?: number;
  assigned?: number;
  /** Streams taken off a channel for being dead too long. */
  removed?: number;
  /** Channels probed under a measure-only policy and deliberately not written. */
  measured?: number;
  skipped?: number;
  deferred?: number;
  backlog?: number;
  nextDueAt?: number | null;
  oldestProbedAt?: number | null;
  error?: string;
  failureReason?: PassFailureReason;
}

/**
 * How long a dead verdict is trusted, given how many times running it has been dead.
 *
 * Doubles per consecutive dead verdict and stops at `deadTtlMaxMs`: with the
 * defaults that is 3h, 6h, 12h, 24h, 24h, ... A stream that dies is still
 * rechecked within the base TTL, because the streak is 1 at that point; only
 * one that keeps failing gets left alone.
 *
 * The cap defaults to the base TTL, which makes the backoff opt-in: a caller
 * that passes no cap gets the old flat behaviour exactly, and setting
 * PODIUM_DEAD_TTL_MAX_MS equal to PODIUM_DEAD_TTL_MS turns it off in
 * production. A cap below the base is a typo rather than a request to expire
 * dead verdicts faster than live ones, so it is raised to the base.
 *
 * The exponent is clamped before it is used: `2 ** 1024` is Infinity, and a
 * stream dead every three hours for a year would otherwise reach it and make
 * the verdict permanent.
 */
export function deadTtlFor(
  deadStreak: number,
  deadTtlMs: number,
  deadTtlMaxMs: number = deadTtlMs,
): number {
  const cap = Math.max(deadTtlMaxMs, deadTtlMs);
  const doublings = Math.min(Math.max(Math.floor(deadStreak) - 1, 0), 30);
  return Math.min(deadTtlMs * 2 ** doublings, cap);
}

/**
 * The TTL that applies to one cached verdict. The single source for it.
 *
 * Three cases, not two. A dead verdict backs off; a live one lasts the live
 * lifetime; and a live one carrying no bitrate reading -- `alive` with
 * `bitrateKbps <= 0`, which means the sample never landed rather than that the
 * stream delivers nothing -- expires early so the next pass can try to measure
 * it. Ranking sinks an unmeasured stream behind everything with real data, so
 * without this a stream that might be the channel's best sits at the bottom of
 * it until the full live lifetime runs out.
 *
 * `unknownBitrateTtlMs` only ever shortens: it is capped by `liveTtlMs`, and 0
 * turns the case off so the function reduces to the old two-case behaviour.
 */
export function ttlFor(
  entry: Pick<CacheEntry, 'alive' | 'deadStreak' | 'result'>,
  liveTtlMs: number,
  deadTtlMs: number,
  deadTtlMaxMs: number = deadTtlMs,
  unknownBitrateTtlMs = 0,
): number {
  if (!entry.alive) return deadTtlFor(entry.deadStreak, deadTtlMs, deadTtlMaxMs);
  // An unreadable result is an unknown verdict, not an unmeasured one -- it gets
  // the plain live lifetime, matching what `entry()` already does with it.
  if (unknownBitrateTtlMs > 0 && entry.result && entry.result.bitrateKbps <= 0) {
    return Math.min(liveTtlMs, unknownBitrateTtlMs);
  }
  return liveTtlMs;
}

/** The `probe_cache` columns `entry` reads, as SQLite hands them back. */
interface CacheRow {
  probed_at: number;
  alive: number;
  result: string;
  dead_streak: number;
  audio_only: number;
}

/** A cached verdict with the bookkeeping `ttlFor` needs. */
/**
 * How many samples a single `(provider, tier)` bucket keeps.
 *
 * Sized for the longest *window* anything downstream needs, not for the
 * summary. The bucket summary was the original consumer and it is satisfied by
 * a few hundred samples -- a p90 is stable well before that, and past it the
 * extra rows only slow the bucket's response to a provider changing encoder.
 *
 * The name miner is not, and it is the binding constraint now. Its durability
 * guard asks whether a token still predicts the same thing seven days later,
 * which it can only answer if seven days of samples are still here. Measured on
 * a live install at 400: the busiest buckets held **0.8 to 3.0 days**, ten of
 * thirty-five sat exactly at the cap, and the seven-day guard was therefore
 * unreachable -- not "not yet met", but impossible to meet, on any install, at
 * any probing rate. `QUALITY_HISTORY_MS` never got near binding.
 *
 * 4000 covers seven days at the rates those buckets were actually running
 * (~500/day at the top end, so ~3500 with room), which puts the whole table
 * somewhere around fifteen thousand rows. That is nothing for SQLite, and the
 * trim still bounds it: this is a bigger constant, not an unbounded table.
 */
const SAMPLES_PER_BUCKET = 4000;

/**
 * Longest stream name kept on a sample.
 *
 * Generous for a channel name and short enough that the table stays small at
 * tens of thousands of rows. Everything a name rule could be mined from is at
 * the front; what runs past this is fixture text and decoration.
 */
export const MAX_STREAM_NAME = 200;

/** Samples older than this stop describing anything the provider still runs. */
const QUALITY_HISTORY_MS = 90 * 86_400_000;

/** How long a rule check is worth keeping. Long enough to cover a season's shape. */
const RULE_CHECK_HISTORY_MS = 90 * 86_400_000;

/**
 * How long the per-channel misses behind a check are worth keeping.
 *
 * Deliberately far shorter than the summary rows they hang off, because the two
 * are read for different things and cost wildly different amounts. A summary
 * row is seventeen integers and answers "is the rule set drifting?", which is a
 * question about months. A miss is a wide row per disagreeing channel -- names,
 * providers, the matched-rule blame line -- and answers "which rule did this?",
 * which nobody asks about a channel that stopped existing in June.
 *
 * The cost is not hypothetical. On a live install the misses and their index
 * were 38.2 MB of a 42.6 MB database -- 90% of it -- after eight days, growing
 * at ~18k rows a day. Swept at the summary's 90 days they would have reached
 * ~1.6M rows and roughly 400 MB before the first row was ever pruned, and the
 * install was still nine days into that. Fourteen days keeps every miss anyone
 * would open while holding the table near a tenth of that.
 *
 * Nothing in the UI reads misses off an older row: the Quality page renders
 * `history` as summary counts and only ever attaches `latest`, the newest
 * check's. See `ruleChecks`.
 */
const RULE_CHECK_MISS_HISTORY_MS = 14 * 86_400_000;

/**
 * Most misses kept for one check.
 *
 * Deduplication already bounds the common case; this bounds the pathological
 * one, where a rule set disagrees on hundreds of channels and every edit to it
 * writes a fresh copy of all of them. `checkRules` returns disagreements first
 * and widest-gap first, so the front of the list is the part worth reading and
 * the tail is where a reader stops. The true count is never lost -- `disagreed`
 * on the summary row is the whole number, and the UI reads it from there.
 */
export const MAX_MISSES_PER_CHECK = 200;

export interface StoredRuleMiss {
  channelId: number;
  channelName: string;
  managed: boolean;
  teamarrStream: number;
  teamarrName: string;
  teamarrProvider: string;
  teamarrPoints: number;
  teamarrBitrate: number;
  teamarrAlive: boolean;
  teamarrBlack: boolean;
  /** The rules that scored Teamarr's pick, as they stood when it was checked. */
  teamarrMatched: Array<{ type: string; value: string; points: number }>;
  podiumStream: number;
  podiumName: string;
  podiumProvider: string;
  podiumBitrate: number;
  gapKbps: number;
}

export interface StoredRuleCheckRow {
  checkedAt: number;
  runId: string | null;
  channels: number;
  agreed: number;
  disagreed: number;
  ambiguous: number;
  deadFirst: number;
  gapKbps: number;
  managedChannels: number;
  managedAgreed: number;
  managedDeadFirst: number;
  managedGapKbps: number;
  approximate: boolean;
  rulesEvaluated: number;
  rulesSkipped: number;
  /**
   * Further passes that reached this same result, 0 when seen once.
   *
   * A history row is one distinct finding rather than one pass, so this is how
   * long it has been standing. See the `rule_checks` table comment.
   */
  repeated: number;
  /** When it was last confirmed. Equals `checkedAt` until something repeats. */
  lastCheckedAt: number;
}

/**
 * A check as the caller produces it.
 *
 * `repeated` and `lastCheckedAt` are the store's bookkeeping, not the caller's
 * -- whether this result is new or a repeat is only knowable against what is
 * already on disk -- so they are omitted here rather than passed in and ignored.
 */
export interface StoredRuleCheck extends Omit<StoredRuleCheckRow, 'repeated' | 'lastCheckedAt'> {
  misses: StoredRuleMiss[];
}

/**
 * What makes two checks "the same result".
 *
 * The summary counts, plus the identity of each disagreement: which channel,
 * which stream each side picked, and the gap between them. Deliberately not the
 * stream *names* or the matched-rule blame line -- a channel renamed in
 * Dispatcharr is not a new finding about the rules, and neither is a rule set
 * re-uploaded unchanged.
 *
 * Misses arrive sorted (disagreements first, widest gap first) and that order
 * is stable for a stable result, so this hashes them as they come rather than
 * re-sorting. Digested rather than stored whole because the string runs to tens
 * of kilobytes on a set that disagrees widely, and the column only ever has to
 * answer "same or not".
 */
function ruleCheckFingerprint(check: StoredRuleCheck, misses: StoredRuleMiss[]): string {
  const parts = [
    check.channels,
    check.agreed,
    check.disagreed,
    check.ambiguous,
    check.deadFirst,
    Math.round(check.gapKbps),
    check.managedChannels,
    check.managedAgreed,
    check.managedDeadFirst,
    Math.round(check.managedGapKbps),
    check.approximate ? 1 : 0,
    check.rulesEvaluated,
    check.rulesSkipped,
    ...misses.map((m) =>
      [m.channelId, m.teamarrStream, m.podiumStream, Math.round(m.gapKbps), m.managed ? 1 : 0].join(
        ':',
      ),
    ),
  ];
  return createHash('sha1').update(parts.join('|')).digest('hex');
}

function parseMatched(raw: string): Array<{ type: string; value: string; points: number }> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? (parsed as Array<{ type: string; value: string; points: number }>)
      : [];
  } catch {
    return [];
  }
}

/** One settled verdict, tagged with the provenance that outlives its stream. */
export interface QualitySample {
  providerId: number;
  providerName: string;
  /** Quality token from the stream's own name -- see the column comment. */
  tier: string;
  groupId: number | null;
  groupName: string;
  /** The provider's own name for the stream -- see the column comment. */
  streamName: string;
  /** The channel the probe was run for -- see the column comment. */
  channelGroupId: number | null;
  channelGroupName: string;
  /** The channel group's probing policy at probe time; '' when unrecorded. */
  policyMode: string;
  /** Video-less feed: its bitrate is an audio bitrate. See the column comment. */
  audioOnly: boolean;
  alive: boolean;
  black: boolean;
  bitrateKbps: number;
  measured: boolean;
  height: number;
  fps: number;
  /** Codec ffprobe reported, '' when unknown -- see the column comment. */
  videoCodec: string;
}

export interface StoredQualitySample extends QualitySample {
  sampledAt: number;
}

export interface CacheEntry {
  probedAt: number;
  alive: boolean;
  deadStreak: number;
  /**
   * Whether the probe was told to expect audio-only. A verdict answers the
   * question it was asked: against a reader that resolves the other answer,
   * this row is stale no matter how recently it was taken.
   */
  audioOnly: boolean;
  result: ProbeResult | null;
}

/**
 * One stream the cache reports dead or black-screened, folded the way every
 * page that names a verdict reads it. `deadStreak` belongs to the row that
 * won the fold, so it is the streak of *this* verdict -- how many consecutive
 * checks have said the same thing.
 */
/** One probe_cache row, parsed, as the folds below pass it around. */
interface CacheRowFold {
  streamHash: string;
  variantId: number;
  probedAt: number;
  rowId: number;
  deadStreak: number;
  parsed: ProbeResult;
}

/**
 * The rows belonging to the stream's *current* URL, discarding those left by
 * one it no longer has.
 *
 * `put()` keys on `stream_hash` so that a changed URL invalidates the verdict
 * rather than inheriting it, but the old rows are not deleted -- `prune()`
 * clears them on age, a month later. Reads that filter by hash never see them.
 * These folds cannot: they are asked about a stream, not about a URL. Without
 * this a stream whose provider re-issued its address carries the dead streak
 * of the address it lost, and the tie-break between two equally dead verdicts
 * is primary-key order, which is lexicographic on the hash and so has nothing
 * to do with which one is current.
 *
 * Newest probe wins, because that is the URL being probed now. `rowid` breaks
 * a tie on the timestamp: two rows written in the same millisecond are ordered
 * by insertion, and `ON CONFLICT` updates in place without moving a row, so
 * the higher rowid is the hash that arrived later. Without it the tie falls
 * back to primary-key order -- lexicographic on the hash, which is to say
 * arbitrary.
 */
function currentHashOnly(entries: CacheRowFold[]): CacheRowFold[] {
  const newest = entries.reduce<CacheRowFold | null>(
    (best, entry) =>
      best === null ||
      entry.probedAt > best.probedAt ||
      (entry.probedAt === best.probedAt && entry.rowId > best.rowId)
        ? entry
        : best,
    null,
  );
  if (!newest) return entries;
  const hash = newest.streamHash;
  return entries.filter((e) => e.streamHash === hash);
}

export interface DeadStreamRow {
  streamId: number;
  probedAt: number;
  deadStreak: number;
  result: ProbeResult;
}

/**
 * One row of `degradedChannels`: a managed channel that ended with nothing
 * watchable on it. `usable` counts streams whose current verdict is alive and
 * not a black slate; the query only returns channels where at least one stream
 * carries a verdict, so a channel that has never been measured is unknown
 * rather than down. Read by the webhook sweep -- see `notify.ts`.
 */
export interface DegradedChannelRow {
  channelId: number;
  channelName: string;
  slots: number;
  usable: number;
  /** Slot 0 -- what a viewer is served first -- and its provider. */
  leadStreamId: number | null;
  leadProvider: string | null;
}

export class Store {
  private readonly db: Database.Database;
  private readonly statements = new Map<string, Database.Statement>();
  private lastMaintenanceAt: number | null = null;
  private static initializedPaths = new Set<string>();
  private readonly warn: (message: string) => void;

  constructor(
    path: string,
    warn: (message: string) => void = (message) => console.warn(message),
    { readonly = false } = {},
  ) {
    this.warn = warn;
    if (readonly) {
      this.db = new Database(path, { readonly: true });
      this.db.pragma('temp_store = MEMORY');
      this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('temp_store = MEMORY');
    this.db.pragma('cache_size = -32000');
    this.db.pragma('journal_size_limit = 67108864');
    this.db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);

    if (path === ':memory:' || !Store.initializedPaths.has(path)) {
      this.db.exec(SCHEMA);
      this.db
        .transaction(() => {
          const columns = this.db.pragma('table_info(scoped_content_evidence)') as {
            name: string;
          }[];
          if (columns.some(({ name }) => name === 'source')) return;
          // The legacy scope cannot reliably identify the installation. Keep its
          // rows for normal expiry, but do not offer them to any publisher.
          this.db.exec(`
          ALTER TABLE scoped_content_evidence RENAME TO old_scoped_content_evidence;
          CREATE TABLE scoped_content_evidence (
            source TEXT NOT NULL, stream_id INTEGER NOT NULL, stream_hash TEXT NOT NULL,
            scope TEXT NOT NULL, observed_at INTEGER NOT NULL, evidence TEXT NOT NULL,
            PRIMARY KEY (source, stream_id)
          );
          INSERT INTO scoped_content_evidence
            SELECT '', stream_id, stream_hash, scope, observed_at, evidence
            FROM old_scoped_content_evidence;
          DROP TABLE old_scoped_content_evidence;
          CREATE INDEX scoped_content_observed_at ON scoped_content_evidence (observed_at);
        `);
        })
        .immediate();
      for (const [table, col] of [
        ['runs', 'outcome TEXT'],
        ['runs', 'failure_reason TEXT'],
        ['runs', 'unchanged INTEGER NOT NULL DEFAULT 0'],
        ['runs', 'deferred INTEGER NOT NULL DEFAULT 0'],
        ['runs', 'backlog INTEGER NOT NULL DEFAULT 0'],
        ['runs', 'next_due_at INTEGER'],
        ['runs', 'oldest_probed_at INTEGER'],
        // Default 0 is the truth for every run recorded before auto-assign
        // existed: none of them ever put a stream onto a channel.
        ['runs', 'assigned INTEGER NOT NULL DEFAULT 0'],
        // 0 is the truth for every run recorded before measure-only groups
        // existed: none of them ever withheld a write.
        ['runs', 'measured INTEGER NOT NULL DEFAULT 0'],
        // 0 is the truth for every run recorded before dead-stream removal
        // existed, and for every install that has never turned it on: none of
        // them ever took a stream off a channel for being dead.
        ['runs', 'removed INTEGER NOT NULL DEFAULT 0'],
        // Existing rows land on 0, which `deadTtlFor` treats as the base TTL:
        // an install upgrading in place re-probes its dead streams once at the
        // old cadence and starts backing them off from there, rather than
        // inheriting a streak it never measured.
        ['probe_cache', 'dead_streak INTEGER NOT NULL DEFAULT 0'],
        // Samples recorded before the quality scope existed carry no channel
        // and no policy. Empty rather than a guessed default: '' means "never
        // recorded", and `buildProfile` counts those separately from the ones
        // it judged and rejected.
        ['quality_samples', 'channel_group_id INTEGER'],
        ['quality_samples', "channel_group_name TEXT NOT NULL DEFAULT ''"],
        ['quality_samples', "policy_mode TEXT NOT NULL DEFAULT ''"],
        // Empty on every row written before names were kept. The profile
        // reports how many samples carry one, because that count is what says
        // whether there is yet anything to mine.
        ['quality_samples', "stream_name TEXT NOT NULL DEFAULT ''"],
        // Checks recorded before the managed split read as unmanaged, which is
        // the honest default: nothing recorded which channels Teamarr owned.
        ['rule_checks', 'managed_channels INTEGER NOT NULL DEFAULT 0'],
        ['rule_checks', 'managed_agreed INTEGER NOT NULL DEFAULT 0'],
        ['rule_checks', 'managed_dead_first INTEGER NOT NULL DEFAULT 0'],
        ['rule_checks', 'managed_gap_kbps INTEGER NOT NULL DEFAULT 0'],
        ['rule_check_misses', 'managed INTEGER NOT NULL DEFAULT 0'],
        // Rows written before checks were deduplicated carry no fingerprint.
        // '' never matches a real digest, so each stays its own history entry
        // rather than being collapsed retroactively into something it was not
        // compared against.
        ['rule_checks', "fingerprint TEXT NOT NULL DEFAULT ''"],
        ['rule_checks', 'repeated INTEGER NOT NULL DEFAULT 0'],
        ['rule_checks', 'last_checked_at INTEGER'],
        // Empty on every sample taken before the codec was recorded. '' is
        // "not known", which is why the miner's codec guard keys on the name
        // token rather than on this being absent.
        ['quality_samples', "video_codec TEXT NOT NULL DEFAULT ''"],
        // NULL is the truth for every request queued before a per-request
        // length existed: they all meant "whatever PODIUM_SOAK_SECONDS says".
        ['soak_requests', 'seconds INTEGER'],
        ['soak_requests', 'started_at INTEGER'],
        ['soak_requests', 'stream_hash TEXT'],
        ['catalogue', 'stream_hash TEXT'],
        ['soak_results', 'diagnostics TEXT'],
        ['soak_results', 'video_identity TEXT'],
        ['soak_results', 'observation_id TEXT'],
        ['soak_results', 'video_evidence TEXT'],
        ['soak_results', 'content_evidence TEXT'],
        ['soak_results', 'holding_reference_id INTEGER'],
        ['playback_reports', 'holding_sample TEXT'],
        ['playback_reports', 'holding_sample_at INTEGER'],
        ['connect_delivery_history', 'speed REAL'],
        ['connect_delivery_history', 'empty_for_seconds REAL'],
        ['connect_delivery_history', 'since_last_buffering_seconds REAL'],
        ['connect_delivery_history', 'viewer_source TEXT'],
        // Rules Podium itself last generated, kept separate from the merged
        // ruleset so stale-rule pruning never treats hand-written rules as its own.
        ['teamarr_rules', "generated TEXT NOT NULL DEFAULT '[]'"],
      ] as const) {
        try {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
        } catch {
          // column already exists
        }
      }
      this.splitProbeCacheByVariant();
      this.addProbeCacheBlackColumn();
      this.addProbeCacheBitrateColumn();
      this.addProbeCacheAudioOnlyColumn();
      // The lifetime seeds run here rather than inside SCHEMA because they sum
      // columns the ALTER loop above may still be adding -- a database from a
      // version without `removed` has no such column until the loop has run,
      // and the seeds must read the migrated shape, not the old one.
      this.db.exec(`
        INSERT OR IGNORE INTO lifetime_totals (key, n) SELECT 'runs', COUNT(*) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'failed', COALESCE(SUM(error IS NOT NULL), 0) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'interrupted', COALESCE(SUM(outcome = 'interrupted'), 0) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n) SELECT 'probed', COALESCE(SUM(probed), 0) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n) SELECT 'cached', COALESCE(SUM(cached), 0) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n) SELECT 'dead', COALESCE(SUM(dead), 0) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'reordered', COALESCE(SUM(reordered), 0) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'assigned', COALESCE(SUM(assigned), 0) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'removed', COALESCE(SUM(removed), 0) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'skipped', COALESCE(SUM(skipped), 0) FROM runs;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'teamarr.sync.pushed', COALESCE(SUM(pushed), 0) FROM teamarr_sync_log;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'teamarr.sync.deferred', COALESCE(SUM(deferred), 0) FROM teamarr_sync_log;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'teamarr.sync.failed', COALESCE(SUM(failed), 0) FROM teamarr_sync_log;
        INSERT OR IGNORE INTO lifetime_totals (key, n)
            SELECT 'teamarr.sync.refused',
                   COUNT(*) - COALESCE(SUM(pushed), 0) - COALESCE(SUM(deferred), 0)
                            - COALESCE(SUM(failed), 0)
            FROM teamarr_sync_log;
      `);
      if (path !== ':memory:') {
        Store.initializedPaths.add(path);
      }
    }
  }

  /**
   * Widen `probe_cache` from one verdict per stream to one per (stream,
   * variant).
   *
   * Kept although pooling has since put every verdict back on variant 0: an
   * install upgrading across both changes still has to pass through this table
   * shape, and the rows it leaves behind are swept by `pruneVariants` rather
   * than by another migration.
   *
   * SQLite cannot alter a primary key, so this is the recreate-and-copy the
   * ALTER idiom above cannot express: a new table with `variant_id` in the
   * key, the old rows copied across as variant 0 -- the stored URL, which is
   * the only thing they were ever a verdict for -- then the swap. Everything
   * survives, streaks included.
   *
   * Immediate rather than deferred, with the shape re-checked inside: the web
   * process and the worker both construct a Store at boot, and a deferred
   * transaction's check-then-write could interleave with the other process's
   * identical migration against the same file. The immediate lock serialises
   * them and the loser's re-check sees the winner's table.
   */
  private splitProbeCacheByVariant(): void {
    const hasVariantColumn = () =>
      (this.db.pragma('table_info(probe_cache)') as Array<{ name: string }>).some(
        (col) => col.name === 'variant_id',
      );
    if (hasVariantColumn()) return;

    this.db
      .transaction(() => {
        if (hasVariantColumn()) return;
        this.db.exec(`
          CREATE TABLE probe_cache_split (
              stream_id    INTEGER NOT NULL,
              stream_hash  TEXT    NOT NULL,
              variant_id   INTEGER NOT NULL DEFAULT 0,
              probed_at    INTEGER NOT NULL,
              alive        INTEGER NOT NULL,
              result       TEXT    NOT NULL,
              dead_streak  INTEGER NOT NULL DEFAULT 0,
              PRIMARY KEY (stream_id, stream_hash, variant_id)
          );
          INSERT INTO probe_cache_split
              (stream_id, stream_hash, variant_id, probed_at, alive, result, dead_streak)
            SELECT stream_id, stream_hash, 0, probed_at, alive, result, dead_streak
            FROM probe_cache;
          DROP TABLE probe_cache;
          ALTER TABLE probe_cache_split RENAME TO probe_cache;
          CREATE INDEX IF NOT EXISTS probe_cache_probed_at ON probe_cache (probed_at);
        `);
      })
      .immediate();
  }

  /**
   * The black flag, materialised.
   *
   * `deadStreams()` used to ask `json_extract(result, '$.black')` of every row
   * in the cache to find the streams with a black variant -- a full-table
   * parse on every pass with removal on, and on every soak-queue and on-demand
   * check request besides. `put()` knows the flag when it writes, so a column
   * is the same fact for free at read time. The backfill recovers it for rows
   * written before the column existed; the json is left in place, since every
   * reader of the verdict proper still reads the json.
   *
   * Immediate with an in-transaction re-check, for the same reason as the
   * variant split: both processes construct a Store at boot against one file.
   */
  /** Backfill once so frequent health polls do not parse every cached verdict. */
  private addProbeCacheBitrateColumn(): void {
    const present = () =>
      (this.db.pragma('table_info(probe_cache)') as Array<{ name: string }>).some(
        (column) => column.name === 'bitrate_kbps',
      );
    if (present()) return;
    this.db
      .transaction(() => {
        if (present()) return;
        this.db.exec(`
        ALTER TABLE probe_cache ADD COLUMN bitrate_kbps INTEGER;
        UPDATE probe_cache SET bitrate_kbps =
          CASE WHEN json_valid(result)
               THEN COALESCE(json_extract(result, '$.bitrateKbps'), 0)
               ELSE NULL END;
      `);
      })
      .immediate();
  }

  private addProbeCacheBlackColumn(): void {
    const hasBlackColumn = () =>
      (this.db.pragma('table_info(probe_cache)') as Array<{ name: string }>).some(
        (col) => col.name === 'black',
      );
    if (hasBlackColumn()) return;
    this.db
      .transaction(() => {
        if (hasBlackColumn()) return;
        this.db.exec(`
          ALTER TABLE probe_cache ADD COLUMN black INTEGER NOT NULL DEFAULT 0;
          UPDATE probe_cache
            SET black = CASE WHEN json_valid(result)
                              AND COALESCE(json_extract(result, '$.black'), 0)
                             THEN 1 ELSE 0 END;
        `);
      })
      .immediate();
  }

  /**
   * The audio-only assumption a verdict was taken under, as a column.
   *
   * Unlike the black and bitrate columns there is nothing to backfill: 0 *is*
   * the recovered value. Audio-only probing was opt-in per group, so every row
   * written before this column existed was taken video-strict -- including the
   * rows under a group an operator had set `audio_only` on, which is the point.
   * Those rows read 0, the reader resolving `audio_only: true` now sees a
   * mismatch, and the next pass re-probes them under the assumption they should
   * have had all along -- the catch-up the flag never had.
   *
   * Added after the variant split (which rebuilds the table from the columns it
   * knows) for the same reason black and bitrate are.
   */
  private addProbeCacheAudioOnlyColumn(): void {
    const present = () =>
      (this.db.pragma('table_info(probe_cache)') as Array<{ name: string }>).some(
        (column) => column.name === 'audio_only',
      );
    if (present()) return;
    this.db
      .transaction(() => {
        if (present()) return;
        this.db.exec('ALTER TABLE probe_cache ADD COLUMN audio_only INTEGER NOT NULL DEFAULT 0');
      })
      .immediate();
  }

  /**
   * A prepared statement, compiled once per connection and reused after that.
   *
   * `db.prepare` compiles SQL every time it is called, and the planner calls
   * `entry()` once per candidate stream -- twice over, since the cache-only
   * reorder pass walks the same channels again. On a 1,757-stream install that
   * is ~3,500 compilations a pass, every pass, forever. Measured against a live
   * database: 55.3ms of compiling to do 10.9ms of reading.
   *
   * Keyed on the SQL text and held per instance, because a statement belongs to
   * the connection that compiled it. Only *constant* SQL goes through here --
   * the three places that build a statement from a variable number of columns
   * or bind holes call `db.prepare` directly, so this map cannot grow with the
   * data.
   */
  private sql(text: string): Database.Statement {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  close(): void {
    // better-sqlite3 finalises these with the connection; dropping the map
    // keeps a closed store from handing out a statement that no longer exists.
    this.statements.clear();
    this.db.close();
  }

  /** Refresh planner stats, checkpoint WAL, and compact significant free space. */
  private maintainDatabase(): void {
    try {
      this.db.pragma('optimize');
    } catch (error) {
      // A busy or read-only database must not prevent the worker from running.
      this.warn(`sqlite optimize failed: ${errorText(error)}`);
    }
    try {
      const [row] = this.db.pragma('wal_checkpoint(PASSIVE)') as {
        busy: number;
        log: number;
        checkpointed: number;
      }[];
      // PASSIVE can return busy=0 while a reader still pins uncheckpointed frames.
      if (row && (row.busy === 1 || row.checkpointed < row.log)) {
        this.warn(
          `sqlite wal_checkpoint incomplete: reader or writer still busy (${row.checkpointed} of ${row.log} WAL frames)`,
        );
      }
    } catch (error) {
      // A later pass can retry if SQLite reports an actual error.
      this.warn(`sqlite wal_checkpoint failed: ${errorText(error)}`);
    }
    try {
      const pageCount = this.db.pragma('page_count', { simple: true }) as number;
      const freePages = this.db.pragma('freelist_count', { simple: true }) as number;
      if (
        freePages >= SQLITE_VACUUM_MIN_FREE_PAGES &&
        pageCount > 0 &&
        freePages / pageCount >= SQLITE_VACUUM_MIN_FREE_RATIO
      ) {
        // DELETE leaves pages on SQLite's freelist. Rebuild only when both the
        // absolute and relative waste are substantial; otherwise a routine
        // 15-minute pass could spend time vacuuming a healthy database.
        // Keep the temporary copy on disk so a large rebuild does not exhaust
        // the worker's memory.
        this.db.pragma('temp_store = FILE');
        try {
          this.db.exec('VACUUM');
        } finally {
          this.db.pragma('temp_store = MEMORY');
        }
      }
    } catch (error) {
      // Compaction is best-effort: a busy database must not interrupt a pass.
      this.warn(`sqlite compaction failed: ${errorText(error)}`);
    }
  }

  /**
   * The stored verdict for a stream, whether or not it is still within its TTL.
   *
   * One query for what the planner used to take two to learn -- it needed the
   * age for pacing and the result for the cache hit, and now needs the streak
   * for the TTL as well. At ~1,700 managed streams a pass that is thousands of
   * round trips a minute saved.
   */
  entry(streamId: number, streamHash: string, variantId = 0): CacheEntry | null {
    const row = this.sql(
      `SELECT probed_at, alive, result, dead_streak, audio_only FROM probe_cache
       WHERE stream_id = ? AND stream_hash = ? AND variant_id = ?`,
    ).get(streamId, streamHash, variantId) as CacheRow | undefined;
    if (!row) return null;

    let result: ProbeResult | null = null;
    try {
      result = JSON.parse(row.result) as ProbeResult;
    } catch {
      // An unreadable row is an unknown verdict, but its age and streak are
      // still good -- it was written by a probe that did happen.
    }
    return {
      probedAt: row.probed_at,
      alive: Boolean(row.alive),
      deadStreak: row.dead_streak ?? 0,
      audioOnly: Boolean(row.audio_only),
      result,
    };
  }

  /**
   * Every stored verdict for a stream, by variant -- by login.
   *
   * The read the planner wants: a stream is served from cache only when all
   * its variants are fresh, and only the stale ones become probe jobs, so it
   * needs the whole set rather than `entry`'s one-of-them.
   */
  variants(streamId: number, streamHash: string): Map<number, CacheEntry> {
    const rows = this.sql(
      `SELECT variant_id, probed_at, alive, result, dead_streak, audio_only FROM probe_cache
       WHERE stream_id = ? AND stream_hash = ?`,
    ).all(streamId, streamHash) as Array<CacheRow & { variant_id: number }>;
    const out = new Map<number, CacheEntry>();
    for (const row of rows) {
      let result: ProbeResult | null = null;
      try {
        result = JSON.parse(row.result) as ProbeResult;
      } catch {
        // As `entry`: the age and streak are still good.
      }
      out.set(row.variant_id, {
        probedAt: row.probed_at,
        alive: Boolean(row.alive),
        deadStreak: row.dead_streak ?? 0,
        audioOnly: Boolean(row.audio_only),
        result,
      });
    }
    return out;
  }

  /** Read matching cache entries in one query for a catalogue of streams. */
  variantsForStreams(
    streams: Array<{ id: number; streamHash: string }>,
  ): Map<number, Map<number, CacheEntry>> {
    const hashes = new Map(streams.map((stream) => [stream.id, stream.streamHash]));
    const out = new Map<number, Map<number, CacheEntry>>();
    if (hashes.size === 0) return out;
    if (hashes.size > 500) {
      const rows = this.sql(
        `SELECT stream_id, stream_hash, variant_id, probed_at, alive, result, dead_streak, audio_only
           FROM probe_cache`,
      ).all() as Array<CacheRow & { stream_id: number; stream_hash: string; variant_id: number }>;
      for (const row of rows) {
        if (hashes.get(row.stream_id) !== row.stream_hash) continue;
        let result: ProbeResult | null = null;
        try {
          result = JSON.parse(row.result) as ProbeResult;
        } catch {
          // Preserve the timestamp and streak of a malformed verdict.
        }
        let variants = out.get(row.stream_id);
        if (!variants) {
          variants = new Map();
          out.set(row.stream_id, variants);
        }
        variants.set(row.variant_id, {
          probedAt: row.probed_at,
          alive: Boolean(row.alive),
          deadStreak: row.dead_streak ?? 0,
          audioOnly: Boolean(row.audio_only),
          result,
        });
      }
      return out;
    }
    // A temporary table keeps the query bounded even for catalogues larger
    // than SQLite's bind-variable limit. Each call replaces its contents.
    this.db.transaction(() => {
      this.db.exec(
        'CREATE TEMP TABLE IF NOT EXISTS _podium_candidates (id INTEGER PRIMARY KEY, hash TEXT NOT NULL)',
      );
      this.sql('DELETE FROM _podium_candidates').run();
      // Multi-row inserts: one prepared statement per chunk instead of one
      // bind pair per stream, which on a full catalogue was the heaviest
      // single write of every pass. 2 binds a row against a 2_000-row chunk
      // stays an order of magnitude under SQLite's bind-variable ceiling.
      const entries = [...hashes];
      const CHUNK = 2_000;
      for (let i = 0; i < entries.length; i += CHUNK) {
        const chunk = entries.slice(i, i + CHUNK);
        const holes = chunk.map(() => '(?, ?)').join(',');
        // Not cached: the text varies with the chunk, and only the last one
        // differs.
        this.db
          .prepare(`INSERT INTO _podium_candidates (id, hash) VALUES ${holes}`)
          .run(...chunk.flat());
      }
      const rows = this.sql(
        `SELECT p.stream_id, p.variant_id, p.probed_at, p.alive, p.result, p.dead_streak, p.audio_only
         FROM probe_cache p JOIN _podium_candidates c
           ON c.id = p.stream_id AND c.hash = p.stream_hash`,
      ).all() as Array<CacheRow & { stream_id: number; variant_id: number }>;
      for (const row of rows) {
        let result: ProbeResult | null = null;
        try {
          result = JSON.parse(row.result) as ProbeResult;
        } catch {
          // Preserve the timestamp and streak of a malformed verdict.
        }
        let variants = out.get(row.stream_id);
        if (!variants) {
          variants = new Map();
          out.set(row.stream_id, variants);
        }
        variants.set(row.variant_id, {
          probedAt: row.probed_at,
          alive: Boolean(row.alive),
          deadStreak: row.dead_streak ?? 0,
          audioOnly: Boolean(row.audio_only),
          result,
        });
      }
    })();
    return out;
  }

  /**
   * Record a verdict, maintaining the consecutive-dead count.
   *
   * The streak is updated in the same statement that writes the verdict rather
   * than read-then-written: the worker holds the lock so nothing else writes
   * here, but a count that can silently skip on a retry is not worth the risk
   * when SQL expresses it exactly.
   *
   * The same verdict is appended to `probe_history` in the same transaction,
   * with the same `probed_at`, so the two cannot drift apart about when a
   * probe ran or what it found. That stream is then trimmed back to
   * `PROBE_HISTORY_PER_STREAM` rows: a seek on `probe_history_stream` over at
   * most one row more than the cap.
   */
  /**
   * `audioOnly` is the assumption this probe ran under -- see the column
   * comment and `CacheEntry.audioOnly`. It rides on the verdict rather than
   * being re-derived at read time, because a dead verdict taken video-strict
   * and a dead verdict taken audio-only are indistinguishable in the result
   * itself, and only the write knows which question was asked.
   */
  put(
    streamId: number,
    streamHash: string,
    result: ProbeResult,
    variantId = 0,
    audioOnly = false,
  ): number {
    const now = Date.now();
    const alive = result.alive ? 1 : 0;
    const black = result.black ? 1 : 0;
    const json = JSON.stringify(result);
    this.db.transaction(() => {
      this.sql('DELETE FROM probe_cache WHERE stream_id = ? AND stream_hash <> ?').run(
        streamId,
        streamHash,
      );
      this.sql(
        `INSERT INTO probe_cache (stream_id, stream_hash, variant_id, probed_at, alive, black, result, dead_streak, bitrate_kbps, audio_only)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(stream_id, stream_hash, variant_id) DO UPDATE SET
           probed_at   = excluded.probed_at,
           alive       = excluded.alive,
           black       = excluded.black,
           bitrate_kbps = excluded.bitrate_kbps,
           result      = excluded.result,
           audio_only  = excluded.audio_only,
           dead_streak = CASE WHEN excluded.alive = 1 THEN 0
                              ELSE probe_cache.dead_streak + 1 END`,
      ).run(
        streamId,
        streamHash,
        variantId,
        now,
        alive,
        black,
        json,
        alive ? 0 : 1,
        Number.isFinite(result.bitrateKbps) ? result.bitrateKbps : 0,
        audioOnly ? 1 : 0,
      );
      this.sql(
        'INSERT INTO probe_history (stream_id, probed_at, alive, black, result) VALUES (?, ?, ?, ?, ?)',
      ).run(streamId, now, alive, black, json);
      // By rowid rather than a probed_at cutoff: two verdicts in the same
      // millisecond (an on-demand check racing the pass) would otherwise tie
      // at the boundary and both survive.
      this.sql(
        `DELETE FROM probe_history
          WHERE stream_id = ?
            AND rowid NOT IN (
              SELECT rowid FROM probe_history
               WHERE stream_id = ?
               ORDER BY probed_at DESC, rowid DESC
               LIMIT ?
            )`,
      ).run(streamId, streamId, PROBE_HISTORY_PER_STREAM);
    })();
    return now;
  }

  startRun(runId: string): void {
    const now = Date.now();
    const maintenance =
      this.lastMaintenanceAt === null ||
      now < this.lastMaintenanceAt ||
      now - this.lastMaintenanceAt >= 15 * 60_000;
    this.db.transaction(() => {
      this.sql('INSERT OR REPLACE INTO runs (run_id, started_at, outcome) VALUES (?, ?, ?)').run(
        runId,
        now,
        'running',
      );
      this.bumpLifetimeTotals({ runs: 1 });
      // Keep per-tick accounting, but sweep history at most once per 15 minutes.
      if (!maintenance) return;
      this.sql('DELETE FROM runs WHERE started_at < ?').run(now - RUN_HISTORY_MS);
      this.trimQuality();
      // Same sweep, same reason. A check is a handful of rows per pass, but a
      // pass runs hourly forever. The misses go first and on their own clock --
      // they are the bulk of the database and are read over days, while the
      // summary rows they hang off are read over months. See
      // `RULE_CHECK_MISS_HISTORY_MS`.
      this.sql('DELETE FROM rule_check_misses WHERE checked_at < ?').run(
        now - RULE_CHECK_MISS_HISTORY_MS,
      );
      this.sql('DELETE FROM rule_checks WHERE checked_at < ?').run(now - RULE_CHECK_HISTORY_MS);
      // Same sweep, same place, same bargain. The ledger is written by the
      // poller rather than by a pass, so trimming it here means an install
      // nobody watches never accumulates rows *and* never pays to look -- the
      // index seek matches nothing on all but the first pass of the day.
      this.sql('DELETE FROM stream_legs WHERE ended_at < ?').run(now - STABILITY_HISTORY_MS);
      // Same sweep, same bargain. `put()` caps each stream's history as it
      // writes, but a stream that stays managed and stops being probed is never
      // written again, so only an age sweep retires its rows -- a seek on
      // `probe_history_time`. One that stops being managed goes with
      // `pruneOutside`.
      this.sql('DELETE FROM probe_history WHERE probed_at < ?').run(now - PROBE_HISTORY_MS);
      this.sql('DELETE FROM reorder_history WHERE written_at < ?').run(now - REORDER_HISTORY_MS);
      this.sql('DELETE FROM primary_retention WHERE updated_at < ?').run(now - REORDER_HISTORY_MS);
      this.sql('DELETE FROM channel_order_locks WHERE expires_at <= ?').run(now);
      this.sql('DELETE FROM channel_pauses WHERE paused_until > 0 AND paused_until <= ?').run(now);
      this.sql('DELETE FROM stream_stats_locks WHERE expires_at <= ?').run(now);
      this.sql('DELETE FROM probe_cache WHERE probed_at < ?').run(now - 30 * 86_400_000);
      this.sql('DELETE FROM soak_results WHERE completed_at < ?').run(now - 30 * 86_400_000);
      this.sql('DELETE FROM scoped_content_evidence WHERE observed_at < ?').run(now - 86_400_000);
      this.sql('DELETE FROM soak_loop_history WHERE observed_at <= ?').run(
        now - LOOP_HISTORY_TTL_MS,
      );
      this.sql('DELETE FROM playback_reports WHERE last_seen_at < ?').run(now - 30 * 86_400_000);
      this.sql('DELETE FROM screen_review WHERE captured_at <= ?').run(now - SCREEN_REVIEW_TTL_MS);
      this.sql(
        'UPDATE playback_reports SET holding_sample = NULL, holding_sample_at = NULL WHERE holding_sample_at <= ?',
      ).run(now - HOLDING_SAMPLE_TTL_MS);
      this.sql('DELETE FROM viewer_diagnostic_signals WHERE matched_at < ?').run(
        now - 30 * 86_400_000,
      );
    })();
    // A failed transaction must leave maintenance due for the next attempt.
    if (maintenance) {
      this.lastMaintenanceAt = now;
      // Run after the history sweep's transaction. Neither command is required
      // for correctness, so database contention cannot fail a worker pass.
      this.maintainDatabase();
    }
  }

  finishRun(runId: string, fields: RunUpdate = {}): void {
    const columnMap: Array<[keyof RunUpdate, string]> = [
      ['channels', 'channels'],
      ['probed', 'probed'],
      ['cached', 'cached'],
      ['dead', 'dead'],
      ['reordered', 'reordered'],
      ['unchanged', 'unchanged'],
      ['assigned', 'assigned'],
      ['removed', 'removed'],
      ['measured', 'measured'],
      ['skipped', 'skipped'],
      ['deferred', 'deferred'],
      ['backlog', 'backlog'],
      ['nextDueAt', 'next_due_at'],
      ['oldestProbedAt', 'oldest_probed_at'],
      ['error', 'error'],
      ['failureReason', 'failure_reason'],
    ];
    const entries = columnMap
      .filter(([key]) => fields[key] !== undefined)
      .map(([key, col]) => [col, fields[key]] as const);
    const setClause = entries.map(([col]) => `${col} = ?`).join(', ');

    // The durable counters move with the row, so the totals the metrics
    // publish stay monotonic after the runs table trims. Only the fields this
    // call carries move: the columns it leaves alone were NULL on the sum the
    // seeds took, and stay absent here for the same reason.
    const delta: Record<string, number> = {};
    for (const key of [
      'probed',
      'cached',
      'dead',
      'reordered',
      'assigned',
      'removed',
      'skipped',
    ] as const) {
      const n = fields[key];
      if (typeof n === 'number' && n !== 0) delta[key] = n;
    }
    const failed = Boolean(fields.error) || fields.failureReason !== undefined;
    if (failed) delta.failed = 1;
    this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE runs SET finished_at = ?, outcome = ?${setClause ? `, ${setClause}` : ''}
            WHERE run_id = ? AND finished_at IS NULL AND COALESCE(outcome, 'running') = 'running'`,
        )
        .run(
          Date.now(),
          failed ? 'failed' : 'completed',
          ...entries.map(([, value]) => value as string | number),
          runId,
        );
      // A stale worker can finish after a replacement has already classified
      // its row as interrupted. Preserve its probe counts without changing the
      // outcome or inventing an end time. Fill only fields that have not been
      // recorded yet, so a retried late finish cannot count them twice. An
      // error from the displaced worker must not turn the interruption into a
      // failed run in the daily stats.
      if (result.changes === 0) {
        if (entries.length === 0) return;
        const row = this.db
          .prepare(
            `SELECT ${entries.map(([col]) => col).join(', ')} FROM runs
              WHERE run_id = ? AND finished_at IS NULL AND outcome = 'interrupted'`,
          )
          .get(runId) as Record<string, string | number | null> | undefined;
        if (!row) return;

        const lateEntries = entries.filter(
          ([col, value]) =>
            col !== 'error' &&
            col !== 'failure_reason' &&
            value !== null &&
            (row[col] === null || row[col] === 0),
        );
        if (lateEntries.length === 0) return;

        const lateSetClause = lateEntries.map(([col]) => `${col} = ?`).join(', ');
        const lateResult = this.db
          .prepare(
            `UPDATE runs SET ${lateSetClause}
              WHERE run_id = ? AND finished_at IS NULL AND outcome = 'interrupted'
                AND ${lateEntries.map(([col]) => `(${col} IS NULL OR ${col} = 0)`).join(' AND ')}`,
          )
          .run(...lateEntries.map(([, value]) => value as string | number), runId);
        if (lateResult.changes === 0) return;

        const lateColumns = new Set(lateEntries.map(([col]) => col));
        const lateDelta = Object.fromEntries(
          Object.entries(delta).filter(([key]) => key !== 'failed' && lateColumns.has(key)),
        );
        if (Object.keys(lateDelta).length > 0) this.bumpLifetimeTotals(lateDelta);
        return;
      }

      // Keep the durable counters atomic with the terminal row state. That way
      // recovery and normal completion cannot leave a count behind or double it.
      this.bumpLifetimeTotals(delta);
    })();
  }

  /**
   * Mark open runs interrupted after this process has acquired the worker lock.
   *
   * An unfinished row is only abandoned once the exclusive lock is ours: a
   * worker that failed to acquire the lock must leave the active run untouched.
   * `finished_at` remains NULL because recovery cannot know when the old worker
   * stopped. The outcome and its lifetime counter change in one transaction, so
   * repeating recovery is safe and cannot double-count.
   */
  interruptUnfinishedRuns(): number {
    return this.db.transaction(() => {
      this.sql('UPDATE soak_requests SET started_at = NULL WHERE started_at IS NOT NULL').run();
      const result = this.sql(
        `UPDATE runs
            SET outcome = 'interrupted'
          WHERE finished_at IS NULL AND COALESCE(outcome, 'running') = 'running'`,
      ).run();
      if (result.changes > 0) this.bumpLifetimeTotals({ interrupted: result.changes });
      return result.changes;
    })();
  }

  /**
   * Cached verdicts for a set of streams, keyed by stream id.
   *
   * Batched rather than one `get` per stream: the editor wants the last probe
   * time and result for every stream on a channel at once, and a query per
   * stream would be dozens of round trips for one page render.
   *
   * One row per stream under pooling. A cache still holding the per-login
   * rows an earlier version wrote is folded through `pickBestVariant`, the
   * same choice the pass reports, so the upgrade reads correctly before the
   * sweep catches up. The default weights serve: this reader is for display,
   * and the ranking pass supplies its own.
   */
  verdicts(
    streamIds: number[],
    identities?: ReadonlyMap<number, { streamHash: string }>,
  ): Map<number, { probedAt: number; alive: boolean; result: ProbeResult; audioOnly: boolean }> {
    const out = new Map<
      number,
      { probedAt: number; alive: boolean; result: ProbeResult; audioOnly: boolean }
    >();
    if (streamIds.length === 0) return out;

    // Chunked to stay under SQLite's bound-variable limit on a large channel.
    for (let i = 0; i < streamIds.length; i += 400) {
      const chunk = streamIds.slice(i, i + 400);
      const holes = chunk.map(() => '?').join(',');
      // Not cached: one bind hole per id, so the text varies with the chunk.
      const rawRows = this.db
        .prepare(
          `SELECT rowid AS row_id, stream_id, stream_hash, variant_id, probed_at, alive, result, audio_only FROM probe_cache
           WHERE stream_id IN (${holes})`,
        )
        .all(...chunk) as Array<{
        stream_id: number;
        row_id: number;
        stream_hash: string;
        variant_id: number;
        probed_at: number;
        alive: number;
        result: string;
        audio_only: number;
      }>;
      const newestByStream = new Map<number, (typeof rawRows)[number]>();
      for (const row of rawRows) {
        if (identities && identities.get(row.stream_id)?.streamHash !== row.stream_hash) continue;
        const newest = newestByStream.get(row.stream_id);
        if (
          !newest ||
          row.probed_at > newest.probed_at ||
          (row.probed_at === newest.probed_at && row.row_id > newest.row_id)
        ) {
          newestByStream.set(row.stream_id, row);
        }
      }
      const rows = rawRows.filter(
        (row) => newestByStream.get(row.stream_id)?.stream_hash === row.stream_hash,
      );
      const byStream = new Map<number, Array<{ variantId: number; row: (typeof rows)[number] }>>();
      for (const row of rows) {
        const list = byStream.get(row.stream_id) ?? [];
        list.push({ variantId: row.variant_id, row });
        byStream.set(row.stream_id, list);
      }
      for (const [streamId, entries] of byStream) {
        const verdicts: VariantVerdict[] = [];
        for (const { variantId, row } of entries) {
          try {
            verdicts.push({ variantId, result: JSON.parse(row.result) as ProbeResult });
          } catch {
            // An unreadable row is simply an unknown verdict.
          }
        }
        const audioOnly = Boolean(newestByStream.get(streamId)?.audio_only);
        const best = pickBestVariant(verdicts, undefined, audioOnly);
        if (best) {
          // The newest verdict any login contributed: "when did we last look
          // at this stream through any of its logins".
          const probedAt = entries.reduce((max, e) => Math.max(max, e.row.probed_at), 0);
          out.set(streamId, { probedAt, alive: best.alive, result: best, audioOnly });
        }
      }
    }
    return out;
  }

  /**
   * Past verdicts per stream from `probe_history`, newest first, at most
   * `limit` each, and only those probed strictly after `since` when given.
   *
   * With `streamIds` it reads just those streams; without, every stream that
   * has history in range -- which with `since` is "what has been probed since
   * I last asked". A stream with nothing in range is absent from the map
   * rather than mapped to an empty list. Rows are as written: no variant fold,
   * because history is only ever written pooled.
   */
  probeHistory(options: {
    streamIds?: number[];
    since?: number | null;
    limit: number;
  }): Map<number, Array<{ probedAt: number; alive: boolean; result: ProbeResult }>> {
    const { streamIds, limit } = options;
    // Every real probed_at is positive, so -1 keeps every row.
    const since = options.since ?? -1;
    const out = new Map<number, Array<{ probedAt: number; alive: boolean; result: ProbeResult }>>();
    const query = (streamFilter: string) =>
      `SELECT stream_id, probed_at, alive, result FROM (
         SELECT stream_id, probed_at, alive, result,
                ROW_NUMBER() OVER (
                  PARTITION BY stream_id ORDER BY probed_at DESC, rowid DESC
                ) AS rank
           FROM probe_history
          WHERE probed_at > ? ${streamFilter}
       ) WHERE rank <= ?
       ORDER BY stream_id, rank`;
    type Row = { stream_id: number; probed_at: number; alive: number; result: string };
    const collect = (rows: Row[]) => {
      for (const row of rows) {
        let result: ProbeResult;
        try {
          result = JSON.parse(row.result) as ProbeResult;
        } catch {
          // An unreadable row is a gap in the history, not a failed read.
          continue;
        }
        const list = out.get(row.stream_id) ?? [];
        list.push({ probedAt: row.probed_at, alive: row.alive === 1, result });
        out.set(row.stream_id, list);
      }
    };

    if (streamIds === undefined) {
      collect(this.sql(query('')).all(since, limit) as Row[]);
      return out;
    }
    // Chunked to stay under SQLite's bound-variable limit, as `verdicts()` is.
    for (let i = 0; i < streamIds.length; i += 400) {
      const chunk = streamIds.slice(i, i + 400);
      const holes = chunk.map(() => '?').join(',');
      // Not cached: one bind hole per id, so the text varies with the chunk.
      collect(
        this.db.prepare(query(`AND stream_id IN (${holes})`)).all(since, ...chunk, limit) as Row[],
      );
    }
    return out;
  }

  /**
   * Every stream whose folded verdict is dead or a black screen -- the same
   * per-stream status the channel editor shows, collected for the whole cache
   * at once. Until now that status was only reachable one channel at a time.
   *
   * The candidate set is SQL, the fold is `verdicts()`'s, for the same two
   * reasons it folds there. A cache written by the per-login probing that
   * preceded pooling holds a row per login, and those rows must read as one
   * stream: dead only when *every* login is (`MAX(alive) = 0`, the same
   * definition `cacheStats` counts by), so a stream with one working login
   * never appears here. And the fold -- not the row -- decides the status,
   * because `pickBestVariant` prefers a usable login to a black-screened one
   * and a stream is only listed when the verdict that survives is itself dead
   * or black. Black-screened-but-alive streams reach this list through the
   * materialised `black` column of the candidate query and then survive (or
   * not) the same fold everything else does.
   *
   * Both the gate and the rows are scoped to each stream's *current* hash --
   * the newest verdict's, `rowid` breaking a same-millisecond tie, which is
   * the rule `currentHashOnly` applies for `deadStreaks` and `verdicts()`
   * applies for display, moved into the query so they cannot disagree. Rows
   * from a hash other than the newest one survive in old databases (`put()`
   * only began sweeping them when it wrote) and in the window before a changed
   * URL is re-probed, and read across hashes they lie both ways: a stale alive
   * verdict satisfies `MAX(alive) = 0`'s negation and hides a stream that is
   * dead now, while a stale dead or black one drags a moved stream into the
   * candidate set on evidence its current URL never earned.
   *
   * The winner's `dead_streak` is recovered by reference identity:
   * `pickBestVariant` returns one of the objects handed to it, so the entry
   * whose `result` *is* the winner names the row it came from. A streak on a
   * black winner reads 0 -- `put()` resets it on any alive verdict -- which is
   * fine; the streak is a property of being dead, not of being black.
   *
   * Unordered: presentation order belongs to whoever is displaying these.
   */
  deadStreams(): DeadStreamRow[] {
    const rows = this.sql(
      `WITH ranked AS (
         SELECT stream_id,
                stream_hash,
                ROW_NUMBER() OVER (
                  PARTITION BY stream_id ORDER BY probed_at DESC, rowid DESC
                ) AS rank,
                FIRST_VALUE(stream_hash) OVER (
                  PARTITION BY stream_id ORDER BY probed_at DESC, rowid DESC
                ) AS current_hash
           FROM probe_cache
       ),
       current_hash AS (
         SELECT stream_id, current_hash FROM ranked WHERE rank = 1
       )
       SELECT p.stream_id, p.variant_id, p.probed_at, p.result, p.dead_streak
         FROM probe_cache p
         JOIN current_hash c ON c.stream_id = p.stream_id AND c.current_hash = p.stream_hash
        WHERE p.stream_id IN (
          SELECT g.stream_id
            FROM probe_cache g
            JOIN current_hash cg
              ON cg.stream_id = g.stream_id AND cg.current_hash = g.stream_hash
           GROUP BY g.stream_id
          HAVING MAX(g.alive) = 0 OR COALESCE(SUM(g.black), 0) > 0
        )`,
    ).all() as Array<{
      stream_id: number;
      variant_id: number;
      probed_at: number;
      result: string;
      dead_streak: number;
    }>;

    const byStream = new Map<
      number,
      Array<{ variantId: number; probedAt: number; deadStreak: number; parsed: ProbeResult }>
    >();
    for (const row of rows) {
      try {
        const entry = {
          variantId: row.variant_id,
          probedAt: row.probed_at,
          deadStreak: row.dead_streak,
          parsed: JSON.parse(row.result) as ProbeResult,
        };
        const list = byStream.get(row.stream_id) ?? [];
        list.push(entry);
        byStream.set(row.stream_id, list);
      } catch {
        // An unreadable row is simply no verdict, as `verdicts` reads it.
      }
    }

    const out: DeadStreamRow[] = [];
    for (const [streamId, entries] of byStream) {
      const best = pickBestVariant(
        entries.map((e) => ({ variantId: e.variantId, result: e.parsed })),
      );
      if (!best || verdictStatus(best) === 'live') continue;
      const winner = entries.find((e) => e.parsed === best);
      out.push({
        streamId,
        probedAt: entries.reduce((max, e) => Math.max(max, e.probedAt), 0),
        deadStreak: winner?.deadStreak ?? 0,
        result: best,
      });
    }
    return out;
  }

  /**
   * Every stream the cache holds a verdict for: the population a provider's
   * dead share is measured against.
   *
   * This is the set of streams Podium actually manages, kept that way by
   * `pruneOutside`, which deletes every row outside the candidate set. The
   * provider's own catalogue is the wrong denominator by one to two orders of
   * magnitude -- see `providersInOutage`.
   */
  probedStreamIds(): Set<number> {
    const rows = this.sql('SELECT DISTINCT stream_id FROM probe_cache').all() as Array<{
      stream_id: number;
    }>;
    return new Set(rows.map((row) => row.stream_id));
  }

  /**
   * Managed channels that ended with nothing watchable on them.
   *
   * "Watchable" is the current verdict being alive and not a black slate --
   * the same bar the ranking applies, and for the same reason: a slate is not
   * a fallback. A channel where every stream answers that description has no
   * position a viewer can be put on, whatever the order says.
   *
   * A channel no stream has ever been measured on is *unknown*, not down, and
   * is excluded (`measured > 0`): announcing a channel as down on the strength
   * of an empty cache would be a lie about evidence nobody has gathered yet.
   *
   * Scoped to the `catalogue` table, which holds only the channels Podium
   * manages -- the degraded sweep exists to tell the operator about channels
   * Podium is responsible for, not about the rest of the lineups.
   *
   * The current-verdict CTE is the one `deadStreams` uses: variants share a
   * stream id, so the newest row's hash decides which rows are current, and
   * a stream is usable if any current row watched alive with picture. The
   * lead columns ride the same GROUP BY -- slot 0 is what a viewer is served
   * first, and the notification should say what they would actually hit.
   */
  degradedChannels(): DegradedChannelRow[] {
    const rows = this.sql(
      `WITH ranked AS (
         SELECT stream_id,
                stream_hash,
                ROW_NUMBER() OVER (
                  PARTITION BY stream_id ORDER BY probed_at DESC, rowid DESC
                ) AS rank,
                FIRST_VALUE(stream_hash) OVER (
                  PARTITION BY stream_id ORDER BY probed_at DESC, rowid DESC
                ) AS current_hash
           FROM probe_cache
       ),
       current_hash AS (
         SELECT stream_id, current_hash FROM ranked WHERE rank = 1
       ),
       usable AS (
         SELECT DISTINCT p.stream_id
           FROM probe_cache p
           JOIN current_hash c ON c.stream_id = p.stream_id AND c.current_hash = p.stream_hash
          WHERE p.alive = 1 AND p.black = 0
       ),
       measured AS (
         SELECT DISTINCT stream_id FROM current_hash
       )
       SELECT g.channel_id,
              g.channel_name,
              COUNT(*) AS slots,
              SUM(CASE WHEN u.stream_id IS NOT NULL THEN 1 ELSE 0 END) AS usable,
              SUM(CASE WHEN m.stream_id IS NOT NULL THEN 1 ELSE 0 END) AS measured,
              MAX(CASE WHEN g.slot = 0 THEN g.stream_id END) AS lead_stream_id,
              MAX(CASE WHEN g.slot = 0 THEN g.provider_name END) AS lead_provider
         FROM catalogue g
         LEFT JOIN usable u ON u.stream_id = g.stream_id
         LEFT JOIN measured m ON m.stream_id = g.stream_id
        GROUP BY g.channel_id, g.channel_name
       HAVING usable = 0 AND measured > 0`,
    ).all() as Array<{
      channel_id: number;
      channel_name: string;
      slots: number;
      usable: number;
      measured: number;
      lead_stream_id: number | null;
      lead_provider: string | null;
    }>;
    return rows.map((row) => ({
      channelId: row.channel_id,
      channelName: row.channel_name,
      slots: row.slots,
      usable: row.usable,
      leadStreamId: row.lead_stream_id,
      leadProvider: row.lead_provider,
    }));
  }

  /**
   * What the current verdict on one stream says, in the three words the
   * webhook payload uses, or null when the stream has none.
   *
   * "Live" needs an alive row that is not black; if every current row is
   * alive-but-black the stream is black, and otherwise dead. This is the
   * per-stream cut of the same CTE `deadStreams` and `degradedChannels` run,
   * for naming the lead stream of a channel in one notification.
   */
  streamVerdictStatus(streamId: number): 'live' | 'black' | 'dead' | null {
    const row = this.sql(
      `WITH ranked AS (
         SELECT stream_hash,
                ROW_NUMBER() OVER (
                  PARTITION BY stream_id ORDER BY probed_at DESC, rowid DESC
                ) AS rank,
                FIRST_VALUE(stream_hash) OVER (
                  PARTITION BY stream_id ORDER BY probed_at DESC, rowid DESC
                ) AS current_hash
           FROM probe_cache
          WHERE stream_id = ?
       ),
       current_hash AS (
         SELECT current_hash FROM ranked WHERE rank = 1
       )
       SELECT CASE
                WHEN SUM(CASE WHEN p.alive = 1 AND p.black = 0 THEN 1 ELSE 0 END) > 0
                  THEN 'live'
                WHEN SUM(CASE WHEN p.alive = 1 THEN 1 ELSE 0 END) > 0
                  THEN 'black'
                WHEN COUNT(*) > 0
                  THEN 'dead'
                ELSE NULL
              END AS status
         FROM probe_cache p
         JOIN current_hash c ON c.current_hash = p.stream_hash
        WHERE p.stream_id = ?`,
    ).get(streamId, streamId) as { status: 'live' | 'black' | 'dead' | null };
    return row?.status ?? null;
  }

  /**
   * What the catalogue would serve first on a channel, or null when the
   * channel is no longer catalogued at all -- which is its own kind of
   * recovery, and gets a recovery event with no lead rather than silence.
   */
  catalogueLead(channelId: number): { streamId: number; provider: string } | null {
    const row = this.sql(
      'SELECT stream_id, provider_name FROM catalogue WHERE channel_id = ? AND slot = 0',
    ).get(channelId) as { stream_id: number; provider_name: string } | undefined;
    return row ? { streamId: row.stream_id, provider: row.provider_name } : null;
  }

  /** Every webhook-transition tracking row. The table is tiny by design. */
  notifyStateAll(): Array<{ key: string; value: string; at: number }> {
    return this.sql('SELECT key, value, at FROM notify_state').all() as Array<{
      key: string;
      value: string;
      at: number;
    }>;
  }

  notifyStateSet(key: string, value: string, at: number): void {
    this.sql('INSERT OR REPLACE INTO notify_state (key, value, at) VALUES (?, ?, ?)').run(
      key,
      value,
      at,
    );
  }

  notifyStateDelete(key: string): void {
    this.sql('DELETE FROM notify_state WHERE key = ?').run(key);
  }

  /**
   * The consecutive-dead count for each of `streamIds` whose verdict *right
   * now* is dead. A stream that is alive, black, or unprobed is simply absent.
   *
   * Read at the moment a write is decided rather than taken from a pass-start
   * snapshot, because both directions of the difference matter and removal has
   * no undo. A stream the pass has just probed alive has had its streak reset
   * by `put()` in the same breath, and a snapshot taken before the probes
   * would still be holding the streak that condemns it. A stream that reached
   * the threshold *during* the pass is in the opposite position, and a
   * snapshot would spare it until the next one.
   *
   * Scoped to the ids a channel is about to be written with, so it stays an
   * indexed lookup on a handful of rows rather than the full-cache scan
   * `deadStreams` does for the pass-level outage judgement.
   */
  deadStreaks(streamIds: number[]): Map<number, number> {
    const out = new Map<number, number>();
    if (streamIds.length === 0) return out;

    // Chunked to stay under SQLite's bound-variable limit, as `verdicts` is.
    for (let i = 0; i < streamIds.length; i += 400) {
      const chunk = streamIds.slice(i, i + 400);
      const holes = chunk.map(() => '?').join(',');
      // Not cached: one bind hole per id, so the text varies with the chunk.
      const rows = this.db
        .prepare(
          `SELECT rowid AS row_id, stream_id, stream_hash, variant_id, probed_at, result, dead_streak
           FROM probe_cache WHERE stream_id IN (${holes})`,
        )
        .all(...chunk) as Array<{
        row_id: number;
        stream_id: number;
        stream_hash: string;
        variant_id: number;
        probed_at: number;
        result: string;
        dead_streak: number;
      }>;

      const byStream = new Map<number, CacheRowFold[]>();
      for (const row of rows) {
        try {
          const entry = {
            streamHash: row.stream_hash,
            variantId: row.variant_id,
            probedAt: row.probed_at,
            rowId: row.row_id,
            deadStreak: row.dead_streak,
            parsed: JSON.parse(row.result) as ProbeResult,
          };
          const list = byStream.get(row.stream_id) ?? [];
          list.push(entry);
          byStream.set(row.stream_id, list);
        } catch {
          // An unreadable row is simply no verdict, as `verdicts` reads it.
        }
      }

      for (const [streamId, all] of byStream) {
        const entries = currentHashOnly(all);
        const best = pickBestVariant(
          entries.map((e) => ({ variantId: e.variantId, result: e.parsed })),
        );
        // Only *dead* counts. A black screen and a stream under the bitrate
        // floor are both alive: they sink in the ranking, and `put()` has
        // already put their streak back to zero.
        if (!best || verdictStatus(best) !== 'dead') continue;
        const winner = entries.find((e) => e.parsed === best);
        out.set(streamId, winner?.deadStreak ?? 0);
      }
    }
    return out;
  }

  recentRuns(limit = 20): RunRow[] {
    // rowid breaks ties: two runs started in the same millisecond would
    // otherwise come back in arbitrary order.
    return this.sql('SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(
      limit,
    ) as RunRow[];
  }

  /**
   * Claim the worker lock, or report who holds it.
   *
   * A lock whose heartbeat has gone stale is taken over: a worker that was
   * SIGKILLed never releases, and the alternative is a deployment that stays
   * dead until someone clears a row by hand.
   *
   * The claim is one statement, and the condition lives in its `WHERE` rather
   * than in a read before it. A read-then-write across two statements is not a
   * lock at all between two *processes*: both workers of a rolling deployment
   * start within milliseconds of each other, both find the row absent or
   * stale, and both then write themselves in and believe they won. The upsert
   * below can only update a row that is already ours or already stale, and
   * SQLite decides that while holding the write lock, so exactly one of two
   * simultaneous claims changes a row. The loser reads the holder afterwards --
   * for the log line only, which is why that read may safely be racy.
   */
  acquireLock(owner: string, staleAfterMs = STALE_LOCK_MS): { ok: boolean; heldBy?: string } {
    const now = Date.now();
    const result = this.sql(
      `INSERT INTO worker_lock (id, owner, heartbeat) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, heartbeat = excluded.heartbeat
         WHERE worker_lock.owner = excluded.owner OR worker_lock.heartbeat <= ?`,
    ).run(owner, now, now - staleAfterMs);
    if (result.changes === 1) return { ok: true };

    const row = this.sql('SELECT owner FROM worker_lock WHERE id = 1').get() as
      | { owner: string }
      | undefined;
    return { ok: false, heldBy: row?.owner };
  }

  /**
   * Say we are still here, and report whether the lock is still ours.
   *
   * False means another worker took it over -- which can only happen after our
   * heartbeats stopped landing for the staleness window, but "can only happen"
   * is exactly the assumption a stalled event loop, a suspended container or a
   * clock step breaks. A worker that keeps passing after losing the lock is the
   * thing the lock exists to prevent: two processes probing the same streams
   * and racing each other's reorders into Dispatcharr. The caller stops.
   */
  heartbeat(owner: string): boolean {
    const result = this.sql('UPDATE worker_lock SET heartbeat = ? WHERE id = 1 AND owner = ?').run(
      Date.now(),
      owner,
    );
    return result.changes === 1;
  }

  releaseLock(owner: string): void {
    this.sql('DELETE FROM worker_lock WHERE id = 1 AND owner = ?').run(owner);
  }

  /** Every stored setting. */
  settings(): Record<string, string> {
    const rows = this.sql('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  }

  /**
   * Write settings. A value of null removes the key, which is how a field is
   * handed back to whatever the environment provides.
   */
  setSettings(values: Record<string, string | null>): void {
    const upsert = this.sql(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    const remove = this.sql('DELETE FROM settings WHERE key = ?');
    const touch = this.sql('UPDATE settings SET updated_at = ?');
    const now = Date.now();
    this.db.transaction(() => {
      let deleted = false;
      for (const [key, value] of Object.entries(values)) {
        if (value === null) {
          if (remove.run(key).changes > 0) deleted = true;
        } else {
          upsert.run(key, value, now);
        }
      }
      // A save that only removes keys runs deletes alone, and a delete touches
      // no timestamp -- so MAX(updated_at) stays exactly where it was, and
      // settingsVersion(), which is that MAX, does not move. Every reader
      // hangs off that version: the web's config() cache and the worker's
      // liveConfig() would both have gone on serving the config as it was
      // before the save, silently keeping a field the operator just cleared.
      // Clearing is a change like any other, so stamp the surviving rows. On
      // a table the save emptied there is nothing left to stamp, but the
      // version is then 0, which is itself different from any populated
      // state -- the readers reload either way.
      if (deleted) touch.run(now);
    })();
  }

  /** When settings last changed, so readers can cheaply detect an edit. */
  settingsVersion(): number {
    const row = this.sql('SELECT MAX(updated_at) AS v FROM settings').get() as {
      v: number | null;
    };
    return row.v ?? 0;
  }

  setProgress(progress: Omit<Progress, 'updatedAt'>): void {
    this.sql(
      `INSERT INTO progress (id, updated_at, payload) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, payload = excluded.payload`,
    ).run(Date.now(), JSON.stringify(progress));
  }

  getProgress(): Progress {
    const row = this.sql('SELECT updated_at, payload FROM progress WHERE id = 1').get() as
      | { updated_at: number; payload: string }
      | undefined;
    if (!row) return IDLE_PROGRESS;
    try {
      return { ...(JSON.parse(row.payload) as Progress), updatedAt: row.updated_at };
    } catch {
      return IDLE_PROGRESS;
    }
  }

  /** Every outstanding re-check request. */
  refreshMarks(): RefreshMarks {
    const rows = this.sql('SELECT group_id, forced_at FROM refresh_marks').all() as Array<{
      group_id: number;
      forced_at: number;
    }>;
    const marks: RefreshMarks = { all: null, byGroup: new Map(), byChannel: new Map() };
    for (const row of rows) {
      if (row.group_id === ALL_GROUPS) marks.all = row.forced_at;
      else marks.byGroup.set(row.group_id, row.forced_at);
    }
    const channelRows = this.sql(
      'SELECT channel_id, forced_at FROM channel_refresh_marks',
    ).all() as Array<{
      channel_id: number;
      forced_at: number;
    }>;
    for (const row of channelRows) marks.byChannel.set(row.channel_id, row.forced_at);
    return marks;
  }

  /**
   * Ask for everything in a scope to be re-checked, from `at` onwards.
   *
   * Re-marking an already-marked scope moves the instant forward rather than
   * stacking, which is what someone clicking the button twice means: re-check
   * it as of now.
   */
  setRefreshMark(groupId: number, at: number = Date.now()): void {
    this.sql(
      `INSERT INTO refresh_marks (group_id, forced_at) VALUES (?, ?)
       ON CONFLICT(group_id) DO UPDATE SET forced_at = excluded.forced_at`,
    ).run(groupId, at);
  }

  /**
   * Cancel a request, or retire one a pass found satisfied. Returns how many
   * marks that cleared.
   *
   * With `at`, only that exact request goes: a pass must not drop a mark that
   * was re-armed after the snapshot it planned against, because the newer
   * request retired verdicts that pass never counted.
   */
  clearRefreshMark(groupId: number, at?: number): number {
    if (at === undefined) {
      return this.sql('DELETE FROM refresh_marks WHERE group_id = ?').run(groupId).changes;
    }
    return this.sql('DELETE FROM refresh_marks WHERE group_id = ? AND forced_at = ?').run(
      groupId,
      at,
    ).changes;
  }

  /**
   * Drop every per-group mark, leaving any whole-catalogue one alone.
   *
   * Used when a whole-catalogue request arrives and subsumes them: a group mark
   * underneath it can only retire verdicts the catalogue-wide one has already
   * retired, and leaving it there means cancelling the big request quietly
   * leaves the small ones behind still running.
   */
  clearGroupRefreshMarks(): number {
    return this.sql('DELETE FROM refresh_marks WHERE group_id <> ?').run(ALL_GROUPS).changes;
  }

  /** `setRefreshMark`, for one channel. */
  setChannelRefreshMark(channelId: number, at: number = Date.now()): void {
    this.sql(
      `INSERT INTO channel_refresh_marks (channel_id, forced_at) VALUES (?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET forced_at = excluded.forced_at`,
    ).run(channelId, at);
  }

  /** `clearRefreshMark`, for one channel -- with `at`, only that exact request. */
  clearChannelRefreshMark(channelId: number, at?: number): number {
    if (at === undefined) {
      return this.sql('DELETE FROM channel_refresh_marks WHERE channel_id = ?').run(channelId)
        .changes;
    }
    return this.sql('DELETE FROM channel_refresh_marks WHERE channel_id = ? AND forced_at = ?').run(
      channelId,
      at,
    ).changes;
  }

  /**
   * Drop every per-channel mark, for the same reason `clearGroupRefreshMarks`
   * drops the per-group ones when a whole-catalogue request arrives.
   *
   * A group request leaves them alone: the overlap is harmless, since a channel
   * is held to the later of the two instants, and working out which channels a
   * group holds would mean asking Dispatcharr from a route that otherwise never
   * does.
   */
  clearChannelRefreshMarks(): number {
    return this.sql('DELETE FROM channel_refresh_marks').run().changes;
  }

  /**
   * A monotonic stamp over the marks, for a reader that wants to know whether a
   * new request has arrived without caring which.
   *
   * This is what the worker's heartbeat watches: an idle loop can be asleep for
   * PODIUM_IDLE_MAX_MS, and a re-check that waits that long for its first pass
   * is not a button anybody would press twice. Only *new* requests move it --
   * a cancel lowers it, and nothing should wake for a cancel.
   */
  refreshMarksVersion(): number {
    const row = this.sql(
      `SELECT MAX(v) AS v FROM (
         SELECT MAX(forced_at) AS v FROM refresh_marks
         UNION ALL SELECT MAX(forced_at) FROM channel_refresh_marks
       )`,
    ).get() as { v: number | null };
    return row.v ?? 0;
  }

  /**
   * Aggregate probe-cache state, for metrics.
   *
   * `oldestProbedAt` is the freshness signal that matters: the pacer targets
   * "every stream checked within max_age", so the oldest entry is how far
   * behind that target the install actually is.
   *
   * Counted per *stream* (a stream with several logins is several rows but
   * one entry on every page that reads this): alive when any login is, as old
   * as its least-recently-checked login.
   */
  cacheStats(): { total: number; alive: number; dead: number; oldestProbedAt: number | null } {
    const row = this.sql(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(alive), 0) AS alive,
              MIN(probed_at) AS oldest
       FROM (SELECT MAX(alive) AS alive, MIN(probed_at) AS probed_at
             FROM probe_cache GROUP BY stream_id)`,
    ).get() as { total: number; alive: number; oldest: number | null };
    return {
      total: row.total,
      alive: row.alive,
      dead: row.total - row.alive,
      oldestProbedAt: row.oldest,
    };
  }

  /** Cache state as the progress page reads it: alive, dead, stale, due. */
  cacheHealth(
    liveTtlMs: number,
    deadTtlMs: number,
    now = Date.now(),
    deadTtlMaxMs: number = deadTtlMs,
    unknownBitrateTtlMs = 0,
    forcedAt = 0,
  ): CacheHealth {
    // `ttlFor` in SQL, so "when is this due" answers the same here as it does in
    // the planner. Two-argument MIN/MAX are SQLite's scalar forms, not
    // aggregates; the shift is the doubling and is clamped for the same reason
    // the TypeScript is. The materialized bitrate is NULL for a migrated
    // corrupt verdict, which leaves it on the plain live lifetime.
    const ttl = `CASE
                   WHEN alive = 0
                     THEN MIN(:deadMax, :dead * (1 << MIN(MAX(dead_streak - 1, 0), 30)))
                   WHEN :unknown > 0
                        AND bitrate_kbps IS NOT NULL
                        AND bitrate_kbps <= 0
                     THEN MIN(:live, :unknown)
                   ELSE :live
                 END`;
    // A whole-catalogue re-check request brings every older verdict due now,
    // exactly as the planner reads it. Only the global mark is applied: this
    // table has stream ids and no idea which channel -- let alone which group --
    // any of them belongs to, and a per-group mark cannot be answered without
    // matching. The number that does account for those is the pass's own
    // `backlog`, which the progress page prefers over this one anyway.
    const due = `CASE WHEN probed_at <= :forced THEN :now ELSE probed_at + ${ttl} END`;
    // One row per *stream*, not per verdict. That is one and the same thing
    // under pooling; it still matters for a cache holding the per-login rows an
    // earlier version wrote, where counting verdicts would read as more streams
    // than exist.
    const row = this.sql(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(alive), 0)      AS alive,
              MIN(probed_at)               AS oldest,
              MAX(probed_at)               AS newest,
              MIN(due)                     AS nextDue,
              COALESCE(SUM(due <= :now), 0) AS due,
              COALESCE(SUM(probed_at >  :now - 3600000), 0)  AS hour,
              COALESCE(SUM(probed_at <= :now - 3600000
                       AND probed_at >  :now - 21600000), 0) AS sixHours,
              COALESCE(SUM(probed_at <= :now - 21600000
                       AND probed_at >  :now - 86400000), 0) AS day,
              COALESCE(SUM(probed_at <= :now - 86400000), 0) AS older
       FROM (SELECT MAX(alive) AS alive, MIN(probed_at) AS probed_at, MIN(${due}) AS due
             FROM probe_cache GROUP BY stream_id)`,
    ).get({
      live: liveTtlMs,
      dead: deadTtlMs,
      deadMax: Math.max(deadTtlMaxMs, deadTtlMs),
      unknown: unknownBitrateTtlMs,
      forced: forcedAt,
      now,
    }) as Record<string, number | null>;
    const total = (row.total as number) ?? 0;
    const alive = (row.alive as number) ?? 0;
    return {
      total,
      alive,
      dead: total - alive,
      oldestProbedAt: row.oldest ?? null,
      newestProbedAt: row.newest ?? null,
      due: (row.due as number) ?? 0,
      nextDueAt: row.nextDue ?? null,
      ages: {
        hour: (row.hour as number) ?? 0,
        sixHours: (row.sixHours as number) ?? 0,
        day: (row.day as number) ?? 0,
        older: (row.older as number) ?? 0,
      },
    };
  }

  /** Run totals over a window -- "what has it done today", not since install. */
  runStats(sinceMs: number): RunStats {
    const row = this.sql(
      `SELECT COUNT(*) AS passes,
              COALESCE(SUM(probed > 0 OR reordered > 0), 0) AS working,
              COALESCE(SUM(probed), 0)    AS probed,
              COALESCE(SUM(dead), 0)      AS dead,
              COALESCE(SUM(reordered), 0) AS reordered,
              COALESCE(SUM(error IS NOT NULL), 0) AS failed,
              COALESCE(SUM(outcome = 'interrupted'), 0) AS interrupted
       FROM runs WHERE started_at >= ?`,
    ).get(sinceMs) as Record<string, number>;
    return {
      passes: row.passes ?? 0,
      working: row.working ?? 0,
      probed: row.probed ?? 0,
      dead: row.dead ?? 0,
      reordered: row.reordered ?? 0,
      failed: row.failed ?? 0,
      interrupted: row.interrupted ?? 0,
    };
  }

  /** Recent reliability by finish time. Interrupted rows have no known end time. */
  passReliability(now = Date.now()): PassReliability[] {
    const rows = this.sql(
      `WITH windows(days) AS (VALUES (1), (7))
       SELECT days, COALESCE(outcome, CASE WHEN error IS NULL THEN 'completed' ELSE 'failed' END)
                      AS result,
              failure_reason AS reason, COUNT(*) AS count, MAX(finished_at) AS lastAt
         FROM windows
         JOIN runs ON finished_at BETWEEN :now - days * 86400000 AND :now
        WHERE outcome IS NULL OR outcome IN ('completed', 'failed')
        GROUP BY days, result, reason`,
    ).all({ now }) as Array<{
      days: 1 | 7;
      result: 'completed' | 'failed';
      reason: string | null;
      count: number;
      lastAt: number;
    }>;

    return ([1, 7] as const).map((days) => {
      const reasons: PassReliability['reasons'] = {};
      let completed = 0;
      let failed = 0;
      let lastFailureAt: number | null = null;
      for (const row of rows) {
        if (row.days !== days) continue;
        if (row.result === 'completed') {
          completed += row.count;
          continue;
        }
        const reason = passFailureReason(row.reason);
        reasons[reason] = (reasons[reason] ?? 0) + row.count;
        if (reason === 'cancelled') continue;
        completed += row.count;
        failed += row.count;
        lastFailureAt = Math.max(lastFailureAt ?? row.lastAt, row.lastAt);
      }
      return {
        days,
        completed,
        failed,
        failureRate: completed > 0 ? failed / completed : null,
        lastFailureAt,
        reasons,
      };
    });
  }

  /**
   * Probes per hour over the recent past, oldest bucket first.
   *
   * Empty hours are filled in rather than omitted: a gap in the chart is the
   * interesting part, and a sparse array would draw as if it never happened.
   */
  activity(hours = 24, now = Date.now()): ActivityBucket[] {
    const start = Math.floor(now / 3_600_000) * 3_600_000 - (hours - 1) * 3_600_000;
    const rows = this.sql(
      // CAST, because a bound JS number arrives as a REAL and float division
      // would give 5.43 rather than the bucket index 5.
      `SELECT CAST((started_at - :start) / 3600000 AS INTEGER) AS bucket,
                COALESCE(SUM(probed), 0) AS probed,
                COALESCE(SUM(dead), 0)   AS dead
         FROM runs WHERE started_at >= :start GROUP BY bucket`,
    ).all({ start }) as Array<{ bucket: number; probed: number; dead: number }>;
    const byBucket = new Map(rows.map((r) => [r.bucket, r]));
    return Array.from({ length: hours }, (_, i) => ({
      from: start + i * 3_600_000,
      probed: byBucket.get(i)?.probed ?? 0,
      dead: byBucket.get(i)?.dead ?? 0,
    }));
  }

  /**
   * Lifetime totals across every recorded run, including pruned ones.
   *
   * Read from `lifetime_totals`, which the run lifecycle increments as rows
   * land -- the `runs` table itself is trimmed to RUN_HISTORY_MS, so a sum
   * over it would walk backwards and poison every rate() built on these
   * series.
   */
  runTotals(): {
    runs: number;
    failed: number;
    interrupted: number;
    probed: number;
    cached: number;
    dead: number;
    reordered: number;
    primaryChanged: number;
    backupsReshuffled: number;
    assigned: number;
    removed: number;
    skipped: number;
  } {
    const t = this.lifetimeTotals();
    return {
      runs: t.runs ?? 0,
      failed: t.failed ?? 0,
      interrupted: t.interrupted ?? 0,
      probed: t.probed ?? 0,
      cached: t.cached ?? 0,
      dead: t.dead ?? 0,
      reordered: t.reordered ?? 0,
      primaryChanged: t.primary_changed ?? 0,
      backupsReshuffled: t.backups_reshuffled ?? 0,
      assigned: t.assigned ?? 0,
      removed: t.removed ?? 0,
      skipped: t.skipped ?? 0,
    };
  }

  /**
   * Add to the durable lifetime counters.
   *
   * Every caller is inside the store's own synchronous write path, so the
   * counter can only fall behind the tables it mirrors if a crash lands
   * between the row write and the bump -- the same window every write here
   * has, and the same answer: the next seedless boot reconciles nothing, but
   * the error is bounded by one run.
   */
  bumpLifetimeTotals(delta: Record<string, number>): void {
    const entries = Object.entries(delta).filter(([, n]) => n !== 0);
    if (entries.length === 0) return;
    this.db.transaction(() => {
      for (const [key, n] of entries) {
        this.sql(
          `INSERT INTO lifetime_totals (key, n) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET n = n + excluded.n`,
        ).run(key, n);
      }
    })();
  }

  /** The durable lifetime counters, keyed as they were written. */
  lifetimeTotals(): Record<string, number> {
    const rows = this.sql('SELECT key, n FROM lifetime_totals').all() as Array<{
      key: string;
      n: number;
    }>;
    const out: Record<string, number> = {};
    for (const row of rows) out[row.key] = row.n;
    return out;
  }

  /** Who holds the worker lock, and how fresh their heartbeat is. */
  lockState(): { owner: string; heartbeat: number } | null {
    const row = this.sql('SELECT owner, heartbeat FROM worker_lock WHERE id = 1').get() as
      | { owner: string; heartbeat: number }
      | undefined;
    return row ?? null;
  }

  /** Drop cache rows untouched for a month, so the file cannot grow forever. */
  prune(olderThanMs = 30 * 86_400_000): number {
    return this.sql('DELETE FROM probe_cache WHERE probed_at < ?').run(Date.now() - olderThanMs)
      .changes;
  }

  /**
   * Record one settled verdict against the bucket its stream arrived in.
   *
   * Called for every stream a pass probes, alive or dead, because the dead
   * ones are half the signal: a bucket where a third of the streams never
   * answer is a bad bucket however fast the other two thirds run.
   *
   * Writes only -- no read-modify-write, no trim on the hot path. The trim is
   * `trimQuality`, run during periodic maintenance, because doing it per sample would turn
   * every probe into a delete against the largest table here for the sake of
   * a row count nobody reads between passes.
   */
  recordQuality(sample: QualitySample): void {
    this.sql(
      `INSERT INTO quality_samples
         (provider_id, provider_name, tier, group_id, group_name,
          channel_group_id, channel_group_name, policy_mode, stream_name,
          audio_only, sampled_at, alive, black, bitrate_kbps, measured, height, fps,
          video_codec)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      sample.providerId,
      sample.providerName,
      sample.tier,
      sample.groupId,
      sample.groupName,
      sample.channelGroupId,
      sample.channelGroupName,
      sample.policyMode,
      // Bounded rather than trusted. A name is provider-controlled text on the
      // hot path of every probe, and the mining this exists for reads tokens
      // out of the first few words, not the two hundredth.
      sample.streamName.slice(0, MAX_STREAM_NAME),
      sample.audioOnly ? 1 : 0,
      Date.now(),
      sample.alive ? 1 : 0,
      sample.black ? 1 : 0,
      Math.round(sample.bitrateKbps),
      sample.measured ? 1 : 0,
      Math.round(sample.height),
      sample.fps,
      sample.videoCodec,
    );
  }

  /**
   * Hold each bucket to its most recent `perBucket` samples, and drop samples
   * past `olderThanMs` outright.
   *
   * Two limits rather than one because they fail in opposite directions. The
   * age limit alone lets a provider with thousands of streams write an
   * unbounded table inside the window; the count limit alone keeps a bucket
   * that stopped being probed a year ago answering as though it were current.
   *
   * The bucket includes the policy the sample was probed under, so a provider's
   * event samples cannot be evicted by its VOD ones. Without that the cap and
   * the scope work against each other: a catalogue is mostly not events, so the
   * 400 most recent probes of a (provider, tier) are mostly out of scope, and
   * the gate would then be reading a window the trim had already emptied of
   * everything it wanted.
   */
  trimQuality(perBucket = SAMPLES_PER_BUCKET, olderThanMs = QUALITY_HISTORY_MS): number {
    let removed = this.sql('DELETE FROM quality_samples WHERE sampled_at < ?').run(
      Date.now() - olderThanMs,
    ).changes;
    removed += this.sql(
      `DELETE FROM quality_samples WHERE rowid IN (
         SELECT rowid FROM (
           SELECT rowid,
                  ROW_NUMBER() OVER (
                    PARTITION BY provider_id, tier, policy_mode
                        ORDER BY sampled_at DESC, rowid DESC
                  ) AS rank
             FROM quality_samples
         ) WHERE rank > ?
       )`,
    ).run(perBucket).changes;
    return removed;
  }

  /**
   * The rule set every later pass is checked against.
   *
   * Replaced rather than appended: there is one Teamarr instance and one
   * current answer to "what is it running". History lives in the checks, which
   * carry the date of the rules they used.
   */
  /** Covers the bounded HTTP read/replace/verify cycle, not catalogue reads or fitting. */
  tryTeamarrRuleLock(target: string) {
    const owner = randomUUID();
    const now = Date.now();
    const expiresAt = now + 120_000;
    const result = this.sql(
      `INSERT INTO teamarr_rule_locks (target, owner, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(target) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
       WHERE teamarr_rule_locks.expires_at <= ?`,
    ).run(target, owner, expiresAt, now);
    if (!result.changes) return null;
    return {
      current: () => Date.now() < expiresAt,
      release: () => {
        this.sql('DELETE FROM teamarr_rule_locks WHERE target = ? AND owner = ?').run(
          target,
          owner,
        );
      },
    };
  }

  teamarrPenalties(target?: string): TeamarrPenalty[] {
    const rows = (
      target === undefined
        ? this.sql('SELECT record FROM teamarr_penalties').all()
        : this.sql('SELECT record FROM teamarr_penalties WHERE target = ?').all(target)
    ) as {
      record: string;
    }[];
    return rows.map(({ record }) => JSON.parse(record) as TeamarrPenalty);
  }

  queueTeamarrPenalty(penalty: TeamarrPenalty): boolean {
    return (
      this.sql(
        `INSERT INTO teamarr_penalties (target, stream_id, record) VALUES (?, ?, ?)
       ON CONFLICT(target, stream_id) DO UPDATE SET record = excluded.record
       WHERE json_extract(teamarr_penalties.record, '$.state') = 'removed'
         AND json_extract(teamarr_penalties.record, '$.evidence.observationId') != ?`,
      ).run(
        penalty.target,
        penalty.stream.id,
        JSON.stringify(penalty),
        penalty.evidence.observationId,
      ).changes > 0
    );
  }

  saveTeamarrPenalty(penalty: TeamarrPenalty): void {
    this.sql(
      `UPDATE teamarr_penalties SET record = ? WHERE target = ? AND stream_id = ?
       AND json_extract(record, '$.marker') = ?`,
    ).run(JSON.stringify(penalty), penalty.target, penalty.stream.id, penalty.marker);
  }

  teamarrPenaltyControl(penalty: Pick<TeamarrPenalty, 'target' | 'stream'>) {
    return this.sql(
      `SELECT suppressed_at AS suppressedAt, exempt FROM teamarr_penalty_controls
       WHERE target = ? AND stream_id = ? AND stream_hash = ?`,
    ).get(penalty.target, penalty.stream.id, penalty.stream.streamHash) as
      | { suppressedAt: number; exempt: number }
      | undefined;
  }

  suppressTeamarrPenalties(rows: TeamarrPenalty[], action: 'remove' | 'exempt' | 'unexempt'): void {
    this.db
      .transaction(() => {
        const now = Date.now();
        const write = this.sql(
          `INSERT INTO teamarr_penalty_controls (target, stream_id, stream_hash, suppressed_at, exempt)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(target, stream_id, stream_hash) DO UPDATE SET suppressed_at = excluded.suppressed_at,
         exempt = CASE WHEN ? = 'remove' THEN teamarr_penalty_controls.exempt ELSE excluded.exempt END`,
        );
        for (const row of rows) {
          write.run(
            row.target,
            row.stream.id,
            row.stream.streamHash,
            now,
            Number(action === 'exempt'),
            action,
          );
        }
      })
      .immediate();
  }

  recentScopedContentIds(source: string, since: number): number[] {
    const rows = this.sql(
      `SELECT stream_id FROM scoped_content_evidence WHERE source = ? AND observed_at > ?
       AND (json_extract(evidence, '$.loop.confirmed') = 1 OR json_extract(evidence, '$.freeze.confirmed') = 1)`,
    ).all(source, since) as { stream_id: number }[];
    return rows.map(({ stream_id }) => stream_id);
  }

  saveTeamarrPenaltyAudit(target: string, status: string): void {
    this.sql(
      `INSERT INTO teamarr_penalty_audit (target, checked_at, status) VALUES (?, ?, ?)
       ON CONFLICT(target) DO UPDATE SET checked_at = excluded.checked_at, status = excluded.status`,
    ).run(target, Date.now(), status);
  }

  teamarrPenaltyAudit(target: string) {
    return this.sql(
      'SELECT checked_at AS checkedAt, status FROM teamarr_penalty_audit WHERE target = ?',
    ).get(target) as { checkedAt: number; status: string } | undefined;
  }

  saveTeamarrRules(rules: unknown, generated?: unknown): void {
    this.sql(
      `INSERT INTO teamarr_rules (id, rules, generated, uploaded_at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           rules = excluded.rules,
           generated = excluded.generated,
           uploaded_at = excluded.uploaded_at`,
    ).run(JSON.stringify(rules), JSON.stringify(generated ?? []), Date.now());
  }

  /**
   * Record the last sync attempt, pushed or not.
   *
   * Also appends to the retained history (`teamarrSyncLog`), classified into
   * pushed / deferred / failed so the metrics can aggregate without parsing
   * JSON. "Failed" is an attempt that never reached a decision -- a thrown
   * error, saved by the caller's catch -- and everything that completed
   * without writing and without deferring counts as a refusal, including the
   * "not configured" non-attempts.
   */
  saveTeamarrSync(outcome: unknown): void {
    const o = outcome as { at?: unknown; pushed?: boolean; deferred?: boolean; error?: unknown };
    // The outcome's own timestamp when it carries one, so the row and the log
    // can never disagree about when the same attempt ran.
    const at = typeof o?.at === 'number' ? o.at : Date.now();
    this.sql(
      `INSERT INTO teamarr_sync (id, ran_at, outcome) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET ran_at = excluded.ran_at, outcome = excluded.outcome`,
    ).run(at, JSON.stringify(outcome));
    this.sql(
      `INSERT INTO teamarr_sync_log (ran_at, pushed, deferred, failed, outcome)
         VALUES (?, ?, ?, ?, ?)`,
    ).run(
      at,
      o?.pushed === true ? 1 : 0,
      o?.deferred === true ? 1 : 0,
      typeof o?.error === 'string' ? 1 : 0,
      JSON.stringify(outcome),
    );
    // The durable counters move with the row: the log above is trimmed to its
    // newest few hundred entries, and the metrics series built from these
    // totals must outlive that trim.
    const pushed = o?.pushed === true ? 1 : 0;
    const deferred = o?.deferred === true ? 1 : 0;
    const failed = typeof o?.error === 'string' ? 1 : 0;
    this.bumpLifetimeTotals({
      'teamarr.sync.pushed': pushed,
      'teamarr.sync.deferred': deferred,
      'teamarr.sync.failed': failed,
      // Everything that completed without writing and without deferring --
      // the same classification the log's flags encode.
      'teamarr.sync.refused': pushed + deferred + failed === 0 ? 1 : 0,
    });
    // Keep the newest TEAMARR_SYNC_LOG_ROWS: the (N+1)th newest id is the
    // first to go, so the OFFSET is the cap itself, not one under it.
    this.sql(
      `DELETE FROM teamarr_sync_log WHERE id <= (
         SELECT id FROM teamarr_sync_log ORDER BY id DESC LIMIT 1 OFFSET ?
       )`,
    ).run(TEAMARR_SYNC_LOG_ROWS);
  }

  /**
   * The retained sync history, newest first, for the metrics and any page
   * that wants to show more than the latest attempt.
   */
  teamarrSyncLog(): Array<{ ranAt: number; pushed: boolean; deferred: boolean; failed: boolean }> {
    const rows = this.sql(
      'SELECT ran_at, pushed, deferred, failed FROM teamarr_sync_log ORDER BY id DESC',
    ).all() as Array<{ ran_at: number; pushed: number; deferred: number; failed: number }>;
    return rows.map((row) => ({
      ranAt: row.ran_at,
      pushed: row.pushed === 1,
      deferred: row.deferred === 1,
      failed: row.failed === 1,
    }));
  }

  /** The last sync attempt, or null if none has run. */
  teamarrSync(): { ranAt: number; outcome: unknown } | null {
    const row = this.sql('SELECT ran_at, outcome FROM teamarr_sync WHERE id = 1').get() as
      | { ran_at: number; outcome: string }
      | undefined;
    if (!row) return null;
    try {
      return { ranAt: row.ran_at, outcome: JSON.parse(row.outcome) as unknown };
    } catch {
      return null;
    }
  }

  teamarrRules(): { rules: unknown[]; uploadedAt: number } | null {
    const row = this.sql('SELECT rules, uploaded_at FROM teamarr_rules WHERE id = 1').get() as
      | { rules: string; uploaded_at: number }
      | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.rules) as unknown;
      if (!Array.isArray(parsed)) return null;
      return { rules: parsed, uploadedAt: row.uploaded_at };
    } catch {
      // A row that will not parse is a row that cannot be checked against.
      // Reported as absent rather than thrown: a corrupt rule set must not be
      // able to fail a probing pass.
      return null;
    }
  }

  /** Rules Podium itself last generated and pushed, for stale-rule pruning. */
  teamarrGeneratedRules(): unknown[] {
    const row = this.sql('SELECT generated FROM teamarr_rules WHERE id = 1').get() as
      | { generated: string }
      | undefined;
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.generated) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  /**
   * Record one pass's check, summary and misses together.
   *
   * A result identical to the newest stored one bumps that row's `repeated`
   * count instead of inserting -- see the `rule_checks` table comment for why.
   * "Identical" is the summary plus which channels disagreed, which streams the
   * two sides picked, and by how much; it deliberately ignores `runId` and the
   * clock, since those differ on every pass and would defeat the whole thing.
   */
  recordRuleCheck(check: StoredRuleCheck): void {
    const checkedAt = check.checkedAt;
    const misses = check.misses.slice(0, MAX_MISSES_PER_CHECK);
    const fingerprint = ruleCheckFingerprint(check, misses);

    const previous = this.sql(
      'SELECT checked_at, fingerprint FROM rule_checks ORDER BY checked_at DESC LIMIT 1',
    ).get() as { checked_at: number; fingerprint: string } | undefined;

    if (previous?.fingerprint && previous.fingerprint === fingerprint) {
      this.sql(
        `UPDATE rule_checks
            SET repeated = repeated + 1, last_checked_at = ?, run_id = ?
          WHERE checked_at = ?`,
      ).run(checkedAt, check.runId, previous.checked_at);
      return;
    }

    this.db.transaction(() => {
      this.sql(
        `INSERT OR REPLACE INTO rule_checks
           (checked_at, run_id, fingerprint, repeated, last_checked_at,
            channels, agreed, disagreed, ambiguous, dead_first,
            gap_kbps, managed_channels, managed_agreed, managed_dead_first,
            managed_gap_kbps, approximate, rules_evaluated, rules_skipped)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        checkedAt,
        check.runId,
        fingerprint,
        checkedAt,
        check.channels,
        check.agreed,
        check.disagreed,
        check.ambiguous,
        check.deadFirst,
        Math.round(check.gapKbps),
        check.managedChannels,
        check.managedAgreed,
        check.managedDeadFirst,
        Math.round(check.managedGapKbps),
        check.approximate ? 1 : 0,
        check.rulesEvaluated,
        check.rulesSkipped,
      );
      const insert = this.sql(
        `INSERT INTO rule_check_misses
           (checked_at, channel_id, channel_name, managed, teamarr_stream, teamarr_name,
            teamarr_provider, teamarr_points, teamarr_bitrate, teamarr_alive,
            teamarr_black, teamarr_matched, podium_stream, podium_name,
            podium_provider, podium_bitrate, gap_kbps)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const miss of misses) {
        insert.run(
          checkedAt,
          miss.channelId,
          miss.channelName,
          miss.managed ? 1 : 0,
          miss.teamarrStream,
          miss.teamarrName,
          miss.teamarrProvider,
          miss.teamarrPoints,
          Math.round(miss.teamarrBitrate),
          miss.teamarrAlive ? 1 : 0,
          miss.teamarrBlack ? 1 : 0,
          JSON.stringify(miss.teamarrMatched),
          miss.podiumStream,
          miss.podiumName,
          miss.podiumProvider,
          Math.round(miss.podiumBitrate),
          Math.round(miss.gapKbps),
        );
      }
    })();
  }

  /**
   * The largest managed-channel population any check has scored since `since`.
   *
   * What tells a thin evening apart from a small install. The regression guard
   * needs to know whether the handful of channels it can see right now is all
   * this install has ever had -- in which case that is simply its size, and
   * waiting for more would wait forever -- or the low point of a catalogue that
   * runs to hundreds when the fixtures are on. Only the peak answers that; a
   * mean is dragged down by the same quiet hours being asked about.
   *
   * Zero when nothing has been checked yet, which reads as "no evidence of a
   * bigger population" and lets the first push through.
   */
  peakManagedChannels(since: number): number {
    const row = this.sql(
      'SELECT max(managed_channels) AS peak FROM rule_checks WHERE checked_at >= ?',
    ).get(since) as { peak: number | null } | undefined;
    return row?.peak ?? 0;
  }

  /** Recent checks, newest first, with the misses of the newest attached. */
  ruleChecks(limit = 30): { history: StoredRuleCheckRow[]; latest: StoredRuleMiss[] } {
    const history = this.sql(
      `SELECT checked_at, run_id, channels, agreed, disagreed, ambiguous, dead_first,
              gap_kbps, managed_channels, managed_agreed, managed_dead_first,
              managed_gap_kbps, approximate, rules_evaluated, rules_skipped,
              repeated, last_checked_at
         FROM rule_checks ORDER BY checked_at DESC LIMIT ?`,
    ).all(limit) as Array<Record<string, number | string | null>>;

    const rows = history.map((row) => ({
      checkedAt: Number(row.checked_at),
      runId: (row.run_id as string) ?? null,
      channels: Number(row.channels),
      agreed: Number(row.agreed),
      disagreed: Number(row.disagreed),
      ambiguous: Number(row.ambiguous),
      deadFirst: Number(row.dead_first),
      gapKbps: Number(row.gap_kbps),
      managedChannels: Number(row.managed_channels),
      managedAgreed: Number(row.managed_agreed),
      managedDeadFirst: Number(row.managed_dead_first),
      managedGapKbps: Number(row.managed_gap_kbps),
      approximate: Number(row.approximate) === 1,
      rulesEvaluated: Number(row.rules_evaluated),
      rulesSkipped: Number(row.rules_skipped),
      repeated: Number(row.repeated ?? 0),
      // Rows written before deduplication have no last_checked_at; they were
      // seen exactly once, so the time they were checked is the answer.
      lastCheckedAt: Number(row.last_checked_at ?? row.checked_at),
    }));

    if (rows.length === 0) return { history: [], latest: [] };
    const misses = this.sql(
      `SELECT * FROM rule_check_misses WHERE checked_at = ? ORDER BY gap_kbps DESC`,
    ).all(rows[0]!.checkedAt) as Array<Record<string, number | string>>;

    return {
      history: rows,
      latest: misses.map((row) => ({
        channelId: Number(row.channel_id),
        channelName: String(row.channel_name),
        managed: Number(row.managed) === 1,
        teamarrStream: Number(row.teamarr_stream),
        teamarrName: String(row.teamarr_name),
        teamarrProvider: String(row.teamarr_provider),
        teamarrPoints: Number(row.teamarr_points),
        teamarrBitrate: Number(row.teamarr_bitrate),
        teamarrAlive: Number(row.teamarr_alive) === 1,
        teamarrBlack: Number(row.teamarr_black) === 1,
        teamarrMatched: parseMatched(String(row.teamarr_matched ?? '[]')),
        podiumStream: Number(row.podium_stream),
        podiumName: String(row.podium_name),
        podiumProvider: String(row.podium_provider),
        podiumBitrate: Number(row.podium_bitrate),
        gapKbps: Number(row.gap_kbps),
      })),
    };
  }

  /** Scope fields only, for population checks that can stop before fitting. */
  qualitySampleScopeRows(): IterableIterator<
    Pick<StoredQualitySample, 'groupName' | 'channelGroupName' | 'policyMode'>
  > {
    return this.sql(
      `SELECT group_name AS groupName,
              channel_group_name AS channelGroupName,
              policy_mode AS policyMode
         FROM quality_samples`,
    ).iterate() as IterableIterator<
      Pick<StoredQualitySample, 'groupName' | 'channelGroupName' | 'policyMode'>
    >;
  }

  /**
   * Every sample still held, newest first.
   *
   * Returned raw rather than pre-aggregated: the summary a caller wants -- a
   * percentile, an alive rate, a points value -- depends on how the export is
   * being scaled, and re-deriving it from samples that were never averaged
   * away means changing the scale does not mean waiting a month for new data.
   * The cap is per bucket, so a large install can still have tens of thousands
   * of rows. Iterate while converting them to avoid holding a second full-sized
   * array of SQLite rows alongside the samples.
   */
  qualitySamples(sinceMs?: number): StoredQualitySample[] {
    type QualitySampleRow = {
      provider_id: number;
      provider_name: string;
      tier: string;
      group_id: number | null;
      group_name: string;
      channel_group_id: number | null;
      channel_group_name: string;
      policy_mode: string;
      stream_name: string;
      audio_only: number;
      sampled_at: number;
      alive: number;
      black: number;
      bitrate_kbps: number;
      measured: number;
      height: number;
      fps: number;
      video_codec: string | null;
    };
    const rows =
      sinceMs === undefined
        ? this.sql(
            `SELECT provider_id, provider_name, tier, group_id, group_name,
                    channel_group_id, channel_group_name, policy_mode, stream_name,
                    audio_only, sampled_at, alive, black, bitrate_kbps, measured, height, fps,
                    video_codec
               FROM quality_samples ORDER BY sampled_at DESC`,
          ).iterate()
        : this.sql(
            `SELECT provider_id, provider_name, tier, group_id, group_name,
                    channel_group_id, channel_group_name, policy_mode, stream_name,
                    audio_only, sampled_at, alive, black, bitrate_kbps, measured, height, fps,
                    video_codec
               FROM quality_samples WHERE sampled_at >= ? ORDER BY sampled_at DESC`,
          ).iterate(Date.now() - sinceMs);
    const samples: StoredQualitySample[] = [];
    for (const row of rows as IterableIterator<QualitySampleRow>) {
      samples.push({
        providerId: row.provider_id,
        providerName: row.provider_name,
        tier: row.tier,
        groupId: row.group_id,
        groupName: row.group_name,
        channelGroupId: row.channel_group_id,
        channelGroupName: row.channel_group_name ?? '',
        policyMode: row.policy_mode ?? '',
        streamName: row.stream_name ?? '',
        audioOnly: Boolean(row.audio_only),
        sampledAt: row.sampled_at,
        alive: Boolean(row.alive),
        black: Boolean(row.black),
        bitrateKbps: row.bitrate_kbps,
        measured: Boolean(row.measured),
        height: row.height,
        fps: row.fps,
        videoCodec: row.video_codec ?? '',
      });
    }
    return samples;
  }

  /** Cheap change token for memoized quality fits. */
  qualityStamp(): string {
    const row = this.sql(
      'SELECT COUNT(*) AS count, COALESCE(MAX(sampled_at), 0) AS latest FROM quality_samples',
    ).get() as { count: number; latest: number };
    return `${row.count}:${row.latest}`;
  }

  /** Replace the last poll; keep only the fields the diagnostics panel displays. */
  recordLivePlayback(source: string, sampledAt: number, channels: LiveChannel[]): void {
    const rows = channels
      .filter((channel) => channel.clientCount > 0)
      .map(({ key, channelName, streamId, bufferBudgetSeconds, speed }) => ({
        key,
        channelName,
        streamId,
        bufferBudgetSeconds,
        speed,
      }));
    this.sql(
      `INSERT INTO live_playback_snapshot (id, source, sampled_at, channels_json) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET source = excluded.source, sampled_at = excluded.sampled_at,
         channels_json = excluded.channels_json`,
    ).run(source, sampledAt, JSON.stringify(rows));
  }

  livePlayback(source: string): LivePlaybackSnapshot | null {
    const row = this.sql(
      'SELECT sampled_at, channels_json FROM live_playback_snapshot WHERE id = 1 AND source = ?',
    ).get(source) as { sampled_at: number; channels_json: string } | undefined;
    return row ? { sampledAt: row.sampled_at, channels: JSON.parse(row.channels_json) } : null;
  }

  /**
   * Record legs the status poller closed.
   *
   * One transaction for the batch: a poll can close several at once -- a
   * worker losing the lock drains every open leg in one go -- and a partial
   * write there would leave a stream credited with watch time whose failure
   * was never recorded, which biases in the one direction this must not.
   *
   * Zero-length legs are dropped rather than stored. A leg that opened and
   * closed inside one poll carries no watch time to rate a failure against,
   * so it can only make `dropsPerHour` divide by something smaller than the
   * truth. The failover it represents is real, but it is unmeasurable here and
   * an unmeasurable failure must not become an infinitely bad one.
   */
  recordLegs(legs: Leg[]): void {
    const usable = legs.filter((leg) => leg.watchedMs > 0);
    if (usable.length === 0) return;
    this.db.transaction(() => {
      const insert = this.sql(
        `INSERT INTO stream_legs
           (stream_id, channel_key, channel_id, started_at, ended_at, watched_ms, stalled_ms,
            stalls, ended)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const leg of usable) {
        insert.run(
          leg.streamId,
          leg.channelKey,
          leg.channelId,
          leg.startedAt,
          leg.endedAt,
          leg.watchedMs,
          leg.stalledMs,
          leg.stalls,
          leg.ended,
        );
      }
    })();
  }

  /**
   * Record a Connect delivery and queue only ledger events for the worker.
   *
   * Called from the webhook route, one insert per delivery, in the route's own
   * connection: the worker may be mid-drain of the same table, and SQLite's
   * write lock serialises them. Nothing here interprets the event -- parsing
   * happened at the door, and folding happens at the drain; this is the
   * hand-off between two processes that share a database and nothing else.
   */
  recordConnectEvents(events: ConnectEventRow[]): void {
    if (events.length === 0) return;
    this.db.transaction(() => {
      const insert = this.sql(
        `INSERT INTO connect_events
           (event, channel_key, stream_id, previous_stream_id, reason, received_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const event of events) {
        if (event.event !== 'channel_buffering') {
          insert.run(
            event.event,
            event.channelKey,
            event.streamId,
            event.previousStreamId,
            event.reason,
            event.receivedAt,
          );
        }
        this.sql(`INSERT INTO connect_delivery_history
          (event, channel_key, channel_name, stream_id, previous_stream_id, reason, received_at,
           status, speed, empty_for_seconds, since_last_buffering_seconds)
          VALUES (?, ?, ?, ?, ?, ?, ?, 204, ?, ?, ?)`).run(
          event.event,
          event.channelKey.slice(0, 200),
          event.channelName?.slice(0, 200) ?? null,
          event.streamId,
          event.previousStreamId,
          event.reason.slice(0, 200),
          event.receivedAt,
          event.buffering?.speed ?? null,
          event.buffering?.emptyForSeconds ?? null,
          event.buffering?.sinceLastBufferingSeconds ?? null,
        );
        this.sql(`UPDATE connect_activity SET accepted = accepted + 1,
          last_received_at = MAX(COALESCE(last_received_at, 0), ?) WHERE id = 1`).run(
          event.receivedAt,
        );
      }
      this.trimConnectHistory();
    })();
  }

  /** Only retain the source of the viewer match, never the client metadata. */
  matchViewerBuffering(
    source: string,
    sampledAt: number,
    now: number,
    matches: (channelKey: string, streamId: number) => boolean,
  ): void {
    this.db
      .transaction(() => {
        const candidates = this.sql(`SELECT id, channel_key AS channelKey, stream_id AS streamId
        FROM connect_delivery_history WHERE event = 'channel_buffering' AND status = 204
        AND viewer_source IS NULL AND channel_key IS NOT NULL AND stream_id IS NOT NULL
        AND received_at BETWEEN ? AND ?`).all(sampledAt, now) as Array<{
          id: number;
          channelKey: string;
          streamId: number;
        }>;
        const mark = this.sql('UPDATE connect_delivery_history SET viewer_source = ? WHERE id = ?');
        for (const { id, channelKey, streamId } of candidates) {
          if (matches(channelKey, streamId)) mark.run(source, id);
        }
      })
      .immediate();
  }

  viewerBuffering(source: string): ViewerBufferingEvent[] {
    return this.sql(`SELECT id, channel_key AS channelKey, channel_name AS channelName,
      stream_id AS streamId, received_at AS receivedAt, speed, empty_for_seconds AS emptyForSeconds,
      since_last_buffering_seconds AS sinceLastBufferingSeconds FROM connect_delivery_history
      WHERE event = 'channel_buffering' AND viewer_source = ? AND received_at >= ?
      ORDER BY id DESC LIMIT 25`).all(
      source,
      Date.now() - STABILITY_HISTORY_MS,
    ) as ViewerBufferingEvent[];
  }

  /** Refusals keep a fixed diagnostic, never the unauthenticated body or token. */
  recordConnectRejection(event: ConnectEventName, status: number, error: string): void {
    const at = Date.now();
    this.db.transaction(() => {
      this.sql(`INSERT INTO connect_delivery_history (event, received_at, status, error)
        VALUES (?, ?, ?, ?)`).run(event, at, status, error);
      this.sql(`UPDATE connect_activity SET rejected = rejected + 1,
        last_rejected_at = ?, last_rejection = ? WHERE id = 1`).run(at, error);
      this.trimConnectHistory();
    })();
  }

  private trimConnectHistory(): void {
    this.sql('DELETE FROM connect_delivery_history WHERE received_at < ?').run(
      Date.now() - STABILITY_HISTORY_MS,
    );
    this.sql(`DELETE FROM connect_delivery_history WHERE id NOT IN
      (SELECT id FROM connect_delivery_history ORDER BY id DESC LIMIT 500)`).run();
  }

  /** A successful reconciliation is not proof that a webhook has been delivered. */
  recordConnectSync(
    input: { wanted: boolean; podiumUrl: string; dispatcharrUrl: string },
    error: string | null,
  ): void {
    const at = Date.now();
    this.sql(`UPDATE connect_activity SET last_sync_at = ?,
      last_sync_success_at = CASE WHEN ? IS NULL THEN ? ELSE last_sync_success_at END,
      sync_errors = sync_errors + CASE WHEN ? IS NULL THEN 0 ELSE 1 END,
      sync_error = ?, sync_wanted = ?, sync_podium_url = ?, sync_dispatcharr_url = ? WHERE id = 1`).run(
      at,
      error,
      at,
      error,
      error,
      input.wanted ? 1 : 0,
      input.podiumUrl.trim().replace(/\/+$/, ''),
      input.dispatcharrUrl,
    );
  }

  resetConnectSyncErrors(): void {
    this.sql('UPDATE connect_activity SET sync_errors = 0 WHERE id = 1').run();
  }

  connectActivity(): ConnectActivity {
    const summary = this.sql(`SELECT tracking_since AS trackingSince, accepted, rejected,
      last_received_at AS lastReceivedAt, last_rejected_at AS lastRejectedAt,
      last_rejection AS lastRejection, sync_errors AS syncErrors,
      last_sync_at AS lastSyncAt, last_sync_success_at AS lastSyncSuccessAt,
      sync_error AS syncError, sync_wanted AS syncWanted,
      sync_podium_url AS syncPodiumUrl, sync_dispatcharr_url AS syncDispatcharrUrl
      FROM connect_activity WHERE id = 1`).get() as Omit<ConnectSummary, 'syncWanted'> & {
      syncWanted: number;
    };
    const recent =
      this.sql(`SELECT id, event, channel_key AS channelKey, channel_name AS channelName,
      stream_id AS streamId, previous_stream_id AS previousStreamId, reason,
      received_at AS receivedAt, status, error FROM connect_delivery_history
      WHERE received_at >= ? ORDER BY id DESC LIMIT 25`).all(
        Date.now() - STABILITY_HISTORY_MS,
      ) as ConnectDelivery[];
    const pending = this.sql('SELECT COUNT(*) AS n FROM connect_events').get() as { n: number };
    return {
      summary: { ...summary, syncWanted: Boolean(summary.syncWanted) },
      pending: pending.n,
      recent,
    };
  }

  /**
   * Take every queued delivery, in arrival order, and empty the table.
   *
   * Consuming rather than peeking is the whole design: an event folded twice
   * is a failure charged twice, and there is no acknowledgement protocol
   * between halves to prevent one -- the transaction is it. Rows older than
   * `maxAgeMs` are deleted without being returned: a delivery that sat out a
   * worker restart describes a switch the tracker's open legs have long since
   * moved past, and folding it late would close a leg that is serving fine
   * now. The failures it names are lost to the ledger, which is the same
   * undercount a poll that couldn't read the channel makes, and never an
   * invented one.
   */
  takeConnectEvents(maxAgeMs: number): ConnectEventRow[] {
    const now = Date.now();
    return this.db.transaction(() => {
      this.sql('DELETE FROM connect_events WHERE received_at < ?').run(now - maxAgeMs);
      const rows = this.sql(
        `SELECT id, event, channel_key, stream_id, previous_stream_id, reason, received_at
           FROM connect_events
          ORDER BY id`,
      ).all() as Array<{
        id: number;
        event: string;
        channel_key: string;
        stream_id: number | null;
        previous_stream_id: number | null;
        reason: string;
        received_at: number;
      }>;
      if (rows.length > 0) this.sql('DELETE FROM connect_events').run();
      return rows.map((row) => ({
        event: row.event as ConnectEventName,
        channelKey: row.channel_key,
        streamId: row.stream_id,
        previousStreamId: row.previous_stream_id,
        reason: row.reason,
        receivedAt: row.received_at,
      }));
    })();
  }

  /**
   * What the ledger knows about every stream it has seen play, over the window.
   *
   * Aggregated in SQL rather than by reading the legs back and folding them:
   * the ranking asks for this once per pass and wants one small map, not the
   * fortnight of rows behind it. `stabilityLegs` is there for the pages that
   * do want the rows.
   */
  stabilityRecords(windowMs = STABILITY_HISTORY_MS): Map<number, StabilityRecord> {
    const rows = this.sql(
      `SELECT stream_id,
              COUNT(*)                                          AS legs,
              SUM(CASE WHEN ended IN ('failover', 'dropped') THEN 1 ELSE 0 END) AS breaks,
              SUM(stalls)                                       AS stalls,
              SUM(watched_ms)                                   AS watched_ms,
              SUM(stalled_ms)                                   AS stalled_ms,
              MAX(ended_at)                                     AS last_seen_at
         FROM stream_legs
        WHERE ended_at >= ?
        GROUP BY stream_id`,
    ).all(Date.now() - windowMs) as Array<{
      stream_id: number;
      legs: number;
      breaks: number;
      stalls: number;
      watched_ms: number;
      stalled_ms: number;
      last_seen_at: number;
    }>;
    const out = new Map<number, StabilityRecord>();
    for (const row of rows) {
      out.set(row.stream_id, {
        streamId: row.stream_id,
        legs: row.legs,
        breaks: row.breaks ?? 0,
        stalls: row.stalls ?? 0,
        watchedMs: row.watched_ms ?? 0,
        stalledMs: row.stalled_ms ?? 0,
        lastSeenAt: row.last_seen_at ?? 0,
      });
    }
    return out;
  }

  /**
   * Ask for these streams to be soaked when a pass has room.
   *
   * Idempotent per stream: queueing a group and then one of its channels
   * leaves one row each, and re-queueing something already waiting keeps its
   * original place rather than sending it to the back. A request that is
   * already pending is not news, and starving it because somebody pressed the
   * button twice would be.
   */
  queueSoaks(rows: SoakRequest[], source: SoakSource = 'manual'): number {
    if (rows.length === 0) return 0;
    const now = Date.now();
    // Counted as the change in table size rather than from `changes`, which
    // counts an updated row as well as an inserted one now that a re-queue
    // promotes rather than being ignored. Callers report this as "newly
    // queued" against what was asked for, so it has to mean exactly that.
    return this.db
      .transaction(() => {
        const before = this.pendingSoakCount().total;
        const insert = this.sql(
          `INSERT INTO soak_requests (stream_id, channel_id, queued_at, source, seconds, stream_hash)
         VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(stream_id) DO UPDATE SET
           stream_hash = COALESCE(soak_requests.stream_hash, excluded.stream_hash),
           channel_id = CASE
             WHEN excluded.source = 'now' AND soak_requests.source <> 'diagnostic'
               THEN excluded.channel_id
             WHEN excluded.source = 'diagnostic' AND soak_requests.source <> 'now'
               THEN excluded.channel_id
             WHEN excluded.source = 'manual' AND soak_requests.source IN ('manual', 'viewer_failure', 'sweep')
               THEN excluded.channel_id
             ELSE soak_requests.channel_id END,
            -- A stream already waiting keeps its place, but is promoted to the
            -- more urgent source and to whichever length was asked for last.
            -- Without this, "soak everything now" would silently do nothing on
            -- the streams a nightly sweep had already queued -- which on a
            -- settled install is most of them. A queued diagnostic is the
            -- exception and is left exactly as it is: promoting it to 'now'
            -- would clear reported_loop, and with it the reported loop's
            -- serial sampler lane, so a press over a stream whose serial soak
            -- holds the sampler could run the check with no video sampled and
            -- still spend the row -- closing the viewer's report with a
            -- verdict that never watched long enough to see the repeat. Left
            -- a diagnostic it still sorts ahead of every 'now' row and drains
            -- whatever the window, so the press still moves it up. A
            -- viewer-failure check is still promoted -- 'now' is the only way
            -- it drains outside the window -- but keeps its length against a
            -- sweep or a now press; a manual re-queue still resets it.
            source  = CASE WHEN excluded.source = 'now' AND soak_requests.source <> 'diagnostic'
                             THEN excluded.source
                          WHEN excluded.source = 'diagnostic' AND soak_requests.source <> 'now'
                            THEN excluded.source
                          WHEN excluded.source = 'viewer_failure' AND soak_requests.source = 'sweep'
                            THEN excluded.source
                           WHEN excluded.source = 'manual' AND soak_requests.source IN ('viewer_failure', 'sweep')
                            THEN excluded.source
                          ELSE soak_requests.source END,
           seconds = CASE WHEN excluded.source = 'diagnostic'
                            THEN MAX(COALESCE(soak_requests.seconds, 0), excluded.seconds)
                          WHEN excluded.source = 'viewer_failure' AND soak_requests.source = 'sweep'
                            THEN MAX(COALESCE(soak_requests.seconds, 0), excluded.seconds)
                          WHEN excluded.source = 'viewer_failure'
                            THEN soak_requests.seconds
                          WHEN soak_requests.source = 'diagnostic'
                            THEN soak_requests.seconds
                          WHEN soak_requests.source = 'viewer_failure' AND excluded.source IN ('sweep', 'now')
                             THEN soak_requests.seconds
                          -- A sweep promotes nothing: the source and channel
                          -- cases above leave a pending manual or baseline
                          -- row exactly as it is, and so must the length.
                          WHEN excluded.source = 'sweep' AND soak_requests.source IN ('manual', 'now')
                             THEN soak_requests.seconds
                           -- A promotion rewrites the source, so a row that has
                          -- been pressed now no longer says what it answers;
                          -- the stream's pending viewer report does, and any
                          -- re-queue of such a row keeps the length.
                          WHEN EXISTS (SELECT 1 FROM playback_reports p
                                       WHERE p.stream_id = soak_requests.stream_id
                                         AND p.result IS NULL AND p.cancelled = 0)
                            THEN soak_requests.seconds
                          ELSE excluded.seconds END`,
        );
        const catalogueHash = this.sql(
          `SELECT stream_hash FROM catalogue WHERE stream_id = ? AND stream_hash IS NOT NULL LIMIT 1`,
        );
        for (const row of rows) {
          const saved =
            row.streamHash === undefined
              ? (catalogueHash.get(row.streamId) as { stream_hash: string } | undefined)
              : undefined;
          insert.run(
            row.streamId,
            row.channelId ?? null,
            now,
            source,
            row.seconds ?? null,
            row.streamHash || saved?.stream_hash || null,
          );
        }
        return this.pendingSoakCount().total - before;
      })
      .immediate();
  }

  /** Persist only the failed stream and the time, including across worker restarts. */
  queueViewerDiagnostics(streamIds: number[], now = Date.now()): void {
    if (streamIds.length === 0) return;
    this.db
      .transaction(() => {
        const upsert = this.sql(
          `INSERT INTO viewer_diagnostic_signals (stream_id, matched_at) VALUES (?, ?)
         ON CONFLICT(stream_id) DO UPDATE SET matched_at = excluded.matched_at
         WHERE matched_at <= ?`,
        );
        const rows = [];
        for (const streamId of streamIds) {
          if (upsert.run(streamId, now, now - REPORT_REPEAT_MS).changes) {
            rows.push({ streamId, seconds: TARGETED_SOAK_SECONDS });
          }
        }
        this.queueSoaks(rows, 'viewer_failure');
      })
      .immediate();
  }

  lastViewerDiagnosticAt(): number | null {
    const row = this.sql('SELECT MAX(matched_at) AS at FROM viewer_diagnostic_signals').get() as {
      at: number | null;
    };
    return row.at;
  }

  reportPlayback(report: PlaybackReport, streamHash?: string): number {
    const { channelId, streamId, symptom } = report;
    return this.db
      .transaction(() => {
        const now = Date.now();
        const existing = this.sql(
          `SELECT p.id, p.cancelled, p.result IS NOT NULL AS completed,
                  q.stream_id IS NOT NULL AS queued
           FROM playback_reports p LEFT JOIN soak_requests q ON q.stream_id = p.stream_id
           WHERE p.channel_id = ? AND p.stream_id IS ? AND p.symptom = ? AND p.last_seen_at >= ?
           ORDER BY p.last_seen_at DESC, p.id DESC LIMIT 1`,
        ).get(
          channelId,
          streamId,
          symptom,
          symptom === 'content_recheck' ? 0 : now - REPORT_REPEAT_MS,
        ) as { id: number; cancelled: number; completed: number; queued: number } | undefined;
        const restart = symptom === 'content_recheck' && Boolean(existing?.completed);
        const queueDiagnostic =
          streamId !== null &&
          queuesPlaybackDiagnostic(symptom) &&
          (restart ||
            !existing ||
            (!existing.completed && (existing.cancelled || !existing.queued)));

        let id: number;
        if (existing) {
          this.sql(
            `UPDATE playback_reports SET last_seen_at = ?, occurrences = occurrences + 1,
                    cancelled = CASE WHEN ? THEN 0 ELSE cancelled END,
                    result = CASE WHEN ? THEN NULL ELSE result END,
                    reported_at = CASE WHEN ? THEN ? ELSE reported_at END
             WHERE id = ?`,
          ).run(now, Number(queueDiagnostic), Number(restart), Number(restart), now, existing.id);
          id = existing.id;
        } else {
          const inserted = this.sql(
            `INSERT INTO playback_reports (channel_id, stream_id, symptom, reported_at, last_seen_at)
             VALUES (?, ?, ?, ?, ?)`,
          ).run(channelId, streamId, symptom, now, now);
          id = Number(inserted.lastInsertRowid);
        }
        if (queueDiagnostic) {
          this.queueSoaks(
            [{ streamId, channelId, seconds: TARGETED_SOAK_SECONDS, streamHash }],
            'diagnostic',
          );
        }
        return id;
      })
      .immediate();
  }

  recentHoldingScreens(since: number, channelId?: number): Map<number, Map<number, number>> {
    const rows = this.sql(
      `SELECT channel_id, stream_id, MAX(last_seen_at) AS observed_at
         FROM playback_reports
        WHERE last_seen_at > ? AND symptom = 'holding_screen' AND stream_id IS NOT NULL
          ${channelId === undefined ? '' : 'AND channel_id = ?'}
        GROUP BY channel_id, stream_id`,
    ).all(...(channelId === undefined ? [since] : [since, channelId])) as {
      channel_id: number;
      stream_id: number;
      observed_at: number;
    }[];
    const reports = new Map<number, Map<number, number>>();
    for (const row of rows) {
      const streams = reports.get(row.channel_id) ?? new Map<number, number>();
      streams.set(row.stream_id, row.observed_at);
      reports.set(row.channel_id, streams);
    }
    return reports;
  }

  holdingReferences(): HoldingReference[] {
    const rows = this.sql(
      'SELECT id, label, kind, captured_at AS capturedAt, enabled, last_matched_at AS lastMatchedAt FROM holding_screen_references ORDER BY id DESC',
    ).all() as (Omit<HoldingReference, 'enabled'> & { enabled: number })[];
    return rows.map((row) => ({ ...row, enabled: Boolean(row.enabled) }));
  }

  private saveScreenCapture(streamId: number, capture: ScreenCapture, source: ScreenReviewSource) {
    const cutoff = Date.now() - SCREEN_REVIEW_TTL_MS;
    const known = this.sql(
      `SELECT fingerprint FROM holding_screen_references WHERE enabled = 1
       UNION ALL SELECT fingerprint FROM screen_review WHERE stream_id = ? AND captured_at > ?`,
    ).all(streamId, cutoff) as { fingerprint: string }[];
    if (
      known.some(({ fingerprint }) =>
        matchingStaticHoldingScreens(JSON.parse(fingerprint), capture.fingerprint),
      )
    ) {
      return;
    }
    this.sql(
      `INSERT INTO screen_review (stream_id, captured_at, source, fingerprint, png)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      streamId,
      capture.capturedAt,
      JSON.stringify(source),
      JSON.stringify(capture.fingerprint),
      capture.png,
    );
    this.sql(
      `DELETE FROM screen_review WHERE captured_at <= ? OR id IN (
         SELECT id FROM screen_review ORDER BY captured_at DESC, id DESC LIMIT -1 OFFSET ?
       )`,
    ).run(cutoff, SCREEN_REVIEW_LIMIT);
  }

  private pendingScreenGroups(now: number) {
    // The oldest capture anchors the group so new matches do not change its review ID.
    const rows = this.sql(
      `SELECT id, captured_at AS capturedAt, source, fingerprint FROM screen_review
       WHERE png IS NOT NULL AND captured_at > ? ORDER BY captured_at, id`,
    ).all(now - SCREEN_REVIEW_TTL_MS) as {
      id: number;
      capturedAt: number;
      source: string;
      fingerprint: string;
    }[];
    const groups: {
      fingerprint: HoldingFingerprint;
      rows: (typeof rows)[number][];
    }[] = [];
    for (const row of rows) {
      const fingerprint = JSON.parse(row.fingerprint) as HoldingFingerprint;
      const group = groups.find((group) =>
        matchingStaticHoldingScreens(group.fingerprint, fingerprint),
      );
      if (group) group.rows.push(row);
      else groups.push({ fingerprint, rows: [row] });
    }
    return groups;
  }

  screenReview(now = Date.now()): ScreenReviewGroup[] {
    return this.pendingScreenGroups(now)
      .reverse()
      .map(({ rows }) => ({
        id: rows[0]!.id,
        captures: rows.map(({ id, source, capturedAt }) => ({
          ...(JSON.parse(source) as ScreenReviewSource),
          id,
          capturedAt,
        })),
      }));
  }

  screenReviewImage(id: number, now = Date.now()): Buffer | undefined {
    const row = this.sql(
      'SELECT png FROM screen_review WHERE id = ? AND png IS NOT NULL AND captured_at > ?',
    ).get(id, now - SCREEN_REVIEW_TTL_MS) as { png: Buffer } | undefined;
    return row?.png;
  }

  reviewScreen(
    id: number,
    label: string | null,
    now = Date.now(),
  ): 'reviewed' | 'unavailable' | 'full' {
    return this.db
      .transaction(() => {
        const group = this.pendingScreenGroups(now).find(({ rows }) => rows[0]!.id === id);
        if (!group) return 'unavailable' as const;
        if (label !== null) {
          const result = this.insertHoldingReference(
            label,
            group.fingerprint,
            group.rows[0]!.capturedAt,
          );
          if (result === 'full') return result;
        }
        // Keep only short-lived metadata so a repeat on the same feed does not
        // immediately put a dismissed picture back in the queue.
        this.sql(
          `UPDATE screen_review SET png = NULL WHERE id IN (SELECT value FROM json_each(?))`,
        ).run(JSON.stringify(group.rows.map(({ id }) => id)));
        return 'reviewed' as const;
      })
      .immediate();
  }

  private insertHoldingReference(
    label: string,
    fingerprint: HoldingFingerprint,
    sampleAt: number,
  ): 'saved' | 'full' {
    const { count } = this.sql('SELECT COUNT(*) AS count FROM holding_screen_references').get() as {
      count: number;
    };
    if (count >= HOLDING_REFERENCE_LIMIT) return 'full';
    this.sql(
      'INSERT INTO holding_screen_references (label, fingerprint, kind, captured_at) VALUES (?, ?, ?, ?)',
    ).run(label, JSON.stringify(fingerprint), fingerprint.kind, sampleAt);
    return 'saved';
  }

  needsHoldingSample(streamId: number): boolean {
    const { needed } = this.sql(
      `SELECT EXISTS (SELECT 1 FROM holding_screen_references WHERE enabled = 1)
           OR EXISTS (SELECT 1 FROM playback_reports WHERE stream_id = ?
                       AND symptom = 'holding_screen' AND cancelled = 0
                       AND result IS NULL AND reported_at > ?) AS needed`,
    ).get(streamId, Date.now() - HOLDING_SAMPLE_TTL_MS) as { needed: number };
    return Boolean(needed);
  }

  rememberHoldingScreen(
    channelId: number,
    reportId: number,
    sampleAt: number,
    label: string,
    identities: ReadonlyMap<number, string>,
  ): 'saved' | 'unavailable' | 'full' {
    return this.db
      .transaction(() => {
        const row = this.sql(
          `SELECT stream_id, holding_sample FROM playback_reports
           WHERE channel_id = ? AND id = ? AND holding_sample_at = ?
             AND holding_sample_at > ? AND cancelled = 0`,
        ).get(channelId, reportId, sampleAt, Date.now() - HOLDING_SAMPLE_TTL_MS) as
          | { stream_id: number; holding_sample: string }
          | undefined;
        if (!row) return 'unavailable' as const;
        const { fingerprint, streamHash } = JSON.parse(row.holding_sample) as StagedHoldingSample;
        if (streamHash !== identities.get(row.stream_id)) return 'unavailable' as const;
        const result = this.insertHoldingReference(label, fingerprint, sampleAt);
        if (result === 'full') return result;
        this.sql(
          'UPDATE playback_reports SET holding_sample = NULL, holding_sample_at = NULL WHERE id = ?',
        ).run(reportId);
        return 'saved' as const;
      })
      .immediate();
  }

  updateHoldingReference(id: number, enabled: boolean | null): boolean {
    return this.db
      .transaction(() => {
        const { changes } =
          enabled === null
            ? this.sql('DELETE FROM holding_screen_references WHERE id = ?').run(id)
            : this.sql('UPDATE holding_screen_references SET enabled = ? WHERE id = ?').run(
                Number(enabled),
                id,
              );
        if (changes && !enabled) {
          this.sql(
            'UPDATE soak_results SET holding_reference_id = NULL WHERE holding_reference_id = ?',
          ).run(id);
        }
        return changes > 0;
      })
      .immediate();
  }

  playbackReports(channelId: number): StoredPlaybackReport[] {
    const rows = this.sql(
      `SELECT p.id, p.stream_id, p.symptom, p.reported_at, p.last_seen_at, p.occurrences,
              p.cancelled, p.result, p.holding_sample_at,
              q.stream_id IS NOT NULL AS queued, q.started_at
       FROM playback_reports p LEFT JOIN soak_requests q ON q.stream_id = p.stream_id
       WHERE p.channel_id = ? ORDER BY p.last_seen_at DESC, p.id DESC LIMIT 10`,
    ).all(channelId) as Array<{
      id: number;
      stream_id: number | null;
      symptom: PlaybackReport['symptom'];
      reported_at: number;
      last_seen_at: number;
      occurrences: number;
      queued: number;
      started_at: number | null;
      cancelled: number;
      result: string | null;
      holding_sample_at: number | null;
    }>;
    return rows.map((row) => {
      const suggested = row.stream_id === null || !queuesPlaybackDiagnostic(row.symptom);
      const result = row.result ? (JSON.parse(row.result) as StoredSoakResult) : undefined;
      return {
        id: row.id,
        channelId,
        streamId: row.stream_id,
        symptom: row.symptom,
        reportedAt: row.reported_at,
        lastSeenAt: row.last_seen_at,
        occurrences: row.occurrences,
        status: suggested
          ? 'suggested'
          : result
            ? 'complete'
            : row.queued && !row.cancelled
              ? row.started_at && Date.now() - row.started_at < 20 * 60_000
                ? 'running'
                : 'queued'
              : 'cleared',
        result,
        ...(row.holding_sample_at !== null &&
          row.holding_sample_at > Date.now() - HOLDING_SAMPLE_TTL_MS &&
          !row.cancelled && { holdingSampleAt: row.holding_sample_at }),
      };
    });
  }

  markSoakRunning(request: StoredSoakRequest, running: boolean): boolean {
    if (!running) {
      return (
        this.sql(
          'UPDATE soak_requests SET started_at = NULL WHERE stream_id = ? AND queued_at = ?',
        ).run(request.streamId, request.queuedAt).changes > 0
      );
    }
    return (
      this.sql(
        `UPDATE soak_requests SET started_at = ?
         WHERE stream_id = ? AND queued_at = ? AND source = ? AND seconds IS ? AND channel_id IS ?
           AND stream_hash IS ? AND started_at IS NULL`,
      ).run(
        Date.now(),
        request.streamId,
        request.queuedAt,
        request.source,
        request.seconds,
        request.channelId,
        request.streamHash ?? null,
      ).changes > 0
    );
  }

  /** Retire the exact idle request, without cancelling a viewer report or saving a verdict. */
  retireObsoleteSoaks(requests: StoredSoakRequest[]): number {
    if (requests.length === 0) return 0;
    const remove = this.sql(
      `DELETE FROM soak_requests AS q
       WHERE stream_id = ? AND queued_at = ? AND source = ? AND seconds IS ? AND channel_id IS ?
         AND stream_hash IS ? AND started_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM playback_reports p
                         WHERE p.stream_id = q.stream_id AND p.result IS NULL AND p.cancelled = 0)`,
    );
    return this.db
      .transaction(() => {
        let retired = 0;
        for (const row of requests) {
          retired += remove.run(
            row.streamId,
            row.queuedAt,
            row.source,
            row.seconds,
            row.channelId,
            row.streamHash ?? null,
          ).changes;
        }
        return retired;
      })
      .immediate();
  }

  /**
   * What is waiting, oldest request first.
   *
   * `excludeSweep` is how the window is enforced on the queue rather than only on
   * the planner. A request somebody made about one stream, channel or group is
   * an instruction and runs whenever there is capacity; a catalogue-wide one is
   * queued as `sweep`, because "soak everything" is hours of connection time
   * and letting it drain through a weekday afternoon is the runaway the window
   * exists to prevent. Outside the window the drain therefore sees only the
   * manual rows, and the sweep-sourced ones sit until the hours come round.
   */
  pendingSoaks(limit = 1000, options: { excludeSweep?: boolean } = {}): StoredSoakRequest[] {
    const rows = this.sql(
      `SELECT stream_id, channel_id, queued_at, source, seconds, stream_hash, started_at,
              EXISTS (SELECT 1 FROM playback_reports p WHERE p.stream_id = q.stream_id
                AND p.result IS NULL AND p.cancelled = 0) AS pending_report,
              source = 'diagnostic' AND EXISTS (
                SELECT 1 FROM playback_reports p WHERE p.stream_id = q.stream_id
                  AND p.symptom IN ('looping', 'content_recheck', 'holding_screen')
                  AND p.result IS NULL AND p.cancelled = 0
              ) AS reported_loop
       FROM soak_requests q
       ${options.excludeSweep ? "WHERE source NOT IN ('sweep', 'viewer_failure')" : ''}
       ORDER BY queued_at - CASE WHEN reported_loop THEN 172800000
                                 WHEN source = 'diagnostic' THEN 86400000
                                 WHEN source = 'viewer_failure' THEN 43200000 ELSE 0 END,
                stream_id LIMIT ?`,
    ).all(limit) as Array<{
      stream_id: number;
      channel_id: number | null;
      queued_at: number;
      source: string;
      seconds: number | null;
      reported_loop: number;
      stream_hash: string | null;
      started_at: number | null;
      pending_report: number;
    }>;
    return rows.map((row) => ({
      streamId: row.stream_id,
      channelId: row.channel_id,
      queuedAt: row.queued_at,
      source:
        row.source === 'sweep' ||
        row.source === 'now' ||
        row.source === 'diagnostic' ||
        row.source === 'viewer_failure'
          ? row.source
          : 'manual',
      seconds: row.seconds,
      ...(row.stream_hash !== null && { streamHash: row.stream_hash }),
      ...(row.started_at !== null && { startedAt: row.started_at }),
      ...(row.pending_report && { pendingReport: true as const }),
      ...(row.reported_loop && { reportedLoop: true as const }),
    }));
  }

  /** How many are waiting, split by what will drain them and when. */
  pendingSoakCount(): { total: number; manual: number; now: number; sweep: number } {
    const row = this.sql(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN source IN ('manual', 'diagnostic') THEN 1 ELSE 0 END) AS manual,
              SUM(CASE WHEN source = 'now' THEN 1 ELSE 0 END)    AS urgent
         FROM soak_requests`,
    ).get() as { total: number; manual: number | null; urgent: number | null };
    const total = row?.total ?? 0;
    const manual = row?.manual ?? 0;
    const urgent = row?.urgent ?? 0;
    return { total, manual, now: urgent, sweep: total - manual - urgent };
  }

  /**
   * A value that changes whenever the queue gains work a pass should start for.
   *
   * What the heartbeat compares, the way `refreshMarksVersion` is for a
   * re-check. Without it a queued soak sat until the worker's idle sleep
   * happened to end -- measured on a settled install, ten minutes after the
   * button was pressed, and up to PODIUM_IDLE_MAX_MS in the worst case, with
   * the UI saying "queued" the whole time.
   *
   * The newest queue time alone is not enough, and the second term is why.
   * A re-queue promotes a row in place rather than moving it -- that is what
   * stops "Start now" silently doing nothing on streams the nightly sweep had
   * already queued -- so a promotion leaves every `queued_at` exactly where it
   * was. Counting the `now` rows is what makes that promotion visible here.
   *
   * Deliberately blind to rows *leaving*. A drain happens during a pass, and a
   * pass that has more to do is kept awake by `soakBacklog` rather than by
   * being woken again.
   */
  soakQueueVersion(): string {
    const row = this.sql(
      `SELECT MAX(queued_at) AS newest,
              IFNULL(SUM(CASE WHEN source = 'now' THEN 1 ELSE 0 END), 0) AS urgent,
              IFNULL(SUM(CASE WHEN source = 'diagnostic' THEN 1 ELSE 0 END), 0) AS diagnostics
         FROM soak_requests`,
    ).get() as { newest: number | null; urgent: number; diagnostics: number };
    return `${row.newest ?? 0}:${row.urgent}:${row.diagnostics}`;
  }

  /**
   * Drop requests, by stream or wholesale.
   *
   * Called by the pass as each soak lands -- a request is spent once it has
   * been measured, whatever it found -- and by the cancel endpoint. Spent
   * rather than retried on failure: a stream that would not connect has told
   * the ledger what it had to say, and leaving the row would have the sweep
   * spend every night redialling the same dead address.
   */
  clearSoaks(streamIds?: number[]): number {
    return this.db
      .transaction(() => {
        if (streamIds === undefined) {
          this.sql('UPDATE playback_reports SET cancelled = 1 WHERE result IS NULL').run();
          return this.sql('DELETE FROM soak_requests').run().changes;
        }
        let cleared = 0;
        const del = this.sql('DELETE FROM soak_requests WHERE stream_id = ?');
        const cancel = this.sql(
          'UPDATE playback_reports SET cancelled = 1 WHERE stream_id = ? AND result IS NULL',
        );
        for (const id of streamIds) {
          cleared += del.run(id).changes;
          cancel.run(id);
        }
        return cleared;
      })
      .immediate();
  }

  attentionHolds(now: number): Map<string, { until: number | null }> {
    const rows = this.sql(
      'SELECT channel_key, kind, until FROM attention_holds WHERE until IS NULL OR until > ?',
    ).all(now) as Array<{ channel_key: string; kind: string; until: number | null }>;
    return new Map(rows.map((row) => [`${row.channel_key}:${row.kind}`, { until: row.until }]));
  }

  updateAttentionHold(channelKey: string, kind: string, until: number | null | undefined): void {
    if (until === undefined) {
      this.sql('DELETE FROM attention_holds WHERE channel_key = ? AND kind = ?').run(
        channelKey,
        kind,
      );
      return;
    }
    this.sql(
      `INSERT INTO attention_holds (channel_key, kind, until) VALUES (?, ?, ?)
       ON CONFLICT(channel_key, kind) DO UPDATE SET until = excluded.until`,
    ).run(channelKey, kind, until);
  }

  sharedClaimAcknowledgments(source: string, streamIds: number[]): Map<number, string> {
    if (streamIds.length === 0) return new Map();
    const rows = this.sql(
      `SELECT stream_id, claim_key FROM shared_claim_acknowledgments
       WHERE source = ? AND stream_id IN (SELECT value FROM json_each(?))`,
    ).all(source, JSON.stringify(streamIds)) as Array<{ stream_id: number; claim_key: string }>;
    return new Map(rows.map((row) => [row.stream_id, row.claim_key]));
  }

  setSharedClaimAcknowledgment(
    source: string,
    streamId: number,
    key: string,
    intentional: boolean,
  ): void {
    if (intentional) {
      this.sql(
        `INSERT INTO shared_claim_acknowledgments (source, stream_id, claim_key) VALUES (?, ?, ?)
         ON CONFLICT(source, stream_id) DO UPDATE SET claim_key = excluded.claim_key`,
      ).run(source, streamId, key);
    } else {
      this.sql(
        'DELETE FROM shared_claim_acknowledgments WHERE source = ? AND stream_id = ? AND claim_key = ?',
      ).run(source, streamId, key);
    }
  }

  recordProviderObservation(source: string, row: ProviderObservation): void {
    this.sql(
      `INSERT INTO provider_observations
         (source, provider_id, profile_id, route, stream_id, channel_id, bucket, at, outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source, provider_id, profile_id, route, stream_id, bucket) DO UPDATE
         SET channel_id = excluded.channel_id, at = excluded.at, outcome = excluded.outcome
       WHERE excluded.at >= provider_observations.at`,
    ).run(
      source,
      row.providerId,
      row.profileId,
      row.route,
      row.streamId,
      row.channelId,
      Math.floor(row.at / INCIDENT_WINDOW_MS),
      row.at,
      row.outcome,
    );
  }

  pruneProviderObservations(now: number): void {
    this.sql('DELETE FROM provider_observations WHERE at < ?').run(now - INCIDENT_HISTORY_MS);
    this.sql(
      `DELETE FROM provider_observations WHERE rowid IN
         (SELECT rowid FROM provider_observations ORDER BY at DESC, rowid DESC LIMIT -1 OFFSET 50000)`,
    ).run();
  }

  providerObservations(source: string, now: number): ProviderObservation[] {
    return this.sql(
      `SELECT provider_id AS providerId, profile_id AS profileId, route, stream_id AS streamId,
              channel_id AS channelId, at, outcome
       FROM provider_observations WHERE source = ? AND at BETWEEN ? AND ? ORDER BY at DESC LIMIT 50000`,
    ).all(source, now - INCIDENT_HISTORY_MS, now) as ProviderObservation[];
  }

  recordSoakFollowUps(cycles: Iterable<SoakFollowUp>, now: number): void {
    const supersede = this.sql(
      `UPDATE soak_follow_ups SET superseded_at = ?
       WHERE scope = ? AND work = ? AND key <> ? AND due_at <= ?
         AND verdict IS NULL AND superseded_at IS NULL AND expires_at > ?`,
    );
    const insert = this.sql(
      `INSERT INTO soak_follow_ups (key, scope, work, due_at, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET expires_at = excluded.expires_at
       WHERE verdict IS NULL AND superseded_at IS NULL AND expires_at > ?`,
    );
    this.db
      .transaction(() => {
        for (const cycle of cycles) {
          if (cycle.dueAt > now || cycle.expiresAt <= cycle.dueAt) continue;
          supersede.run(now, cycle.scope, cycle.work, cycle.key, cycle.dueAt, now);
          insert.run(cycle.key, cycle.scope, cycle.work, cycle.dueAt, cycle.expiresAt, now);
        }
        this.sql('DELETE FROM soak_follow_ups WHERE due_at < ?').run(
          now - SOAK_BASELINE_HOURS * SOAK_BASELINE_HOUR_MS,
        );
        this.sql(
          `DELETE FROM soak_follow_ups WHERE rowid IN
         (SELECT rowid FROM soak_follow_ups ORDER BY due_at DESC, rowid DESC LIMIT -1 OFFSET 50000)`,
        ).run();
      })
      .immediate();
  }

  startSoakFollowUp(key: string, at: number): void {
    this.sql(
      `UPDATE soak_follow_ups SET first_started_at = ?
       WHERE key = ? AND first_started_at IS NULL AND superseded_at IS NULL`,
    ).run(at, key);
  }

  /**
   * Lifecycle and verdict counts over the retained follow-up rows, for the
   * metrics exposition. The verdict column used to be written and never read
   * by the running app -- the only reader was pulling the database and running
   * the CI coverage report by hand -- so a canary could confirm faults and
   * verify recoveries for weeks with nothing watching but the filesystem.
   *
   * The five states partition every retained row: pending (recorded, not yet
   * started, still inside its expiry), started (opened, no verdict yet),
   * superseded (a newer cycle for the same scope replaced it), expired (its
   * expiry passed without a verdict) and, for delivered rows, the verdict
   * itself. Retention bounds the window -- rows live seven days past their due
   * time and the table trims at 50,000 -- so these are window gauges, not
   * lifetime counters. Unknown work or verdict strings are skipped rather than
   * invented as labels.
   */
  soakFollowUpCounts(now: number): Map<
    FollowUpWork,
    {
      pending: number;
      started: number;
      superseded: number;
      expired: number;
      verdicts: Map<FollowUpVerdict, number>;
    }
  > {
    const works = new Set<string>(FOLLOW_UP_WORKS);
    const verdicts = new Set<string>(FOLLOW_UP_VERDICTS);
    const out = new Map<
      FollowUpWork,
      {
        pending: number;
        started: number;
        superseded: number;
        expired: number;
        verdicts: Map<FollowUpVerdict, number>;
      }
    >();
    const stateRows = this.sql(
      `SELECT work,
              COUNT(CASE WHEN superseded_at IS NULL AND verdict IS NULL
                    AND first_started_at IS NULL AND expires_at > ? THEN 1 END) AS pending,
              COUNT(CASE WHEN superseded_at IS NULL AND verdict IS NULL
                    AND first_started_at IS NOT NULL AND expires_at > ? THEN 1 END) AS started,
              COUNT(CASE WHEN verdict IS NULL AND superseded_at IS NOT NULL THEN 1 END) AS superseded,
              COUNT(CASE WHEN verdict IS NULL AND superseded_at IS NULL
                    AND expires_at <= ? THEN 1 END) AS expired
       FROM soak_follow_ups GROUP BY work`,
    ).all(now, now, now) as Array<{
      work: string;
      pending: number;
      started: number;
      superseded: number;
      expired: number;
    }>;
    for (const row of stateRows) {
      if (!works.has(row.work)) continue;
      out.set(row.work as FollowUpWork, {
        pending: row.pending,
        started: row.started,
        superseded: row.superseded,
        expired: row.expired,
        verdicts: new Map(),
      });
    }
    const verdictRows = this.sql(
      `SELECT work, verdict, COUNT(*) AS count
       FROM soak_follow_ups WHERE verdict IS NOT NULL GROUP BY work, verdict`,
    ).all() as Array<{ work: string; verdict: string; count: number }>;
    for (const row of verdictRows) {
      if (!works.has(row.work) || !verdicts.has(row.verdict)) continue;
      const entry = out.get(row.work as FollowUpWork) ?? {
        pending: 0,
        started: 0,
        superseded: 0,
        expired: 0,
        verdicts: new Map<FollowUpVerdict, number>(),
      };
      entry.verdicts.set(row.verdict as FollowUpVerdict, row.count);
      out.set(row.work as FollowUpWork, entry);
    }
    return out;
  }

  recordSoakBaseline(at: number, baseline: SoakBaseline, source: string): void {
    const hour = Math.floor(at / SOAK_BASELINE_HOUR_MS);
    this.db
      .transaction(() => {
        this.sql('DELETE FROM soak_baseline WHERE hour <= ?').run(hour - SOAK_BASELINE_HOURS);
        const add = this.sql(
          `INSERT INTO soak_baseline (hour, measure, value) VALUES (?, ?, ?)
         ON CONFLICT(hour, measure) DO UPDATE SET value = value + excluded.value`,
        );
        for (const [measure, value] of baseline.counts) add.run(hour, measure, value);
        this.sql('DELETE FROM soak_baseline_programmes WHERE last_eligible_hour <= ?').run(
          hour - SOAK_BASELINE_HOURS,
        );
        if (!baseline.programmes.size) return;
        const markProgramme = this.sql(
          `INSERT INTO soak_baseline_programmes VALUES (?, ?, ?, ?)
           ON CONFLICT(programme) DO UPDATE SET
             last_eligible_hour = MAX(last_eligible_hour, excluded.last_eligible_hour),
             last_attempted_hour = MAX(last_attempted_hour, excluded.last_attempted_hour),
             last_adequate_hour = MAX(last_adequate_hour, excluded.last_adequate_hour)
           WHERE excluded.last_eligible_hour > last_eligible_hour
              OR excluded.last_attempted_hour > last_attempted_hour
              OR excluded.last_adequate_hour > last_adequate_hour`,
        );
        for (const [programme, stage] of baseline.programmes) {
          const key = createHash('sha256')
            .update(JSON.stringify([source, programme]))
            .digest('hex');
          markProgramme.run(
            key,
            hour,
            stage === 'eligible' ? 0 : hour,
            stage === 'adequate' ? hour : 0,
          );
        }
        this.sql(
          `DELETE FROM soak_baseline_programmes WHERE rowid IN (
             SELECT rowid FROM soak_baseline_programmes
             ORDER BY last_eligible_hour DESC, rowid DESC LIMIT -1 OFFSET ?
           )`,
        ).run(SOAK_BASELINE_EVENT_LIMIT);
      })
      .immediate();
  }

  soakBaseline(now: number): { measure: string; value: number }[] {
    const earliest = Math.floor(now / SOAK_BASELINE_HOUR_MS) - SOAK_BASELINE_HOURS;
    const rows = this.sql(
      'SELECT measure, SUM(value) AS value FROM soak_baseline WHERE hour > ? GROUP BY measure',
    ).all(earliest) as {
      measure: string;
      value: number;
    }[];
    const passes = rows.find(({ measure }) => measure === 'routine:passes')?.value ?? 0;
    const memory = rows.find(({ measure }) => measure === 'routine:available_memory_bytes');
    if (memory && passes > 0) {
      memory.measure = 'routine:mean_available_memory_bytes';
      memory.value = Math.round(memory.value / passes);
    }
    const programmes = this.sql(
      `SELECT COUNT(*) AS eligible, COUNT(CASE WHEN last_attempted_hour > ? THEN 1 END) AS attempted,
        COUNT(CASE WHEN last_adequate_hour > ? THEN 1 END) AS adequate
       FROM soak_baseline_programmes WHERE last_eligible_hour > ?`,
    ).get(earliest, earliest, earliest) as Record<string, number>;
    for (const [stage, value] of Object.entries(programmes)) {
      rows.push({ measure: `event:${stage}_programmes`, value });
    }
    return rows;
  }

  soakLoopHistory(
    source: string,
    streamId: number,
    streamHash: string,
    programme: string | null,
    now = Date.now(),
  ): SoakLoopHistory | undefined {
    const row = this.sql(
      `SELECT summary FROM soak_loop_history
       WHERE source = ? AND stream_id = ? AND stream_hash = ? AND programme IS ?
         AND observed_at > ? AND observed_at <= ?`,
    ).get(source, streamId, streamHash, programme, now - LOOP_HISTORY_TTL_MS, now) as
      | { summary: string }
      | undefined;
    return row && (JSON.parse(row.summary) as SoakLoopHistory);
  }

  recentSoakLoopStreams(source: string, now: number): Set<number> {
    const rows = this.sql(
      `SELECT stream_id FROM soak_loop_history
       WHERE source = ? AND observed_at > ? AND observed_at <= ?`,
    ).all(source, now - SOAK_CONTENT_EXPIRY_MS, now) as { stream_id: number }[];
    return new Set(rows.map((row) => row.stream_id));
  }

  /** Save the display summary for a soak that was allowed to finish. */
  recordSoakResult(streamId: number, result: SoakResult, streamHash?: string): void {
    this.db.transaction(() => this.saveSoakResult(streamId, result, streamHash)).immediate();
  }

  private saveSoakResult(
    streamId: number,
    result: SoakResult,
    streamHash?: string,
    contentScope?: string,
    contentSource?: string,
    followUp?: SoakFollowUp,
  ): void {
    const completedAt = Date.now();
    const coverage = result.diagnostics?.videoCoverage;
    const observation = result.stopped ? undefined : result.contentObservation;
    const observationId = observation?.id ?? (coverage ? randomUUID() : null);
    const evidence: StoredVideoObservation | null =
      observationId && coverage?.usableFrames
        ? { observationId, completedAt, coverage, visual: result.diagnostics?.visual }
        : null;
    let content: SoakContentEvidence | undefined;
    let scopedContent: SoakContentEvidence | undefined;
    let holdingReferenceId: number | undefined;
    if (streamHash && observation) {
      const row = this.sql(
        `SELECT content_evidence FROM soak_results WHERE stream_id = ? AND video_identity = ?
         AND json_extract(diagnostics, '$.contentContext') IS ?`,
      ).get(streamId, streamHash, result.diagnostics?.contentContext ?? null) as
        | { content_evidence: string | null }
        | undefined;
      content = observeSoakContent(
        row?.content_evidence
          ? (JSON.parse(row.content_evidence) as SoakContentEvidence)
          : undefined,
        observation,
      );
      if (!observation.coverage.reason && observation.holdingSample && !observation.reconnected) {
        const references = this.sql(
          'SELECT id, fingerprint FROM holding_screen_references WHERE enabled = 1 ORDER BY id',
        ).all() as { id: number; fingerprint: string }[];
        holdingReferenceId = references.find(({ fingerprint }) =>
          matchesHoldingScreen(
            JSON.parse(fingerprint) as HoldingFingerprint,
            observation.holdingSample!,
          ),
        )?.id;
        if (holdingReferenceId !== undefined) {
          this.sql(
            'UPDATE holding_screen_references SET last_matched_at = MAX(COALESCE(last_matched_at, 0), ?) WHERE id = ?',
          ).run(completedAt, holdingReferenceId);
        }
      }
    }
    if (contentSource && streamHash) {
      const programme = result.diagnostics?.contentContext ?? null;
      const at = observation?.endedAt ?? completedAt;
      this.sql(
        `DELETE FROM soak_loop_history WHERE source = ? AND stream_id = ? AND observed_at < ?
         AND (stream_hash <> ? OR programme IS NOT ? OR observed_at <= ?)`,
      ).run(contentSource, streamId, at, streamHash, programme, at - LOOP_HISTORY_TTL_MS);
      if (
        observation &&
        content?.id === observation.id &&
        content.endedAt === observation.endedAt &&
        holdingReferenceId === undefined
      ) {
        const previous = this.soakLoopHistory(contentSource, streamId, streamHash, programme, at);
        const history = observeLoopHistory(previous, observation, content);
        if (history && history !== previous) {
          this.sql(
            `INSERT INTO soak_loop_history (source, stream_id, stream_hash, programme, observed_at, summary)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(source, stream_id) DO UPDATE SET stream_hash = excluded.stream_hash,
               programme = excluded.programme, observed_at = excluded.observed_at, summary = excluded.summary
             WHERE excluded.observed_at > soak_loop_history.observed_at`,
          ).run(contentSource, streamId, streamHash, programme, at, JSON.stringify(history));
          this.sql(
            `DELETE FROM soak_loop_history WHERE rowid IN (
               SELECT rowid FROM soak_loop_history ORDER BY observed_at DESC, rowid DESC LIMIT -1 OFFSET ?
             )`,
          ).run(LOOP_HISTORY_LIMIT);
        }
      }
    }
    if (contentSource && (!contentScope || !streamHash || holdingReferenceId !== undefined)) {
      this.sql(
        'DELETE FROM scoped_content_evidence WHERE source = ? AND stream_id = ? AND observed_at <= ?',
      ).run(contentSource, streamId, observation?.endedAt ?? completedAt);
    } else if (contentSource && contentScope && streamHash && observation) {
      const row = this.sql(
        'SELECT evidence FROM scoped_content_evidence WHERE source = ? AND stream_id = ? AND stream_hash = ? AND scope = ?',
      ).get(contentSource, streamId, streamHash, contentScope) as { evidence: string } | undefined;
      const previous = row ? (JSON.parse(row.evidence) as SoakContentEvidence) : undefined;
      const scoped = observeSoakContent(previous, observation);
      scopedContent = scoped;
      if (scoped && scoped !== previous) {
        this.sql(
          `INSERT INTO scoped_content_evidence (source, stream_id, stream_hash, scope, observed_at, evidence)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(source, stream_id) DO UPDATE SET stream_hash = excluded.stream_hash,
             scope = excluded.scope, observed_at = excluded.observed_at, evidence = excluded.evidence
           WHERE excluded.observed_at >= scoped_content_evidence.observed_at`,
        ).run(
          contentSource,
          streamId,
          streamHash,
          contentScope,
          scoped.endedAt,
          JSON.stringify(scoped),
        );
      }
    }
    this.sql(
      `INSERT INTO soak_results
         (stream_id, completed_at, held_ms, drops, failed_dials, unreachable, diagnostics,
          video_identity, observation_id, video_evidence, content_evidence, holding_reference_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(stream_id) DO UPDATE SET
         completed_at = excluded.completed_at,
         held_ms = excluded.held_ms,
         drops = excluded.drops,
         failed_dials = excluded.failed_dials,
         unreachable = excluded.unreachable,
         diagnostics = excluded.diagnostics,
         video_identity = excluded.video_identity,
         observation_id = excluded.observation_id,
         holding_reference_id = excluded.holding_reference_id,
         video_evidence = CASE
           WHEN excluded.video_evidence IS NOT NULL THEN excluded.video_evidence
           WHEN excluded.video_identity = soak_results.video_identity AND
             json_extract(excluded.diagnostics, '$.contentContext') IS json_extract(soak_results.diagnostics, '$.contentContext')
             THEN soak_results.video_evidence
         END,
         content_evidence = CASE
           WHEN excluded.content_evidence IS NOT NULL THEN excluded.content_evidence
           WHEN excluded.video_identity = soak_results.video_identity AND
             json_extract(excluded.diagnostics, '$.contentContext') IS json_extract(soak_results.diagnostics, '$.contentContext')
             THEN soak_results.content_evidence
         END`,
    ).run(
      streamId,
      completedAt,
      result.heldMs,
      result.drops,
      result.failedDials,
      result.unreachable ? 1 : 0,
      result.diagnostics ? JSON.stringify(result.diagnostics) : null,
      streamHash || null,
      observationId,
      evidence ? JSON.stringify(evidence) : null,
      content ? JSON.stringify(content) : null,
      holdingReferenceId ?? null,
    );
    if (followUp) {
      const verdict = followUpVerdict(
        followUp.work,
        followUp.work === 'recovery' && contentScope ? scopedContent : content,
        observation?.id,
        holdingReferenceId !== undefined,
      );
      this.sql(
        `UPDATE soak_follow_ups SET finished_at = ?, verdict = ?
         WHERE key = ? AND verdict IS NULL AND superseded_at IS NULL AND first_started_at IS NOT NULL`,
      ).run(completedAt, verdict, followUp.key);
    }
  }

  /** Save results and spend only the queue entry this pass actually picked up. */
  finishSoak(
    streamId: number,
    result: SoakResult,
    request: StoredSoakRequest | undefined,
    streamHash?: string,
    {
      contentScope,
      contentSource,
      followUp,
      reportMatches = () => true,
      screenSource,
    }: {
      contentScope?: string;
      contentSource?: string;
      followUp?: SoakFollowUp;
      reportMatches?: (channelId: number) => boolean;
      screenSource?: ScreenReviewSource;
    } = {},
  ): void {
    this.db
      .transaction(() => {
        this.saveSoakResult(streamId, result, streamHash, contentScope, contentSource, followUp);
        const capture = result.contentObservation?.screenCapture;
        if (capture && screenSource && !result.stopped && !result.contentObservation?.reconnected) {
          this.saveScreenCapture(streamId, capture, screenSource);
        }
        if (!request) return;
        let spent = this.sql(
          `DELETE FROM soak_requests
          WHERE stream_id = ? AND queued_at = ? AND source = ? AND seconds IS ? AND channel_id IS ?
            AND stream_hash IS ?`,
        ).run(
          streamId,
          request.queuedAt,
          request.source,
          request.seconds,
          request.channelId,
          request.streamHash ?? null,
        );
        // A row with no saved identity can have its hash back-filled while its
        // soak runs: queueSoaks' upsert fills an empty stream_hash from the
        // catalogue or a re-queue, keeping the same row and queued_at. The
        // hash-keyed delete above then matches nothing, and the request would
        // sit in the queue to soak a stream this pass just soaked. It is still
        // the row the pass planned -- only the empty identity was filled -- so
        // fall back to the same keys without the hash, requiring one to have
        // appeared. (COALESCE only ever fills; a recorded hash cannot change.)
        if (!spent.changes && request.streamHash === undefined) {
          spent = this.sql(
            `DELETE FROM soak_requests
            WHERE stream_id = ? AND queued_at = ? AND source = ? AND seconds IS ? AND channel_id IS ?
              AND stream_hash IS NOT NULL`,
          ).run(streamId, request.queuedAt, request.source, request.seconds, request.channelId);
        }
        if (!spent.changes) return;
        const summary = this.soakResults([streamId]).get(streamId)!;
        // Resolve reference matches live so disable/delete also removes them from view.
        const { holdingScreenMatch: _match, ...reportResult } = summary;
        const observation = result.contentObservation;
        const pending = this.sql(
          `SELECT channel_id AS channelId, symptom FROM playback_reports
           WHERE stream_id = ? AND result IS NULL AND cancelled = 0 ORDER BY reported_at, id`,
        ).all(streamId) as Array<{ channelId: number; symptom: PlaybackReport['symptom'] }>;
        const eligibleChannels = new Set(
          pending
            .filter((report) => reportMatches(report.channelId))
            .map((report) => report.channelId),
        );
        const waiting = pending.find(
          (report) =>
            !eligibleChannels.has(report.channelId) && queuesPlaybackDiagnostic(report.symptom),
        );
        const channelsJson = JSON.stringify([...eligibleChannels]);
        if (
          streamHash &&
          !result.stopped &&
          observation?.holdingSample &&
          !observation.reconnected &&
          !observation.coverage.reason
        ) {
          const fingerprint = holdingFingerprint(observation.holdingSample);
          if (fingerprint) {
            this.sql(
              `UPDATE playback_reports SET holding_sample = ?, holding_sample_at = ?
                WHERE stream_id = ? AND symptom = 'holding_screen' AND result IS NULL
                  AND channel_id IN (SELECT value FROM json_each(?))
                  AND cancelled = 0 AND reported_at BETWEEN ? AND ?`,
            ).run(
              JSON.stringify({ fingerprint, streamHash } satisfies StagedHoldingSample),
              observation.endedAt,
              streamId,
              channelsJson,
              observation.startedAt - HOLDING_SAMPLE_TTL_MS,
              observation.startedAt,
            );
          }
        }
        this.sql(
          `UPDATE playback_reports SET result = ?
         WHERE stream_id = ? AND result IS NULL AND cancelled = 0
           AND channel_id IN (SELECT value FROM json_each(?))
           AND symptom NOT IN ('wrong_content', 'incorrect_content_finding')`,
        ).run(JSON.stringify(reportResult), streamId, channelsJson);
        if (waiting) {
          this.queueSoaks(
            [
              {
                streamId,
                channelId: waiting.channelId,
                seconds: TARGETED_SOAK_SECONDS,
                streamHash: request.streamHash ?? streamHash,
              },
            ],
            'diagnostic',
          );
        }
      })
      .immediate();
  }

  scopedContent(source: string, streamId: number, streamHash: string, scope: string, now: number) {
    const row = this.sql(
      'SELECT evidence FROM scoped_content_evidence WHERE source = ? AND stream_id = ? AND stream_hash = ? AND scope = ?',
    ).get(source, streamId, streamHash, scope) as { evidence: string } | undefined;
    return row && summarizeSoakContent(JSON.parse(row.evidence) as SoakContentEvidence, now);
  }

  discardMismatchedContent(
    source: string,
    streamId: number,
    streamHash: string,
    scope: string | null,
    checkedAt: number,
  ): void {
    this.sql(
      `DELETE FROM scoped_content_evidence WHERE source = ? AND stream_id = ? AND observed_at <= ?
         AND (stream_hash != ? OR scope IS NOT ?)`,
    ).run(source, streamId, checkedAt, streamHash, scope);
  }

  contentPublicationIds(
    source: string,
    since: number | null,
    after: number,
    limit: number,
    through = Number.MAX_SAFE_INTEGER,
  ): number[] {
    const rows = this.sql(
      `SELECT stream_id FROM published_content_stats WHERE source = ? AND stream_id > ? AND stream_id <= ?
       UNION SELECT stream_id FROM scoped_content_evidence
       WHERE source = ? AND observed_at > ? AND stream_id > ? AND stream_id <= ?
       ORDER BY stream_id LIMIT ?`,
    ).all(source, after, through, source, since, after, through, limit) as Array<{
      stream_id: number;
    }>;
    return rows.map((row) => row.stream_id);
  }

  hasContentPublication(source: string, streamId: number): boolean {
    return !!this.sql(
      'SELECT 1 FROM published_content_stats WHERE source = ? AND stream_id = ?',
    ).get(source, streamId);
  }

  /** Serialize whole-object stats writes across the worker and web processes. */
  tryStreamStatsLock(source: string, streamId: number): (() => void) | null {
    const owner = randomUUID();
    const now = Date.now();
    const result = this.sql(
      `INSERT INTO stream_stats_locks (source, stream_id, owner, expires_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(source, stream_id) DO UPDATE
         SET owner = excluded.owner, expires_at = excluded.expires_at
         WHERE stream_stats_locks.expires_at <= ?`,
    ).run(source, streamId, owner, now + STREAM_STATS_LOCK_MS, now);
    if (result.changes === 0) return null;
    return () => {
      try {
        this.sql(
          'DELETE FROM stream_stats_locks WHERE source = ? AND stream_id = ? AND owner = ?',
        ).run(source, streamId, owner);
      } catch {
        this.warn(`Could not release the stats lock for stream ${streamId}`);
      }
    };
  }

  trackContentPublication(source: string, streamId: number, pending: boolean): void {
    this.sql(
      pending
        ? 'INSERT OR IGNORE INTO published_content_stats (source, stream_id) VALUES (?, ?)'
        : 'DELETE FROM published_content_stats WHERE source = ? AND stream_id = ?',
    ).run(source, streamId);
  }

  /** Latest completed soak summaries, keyed by stream id for channel displays. */
  soakResults(
    streamIds: number[],
    identities?: ReadonlyMap<number, { streamHash: string }>,
    options: { includeLegacy?: boolean; now?: number } = {},
  ): Map<number, StoredSoakResult> {
    const out = new Map<number, StoredSoakResult>();
    if (streamIds.length === 0) return out;
    const now = options.now ?? Date.now();
    for (let i = 0; i < streamIds.length; i += 400) {
      const chunk = streamIds.slice(i, i + 400);
      const holes = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT stream_id, completed_at, held_ms, drops, failed_dials, unreachable, diagnostics,
                  observation_id, video_evidence, video_identity, content_evidence,
                  holding_screen_references.label AS holding_reference_label
             FROM soak_results LEFT JOIN holding_screen_references
               ON holding_screen_references.id = soak_results.holding_reference_id
              AND holding_screen_references.enabled = 1
             WHERE stream_id IN (${holes})`,
        )
        .all(...chunk) as Array<{
        stream_id: number;
        completed_at: number;
        held_ms: number;
        drops: number;
        failed_dials: number;
        unreachable: number;
        diagnostics: string | null;
        observation_id: string | null;
        video_evidence: string | null;
        video_identity: string | null;
        content_evidence: string | null;
        holding_reference_label: string | null;
      }>;
      for (const row of rows) {
        if (
          identities &&
          identities.get(row.stream_id)?.streamHash !== row.video_identity &&
          !(options.includeLegacy && row.video_identity === null)
        ) {
          continue;
        }
        const evidence = row.video_evidence
          ? (JSON.parse(row.video_evidence) as StoredVideoObservation)
          : undefined;
        out.set(row.stream_id, {
          streamId: row.stream_id,
          completedAt: row.completed_at,
          heldMs: row.held_ms,
          drops: row.drops,
          failedDials: row.failed_dials,
          unreachable: Boolean(row.unreachable),
          ...(row.holding_reference_label !== null && {
            holdingScreenMatch: {
              label: row.holding_reference_label,
              observedAt: row.completed_at,
            },
          }),
          ...(row.content_evidence && {
            contentHealth: summarizeSoakContent(
              JSON.parse(row.content_evidence) as SoakContentEvidence,
              now,
            ),
          }),
          ...(row.diagnostics && { diagnostics: JSON.parse(row.diagnostics) as SoakDiagnostics }),
          ...(row.observation_id && { observationId: row.observation_id }),
          ...(evidence &&
            evidence.observationId !== row.observation_id && { previousVideo: evidence }),
        });
      }
    }
    return out;
  }

  /** The legs themselves, newest first, for one stream or for all of them. */
  stabilityLegs(streamId?: number, windowMs = STABILITY_HISTORY_MS): Leg[] {
    const since = Date.now() - windowMs;
    const rows = (
      streamId === undefined
        ? this.sql(
            `SELECT stream_id, channel_key, channel_id, started_at, ended_at, watched_ms,
                    stalled_ms, stalls, ended
               FROM stream_legs WHERE ended_at >= ? ORDER BY ended_at DESC`,
          ).all(since)
        : this.sql(
            `SELECT stream_id, channel_key, channel_id, started_at, ended_at, watched_ms,
                    stalled_ms, stalls, ended
               FROM stream_legs WHERE stream_id = ? AND ended_at >= ? ORDER BY ended_at DESC`,
          ).all(streamId, since)
    ) as Array<{
      stream_id: number;
      channel_key: string;
      channel_id: number | null;
      started_at: number;
      ended_at: number;
      watched_ms: number;
      stalled_ms: number;
      stalls: number;
      ended: string;
    }>;
    return rows.map((row) => ({
      streamId: row.stream_id,
      channelKey: row.channel_key,
      channelId: row.channel_id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      watchedMs: row.watched_ms,
      stalledMs: row.stalled_ms,
      stalls: row.stalls,
      ended: row.ended as Leg['ended'],
    }));
  }

  /**
   * Replace the whole catalogue snapshot with the state the last pass fetched.
   *
   * Empty rows write NOTHING, on purpose, for the same reason `pruneOutside`
   * refuses an empty keep set: a truncated channel fetch or a rules file that
   * momentarily parsed short looks identical to "nothing is managed", and wiping
   * a good snapshot on that loses the provider view until the next full pass.
   * A genuinely unmanaged install never writes a snapshot at all, which reads
   * as absent series -- the honest answer for a catalogue that was never built.
   * A snapshot that should have been replaced but was not shows up as a climbing
   * `catalogue_state.written_at`, which is what the staleness gauge reads.
   */
  replaceCatalogue(rows: CatalogueRow[], runId: string | null): void {
    if (rows.length === 0) return;
    this.db.transaction(() => {
      this.sql('DELETE FROM catalogue').run();
      const insert = this.sql(
        `INSERT INTO catalogue
           (channel_id, channel_name, slot, stream_id, provider_id, provider_name, stream_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of rows) {
        insert.run(
          r.channelId,
          r.channelName,
          r.slot,
          r.streamId,
          r.providerId,
          r.providerName,
          r.streamHash ?? null,
        );
      }
      this.sql(
        `INSERT INTO catalogue_state (id, written_at, run_id) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET written_at = excluded.written_at, run_id = excluded.run_id`,
      ).run(Date.now(), runId);
      // Unclaimed clocks for channels the catalogue no longer carries can
      // never be cleared by a pass -- a pass only walks the channels it has.
      // This replace is the one moment the full managed set is known, so the
      // stale clocks go out with the old snapshot. Clocks on live channels
      // are untouched: only markUnmatched moves those.
      this.sql(
        'DELETE FROM unmatched_since WHERE channel_id NOT IN (SELECT DISTINCT channel_id FROM catalogue)',
      ).run();
    })();
  }

  /**
   * Rewrite one channel's slots after a successful reorder write-back, so the
   * snapshot reflects what podium just decided rather than what it fetched hours
   * ago at pass start. Only `reorder()` and the apply/unassign routes call this,
   * each with the exact array it handed Dispatcharr.
   */
  updateChannelOrder(channelId: number, rows: CatalogueRow[]): void {
    this.db.transaction(() => {
      this.sql('DELETE FROM catalogue WHERE channel_id = ?').run(channelId);
      const insert = this.sql(
        `INSERT INTO catalogue
           (channel_id, channel_name, slot, stream_id, provider_id, provider_name, stream_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of rows) {
        insert.run(
          r.channelId,
          r.channelName,
          r.slot,
          r.streamId,
          r.providerId,
          r.providerName,
          r.streamHash ?? null,
        );
      }
    })();
  }

  catalogueOrderRevision(): number {
    return (
      this.sql(
        'SELECT COALESCE(MAX(revision), 0) AS revision FROM catalogue_order_updates',
      ).get() as {
        revision: number;
      }
    ).revision;
  }

  recordCatalogueOrder(channelId: number, streams: readonly number[]): void {
    this.sql(
      `INSERT INTO catalogue_order_updates (channel_id, revision, streams)
       VALUES (?, (SELECT COALESCE(MAX(revision), 0) + 1 FROM catalogue_order_updates), ?)
       ON CONFLICT(channel_id) DO UPDATE SET revision = excluded.revision, streams = excluded.streams`,
    ).run(channelId, JSON.stringify(streams));
  }

  /** A missing entry is active; a null deadline means paused until manually resumed. */
  channelPauses(now = Date.now()): Map<number, number | null> {
    const rows = this.sql(
      'SELECT channel_id, paused_until FROM channel_pauses WHERE paused_until = 0 OR paused_until > ? ORDER BY channel_id',
    ).all(now) as { channel_id: number; paused_until: number }[];
    return new Map(
      rows.map((row) => [row.channel_id, row.paused_until === 0 ? null : row.paused_until]),
    );
  }

  isChannelPaused(channelId: number, now = Date.now()): boolean {
    return (
      this.sql(
        'SELECT 1 FROM channel_pauses WHERE channel_id = ? AND (paused_until = 0 OR paused_until > ?)',
      ).get(channelId, now) !== undefined
    );
  }

  setChannelPause(channelId: number, pausedUntil: number | null): void {
    // Use zero for a manual pause so the existing NOT NULL column and timed pauses need no migration.
    this.sql(
      `INSERT INTO channel_pauses (channel_id, paused_until) VALUES (?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET paused_until = excluded.paused_until`,
    ).run(channelId, pausedUntil ?? 0);
  }

  clearChannelPause(channelId: number): void {
    this.sql('DELETE FROM channel_pauses WHERE channel_id = ?').run(channelId);
  }

  /** Serialize the live read, upstream write, and local record for a channel. */
  tryChannelOrderLock(channelId: number): { renew: () => boolean; release: () => void } | null {
    const owner = randomUUID();
    const now = Date.now();
    const result = this.sql(
      `INSERT INTO channel_order_locks (channel_id, owner, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
         WHERE channel_order_locks.expires_at <= ?`,
    ).run(channelId, owner, now + CHANNEL_ORDER_LOCK_MS, now);
    if (result.changes === 0) return null;
    return {
      renew: () => {
        const at = Date.now();
        return (
          this.sql(
            `UPDATE channel_order_locks SET expires_at = ?
            WHERE channel_id = ? AND owner = ? AND expires_at > ?`,
          ).run(at + CHANNEL_ORDER_LOCK_MS, channelId, owner, at).changes === 1
        );
      },
      release: () => {
        try {
          this.sql('DELETE FROM channel_order_locks WHERE channel_id = ? AND owner = ?').run(
            channelId,
            owner,
          );
        } catch {
          // A failed release must not mask an upstream success. The lease expires.
          this.warn(`Could not release the order lock for channel ${channelId}`);
        }
      },
    };
  }

  primaryState(channelId: number): PrimaryState | null {
    const row = this.sql('SELECT state FROM primary_retention WHERE channel_id = ?').get(
      channelId,
    ) as { state: string } | undefined;
    return row ? (JSON.parse(row.state) as PrimaryState) : null;
  }

  savePrimaryState(channelId: number, state: PrimaryState | null): void {
    if (!state) {
      this.sql('DELETE FROM primary_retention WHERE channel_id = ?').run(channelId);
      return;
    }
    this.sql(
      `INSERT INTO primary_retention (channel_id, state, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
    ).run(channelId, JSON.stringify(state), Date.now());
  }

  clearPrimaryStates(): void {
    this.sql('DELETE FROM primary_retention').run();
  }

  /** Record a successful upstream write whose live before/after orders are known. */
  rememberReorder(
    channelId: number,
    channelKey: string,
    source: ReorderHistoryEntry['source'],
    before: number[],
    after: number[],
    cause: ReorderCause | null = null,
  ): void {
    if (!isReorderOnly(before, after)) return;
    this.db.transaction(() => {
      this.sql(
        `INSERT INTO reorder_history
           (channel_id, channel_key, source, written_at, before_order, after_order, cause)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        channelId,
        channelKey,
        source,
        Date.now(),
        JSON.stringify(before),
        JSON.stringify(after),
        cause === null ? null : JSON.stringify(cause),
      );
      this.sql(
        `DELETE FROM reorder_history WHERE channel_id = ? AND id IN (
           SELECT id FROM reorder_history WHERE channel_id = ? ORDER BY id DESC LIMIT -1 OFFSET ?
         )`,
      ).run(channelId, channelId, REORDER_HISTORY_PER_CHANNEL);
    })();
  }

  reorderHistory(channelId: number): ReorderHistoryEntry[] {
    const rows = this.sql(
      `SELECT id, source, written_at, before_order, after_order, cause, restored_at
         FROM reorder_history WHERE channel_id = ? AND written_at >= ? ORDER BY id DESC LIMIT ?`,
    ).all(
      channelId,
      Date.now() - REORDER_HISTORY_MS,
      REORDER_HISTORY_PER_CHANNEL,
    ) as ReorderHistoryRow[];
    return rows.map(reorderHistoryEntry);
  }

  recentReorders(channelKeys: ReadonlyMap<number, string>): RecentReorder[] {
    if (!channelKeys.size) return [];
    return this.sql(
      `SELECT history.id, history.channel_id AS channelId, history.source, history.written_at AS at,
              json_extract(history.before_order, '$[0]') AS beforePrimary,
              json_extract(history.after_order, '$[0]') AS afterPrimary,
              history.restored_at AS restoredAt
         FROM json_each(?) AS current
         JOIN reorder_history AS history
           ON history.channel_id = CAST(current.key AS INTEGER) AND history.channel_key = current.value
        WHERE history.written_at >= ?
        ORDER BY history.written_at DESC, history.id DESC LIMIT ?`,
    ).all(
      JSON.stringify(Object.fromEntries(channelKeys)),
      Date.now() - REORDER_HISTORY_MS,
      RECENT_REORDERS_LIMIT,
    ) as RecentReorder[];
  }

  latestReorderForChannel(channelId: number, channelKey: string): ReorderHistoryEntry | null {
    const row = this.sql(
      `SELECT id, source, written_at, before_order, after_order, cause, restored_at
       FROM reorder_history WHERE channel_id = ? AND channel_key = ? ORDER BY id DESC LIMIT 1`,
    ).get(channelId, channelKey) as ReorderHistoryRow | undefined;
    return row ? reorderHistoryEntry(row) : null;
  }

  resolveContentReorder(channelId: number, id: number): void {
    this.sql(
      `UPDATE reorder_history SET cause = json_set(cause, '$.resolved', json('true'))
       WHERE channel_id = ? AND id = ? AND json_extract(cause, '$.kind') = 'content'
         AND restored_at IS NULL`,
    ).run(channelId, id);
  }

  /**
   * Extend a live content hold when fresh evidence earned a longer one.
   *
   * The pass re-derives the demotion decision every time it ranks the channel,
   * but an unchanged order writes nothing -- so without this the stored hold
   * kept the expiry from the night the demotion was first written while the
   * evidence had since re-confirmed the fault and moved the bound forward.
   * Only ever extends, and only while the entry is still the live hold.
   */
  refreshContentHold(channelId: number, id: number, expiresAt: number): boolean {
    return (
      this.sql(
        `UPDATE reorder_history SET cause = json_set(cause, '$.decision.expiresAt', ?)
         WHERE channel_id = ? AND id = ? AND json_extract(cause, '$.kind') = 'content'
           AND restored_at IS NULL AND COALESCE(json_extract(cause, '$.resolved'), 0) = 0
           AND json_extract(cause, '$.decision.expiresAt') < ?`,
      ).run(expiresAt, channelId, id, expiresAt).changes === 1
    );
  }

  /** Latest change of primary per channel, ignoring reorders of backups. */
  recentPrimaryChanges(since: number): Map<number, { streamId: number; at: number }> {
    const rows = this.sql(
      `SELECT channel_id, written_at, before_order, after_order
         FROM reorder_history WHERE written_at >= ? ORDER BY id`,
    ).all(since) as Array<
      Pick<ReorderHistoryRow, 'written_at' | 'before_order' | 'after_order'> & {
        channel_id: number;
      }
    >;
    const changes = new Map<number, { streamId: number; at: number }>();
    for (const row of rows) {
      const [before] = JSON.parse(row.before_order) as number[];
      const [after] = JSON.parse(row.after_order) as number[];
      if (after !== undefined && after !== before) {
        changes.set(row.channel_id, { streamId: after, at: row.written_at });
      }
    }
    return changes;
  }

  reorderHistoryEntry(
    channelId: number,
    id: number,
  ): (ReorderHistoryEntry & { channelKey: string }) | null {
    const row = this.sql(
      `SELECT id, channel_key, source, written_at, before_order, after_order, cause, restored_at
         FROM reorder_history WHERE channel_id = ? AND id = ? AND written_at >= ?`,
    ).get(channelId, id, Date.now() - REORDER_HISTORY_MS) as
      | (ReorderHistoryRow & { channel_key: string })
      | undefined;
    return row ? { ...reorderHistoryEntry(row), channelKey: row.channel_key } : null;
  }

  markReorderRestored(channelId: number, id: number): boolean {
    return (
      this.sql(
        'UPDATE reorder_history SET restored_at = ? WHERE channel_id = ? AND id = ? AND restored_at IS NULL',
      ).run(Date.now(), channelId, id).changes === 1
    );
  }

  catalogueOrdersSince(revision: number): Array<{
    channelId: number;
    revision: number;
    streams: number[];
  }> {
    const rows = this.sql(
      `SELECT channel_id, revision, streams FROM catalogue_order_updates WHERE revision > ?`,
    ).all(revision) as Array<{ channel_id: number; revision: number; streams: string }>;
    return rows.map((row) => ({
      channelId: row.channel_id,
      revision: row.revision,
      streams: JSON.parse(row.streams) as number[],
    }));
  }

  /** All catalogue.json publishers share the SQLite writer lock. */
  withCatalogueSnapshotWrite<T>(write: () => T): T {
    return this.db.transaction(write).immediate();
  }

  /** Keep a multi-query report on the same database snapshot while the worker writes. */
  withReadSnapshot<T>(read: () => T): T {
    return this.db.transaction(read)();
  }

  /**
   * Record that a person took this stream off this channel, so no later pass
   * assigns it back. See the `assign_blocks` table.
   */
  blockAssignment(channelId: number, streamId: number): void {
    this.sql(
      `INSERT INTO assign_blocks (channel_id, stream_id, blocked_at) VALUES (?, ?, ?)
       ON CONFLICT(channel_id, stream_id) DO NOTHING`,
    ).run(channelId, streamId, Date.now());
  }

  /** Streams auto-assign must not put back on this channel. */
  assignBlocks(channelId: number): Set<number> {
    const rows = this.sql('SELECT stream_id FROM assign_blocks WHERE channel_id = ?').all(
      channelId,
    ) as Array<{ stream_id: number }>;
    return new Set(rows.map((r) => r.stream_id));
  }

  /** Every assignment block, for the backup export. */
  allAssignBlocks(): ConfigSnapshot['assignBlocks'] {
    const rows = this.sql(
      'SELECT channel_id, stream_id, blocked_at FROM assign_blocks ORDER BY channel_id, stream_id',
    ).all() as Array<{ channel_id: number; stream_id: number; blocked_at: number }>;
    return rows.map((r) => ({
      channelId: r.channel_id,
      streamId: r.stream_id,
      blockedAt: r.blocked_at,
    }));
  }

  /**
   * Advance the unclaimed clock for one channel and report where it stands.
   *
   * One call does both halves so the read cannot disagree with the write:
   * streams unclaimed right now get a row if they lack one, every other row for
   * the channel is dropped (the rule claims that stream again, or it is no
   * longer on the channel at all), and what comes back is the resulting
   * `streamId -> since` for the ids passed in.
   *
   * `now` rather than `Date.now()` so a pass stamps one instant across every
   * channel it touches, and so the tests can age a clock without sleeping.
   */
  markUnmatched(channelId: number, streamIds: number[], now: number): Map<number, number> {
    const insert = this.sql(
      `INSERT INTO unmatched_since (channel_id, stream_id, since) VALUES (?, ?, ?)
       ON CONFLICT(channel_id, stream_id) DO NOTHING`,
    );
    const clear = this.sql('DELETE FROM unmatched_since WHERE channel_id = ?');
    const read = this.sql('SELECT stream_id, since FROM unmatched_since WHERE channel_id = ?');
    this.db.transaction(() => {
      if (streamIds.length === 0) {
        clear.run(channelId);
        return;
      }
      // Rebuilt rather than diffed: the set is a handful of ids per channel,
      // and deleting what is no longer unclaimed is the whole reason a stream
      // that comes back into the match set starts its clock over.
      const holes = streamIds.map(() => '?').join(',');
      // Not cached: one bind hole per id, so the text varies with the channel.
      this.db
        .prepare(`DELETE FROM unmatched_since WHERE channel_id = ? AND stream_id NOT IN (${holes})`)
        .run(channelId, ...streamIds);
      for (const streamId of streamIds) insert.run(channelId, streamId, now);
    })();
    const rows = read.all(channelId) as Array<{ stream_id: number; since: number }>;
    return new Map(rows.map((r) => [r.stream_id, r.since]));
  }

  /**
   * The unclaimed clocks for one channel, read without advancing them.
   *
   * For the on-demand check, whose job is to *preview* what the worker would
   * do. Starting a stream's grace period because somebody looked at the channel
   * would make the preview the thing that decides the answer.
   */
  unmatchedSince(channelId: number): Map<number, number> {
    const rows = this.sql('SELECT stream_id, since FROM unmatched_since WHERE channel_id = ?').all(
      channelId,
    ) as Array<{ stream_id: number; since: number }>;
    return new Map(rows.map((r) => [r.stream_id, r.since]));
  }

  /** Forget a channel's unclaimed clocks entirely -- it is no longer managed. */
  clearUnmatched(channelId: number): void {
    this.sql('DELETE FROM unmatched_since WHERE channel_id = ?').run(channelId);
  }

  /** Undo a block, for a stream someone wants back in the running. */
  unblockAssignment(channelId: number, streamId: number): void {
    this.sql('DELETE FROM assign_blocks WHERE channel_id = ? AND stream_id = ?').run(
      channelId,
      streamId,
    );
  }

  /** The catalogue snapshot and when it was last written as a whole. */
  catalogue(): { rows: CatalogueRow[]; writtenAt: number | null } {
    const rows = this.sql(
      `SELECT channel_id, channel_name, slot, stream_id, provider_id, provider_name, stream_hash
       FROM catalogue ORDER BY channel_id, slot`,
    ).all() as Array<{
      channel_id: number;
      channel_name: string;
      slot: number;
      stream_id: number;
      provider_id: number;
      provider_name: string;
      stream_hash: string | null;
    }>;
    const state = this.sql('SELECT written_at FROM catalogue_state WHERE id = 1').get() as
      | { written_at: number }
      | undefined;
    return {
      rows: rows.map((r) => ({
        channelId: r.channel_id,
        channelName: r.channel_name,
        slot: r.slot,
        streamId: r.stream_id,
        providerId: r.provider_id,
        providerName: r.provider_name,
        ...(r.stream_hash !== null && { streamHash: r.stream_hash }),
      })),
      writtenAt: state?.written_at ?? null,
    };
  }

  /**
   * Hard reset for all historical and cached data. The settings table and the
   * worker lock are deliberately left alone: this is the "start measuring
   * again" button, not "reinstall" -- config and the identity of whoever is
   * currently probing are not measurements.
   */
  resetData(): void {
    this.db.transaction(() => {
      this.sql('DELETE FROM probe_cache').run();
      this.sql('DELETE FROM probe_history').run();
      this.sql('DELETE FROM reorder_history').run();
      this.sql('DELETE FROM primary_retention').run();
      this.sql('DELETE FROM runs').run();
      // The lifetime counters are history like the rows they mirror: "start
      // measuring again" starts the counters too, and the seeds on the next
      // boot find empty tables and write zeros.
      this.sql('DELETE FROM lifetime_totals').run();
      // A mark against verdicts that no longer exist is a request that has
      // already been granted, and leaving it would keep waking the worker.
      this.sql('DELETE FROM refresh_marks').run();
      this.sql('DELETE FROM channel_refresh_marks').run();
      this.sql('DELETE FROM catalogue').run();
      this.sql('DELETE FROM catalogue_state').run();
      this.sql('DELETE FROM assign_blocks').run();
      this.sql('DELETE FROM quality_samples').run();
      // Pending soak work is live state, not history: a queue that survived
      // the reset would keep drawing provider slots window after window,
      // probing against a catalogue that no longer exists.
      this.sql('DELETE FROM soak_requests').run();
      this.sql('DELETE FROM provider_observations').run();
      this.sql('DELETE FROM soak_results').run();
      this.sql('DELETE FROM soak_baseline').run();
      this.sql('DELETE FROM soak_baseline_programmes').run();
      this.sql('DELETE FROM soak_follow_ups').run();
      this.sql('DELETE FROM soak_loop_history').run();
      // Keep the publication ledger so the worker can withdraw remote evidence.
      this.sql('DELETE FROM scoped_content_evidence').run();
      this.sql('DELETE FROM playback_reports').run();
      this.sql('DELETE FROM holding_screen_references').run();
      this.sql('DELETE FROM screen_review').run();
      this.sql('DELETE FROM viewer_diagnostic_signals').run();
      // Records of past passes and state derived from them. A reset that kept
      // any of these would leave the UI and the metrics narrating data the
      // reset just disowned.
      this.sql('DELETE FROM stream_legs').run();
      this.sql('DELETE FROM live_playback_snapshot').run();
      this.sql('DELETE FROM rule_checks').run();
      this.sql('DELETE FROM rule_check_misses').run();
      this.sql('DELETE FROM unmatched_since').run();
      this.sql('DELETE FROM teamarr_rules').run();
      this.sql('DELETE FROM teamarr_sync').run();
      this.sql('DELETE FROM teamarr_sync_log').run();
      this.sql('DELETE FROM connect_events').run();
      this.sql('DELETE FROM connect_activity').run();
      this.sql('DELETE FROM connect_delivery_history').run();
      this.sql('DELETE FROM progress').run();
    })();
  }

  /** The configurable half of the database, as one consistent read. */
  exportConfig(): ConfigSnapshot {
    // One transaction so the reads cannot tear across a concurrent worker
    // write: a backup is a snapshot of one moment, not a blend of two.
    return this.db.transaction(() => ({
      settings: this.settings(),
      teamarrRules: this.teamarrRules(),
      assignBlocks: this.allAssignBlocks(),
    }))();
  }

  /**
   * Replace the configurable half of the database from a backup.
   *
   * Replace, not merge: a restore means "make it be what the backup says", and
   * merging would silently keep settings the user believed they had undone.
   * Never touches live state (worker_lock, progress) or history -- those
   * describe this install's runs, not its configuration.
   */
  restoreConfig(snapshot: ConfigSnapshot): void {
    this.db.transaction(() => {
      this.sql('DELETE FROM settings').run();
      this.sql('DELETE FROM teamarr_rules').run();
      this.sql('DELETE FROM assign_blocks').run();

      // A fresh timestamp, not the bundle's. settingsVersion() is
      // MAX(updated_at) and the web's config() caches on it, so the stamp is
      // the signal "these settings are not the ones you are holding" -- which
      // is exactly what a restore is, whatever date the bundle was written on.
      // Writing the bundle's stamp would put that signal in the past.
      const now = Date.now();
      const putSetting = this.sql('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)');
      for (const [key, value] of Object.entries(snapshot.settings)) {
        putSetting.run(key, value, now);
      }

      // uploaded_at kept from the bundle, unlike saveTeamarrRules' "now": the
      // rule-check screen shows this date, and it should stay the date the
      // rules were actually uploaded.
      if (snapshot.teamarrRules) {
        this.sql('INSERT INTO teamarr_rules (id, rules, uploaded_at) VALUES (1, ?, ?)').run(
          JSON.stringify(snapshot.teamarrRules.rules),
          snapshot.teamarrRules.uploadedAt,
        );
      }

      // OR REPLACE, because a bundle is not trusted to be internally
      // consistent: two rows for the same (channel, stream) pass the schema,
      // and a UNIQUE failure here would land after rules.json was already
      // replaced -- the one split-write the route works to avoid.
      const block = this.sql(
        'INSERT OR REPLACE INTO assign_blocks (channel_id, stream_id, blocked_at) VALUES (?, ?, ?)',
      );
      for (const b of snapshot.assignBlocks) {
        block.run(b.channelId, b.streamId, b.blockedAt);
      }
    })();
  }

  /** Remove local assignment state only after an upstream deletion is confirmed. */
  clearDeletedChannelState(channelId: number): void {
    this.db.transaction(() => {
      this.sql('DELETE FROM assign_blocks WHERE channel_id = ?').run(channelId);
      this.sql('DELETE FROM channel_refresh_marks WHERE channel_id = ?').run(channelId);
    })();
  }

  /**
   * Drop cache rows for streams no longer managed, so a stream that was probed
   * and then excluded, unmatched, or removed from every lineup does not linger
   * and drag the freshness numbers past the target forever.
   *
   * `keep` is the set of stream ids the worker still manages -- matched by a
   * rule on a channel whose group is not excluded. A row whose stream is not in
   * that set is orphan work the pacer will never redo. Membership is by stream
   * id only; a row carrying a stale `stream_hash` for a still-managed stream is
   * left for `prune()`'s age-based sweep.
   *
   * An empty `keep` deletes nothing: it means no channel is managed at all
   * (no rules, or every group excluded), which is a state to leave alone rather
   * than a request to wipe the cache.
   */
  pruneOutside(
    keep: Set<number>,
    minFraction = 0.2,
    warn: (message: string) => void = () => {},
  ): number {
    if (keep.size === 0) return 0;
    const totalCount =
      (this.sql('SELECT COUNT(*) as cnt FROM probe_cache').get() as { cnt: number })?.cnt ?? 0;
    // A `keep` set suddenly a fraction of the cache is far more likely to be a
    // rules file that momentarily parsed short, or a truncated channel fetch,
    // than a genuine decision to stop managing 80% of the library. Deleting on
    // that costs hours of re-probing and cannot be undone, so refuse -- loudly,
    // because a silent skip is indistinguishable from a prune that found
    // nothing, and if the reduction *was* deliberate the cache never shrinks
    // and nobody is told why.
    if (totalCount > 50 && keep.size < totalCount * minFraction) {
      warn(
        `skipping cache prune: only ${keep.size} of ${totalCount} cached streams are still ` +
          `managed (under ${Math.round(minFraction * 100)}%). If this reduction is intended, ` +
          `the orphans age out via prune() instead.`,
      );
      return 0;
    }
    const run = this.db.transaction((ids: number[]) => {
      this.db.exec('CREATE TEMP TABLE IF NOT EXISTS _podium_keep (id INTEGER PRIMARY KEY)');
      this.sql('DELETE FROM _podium_keep').run();
      const chunkSize = 2_000;
      for (let offset = 0; offset < ids.length; offset += chunkSize) {
        const chunk = ids.slice(offset, offset + chunkSize);
        this.db
          .prepare(`INSERT INTO _podium_keep (id) VALUES ${chunk.map(() => '(?)').join(',')}`)
          .run(...chunk);
      }
      // A stream's history goes with its verdict. The count stays the cache's
      // alone: it is what the pass logs as orphan cache rows.
      this.sql(
        'DELETE FROM probe_history WHERE stream_id NOT IN (SELECT id FROM _podium_keep)',
      ).run();
      this.sql(
        'DELETE FROM soak_results WHERE stream_id NOT IN (SELECT id FROM _podium_keep)',
      ).run();
      return this.sql(
        'DELETE FROM probe_cache WHERE stream_id NOT IN (SELECT id FROM _podium_keep)',
      ).run().changes;
    });
    return run([...keep]);
  }

  /**
   * Drop cache rows for logins that no longer exist, the per-variant companion
   * to `pruneOutside`.
   *
   * A profile deleted or deactivated in Dispatcharr leaves rows nothing will
   * ever refresh, and the readers that speak per stream -- `verdicts`,
   * `cacheStats` -- fold every row for a stream together. An abandoned row is
   * therefore not merely inert: an alive verdict from a login that is gone
   * keeps the stream reading alive on the pages, and its frozen `probed_at`
   * pins `oldestProbedAt` at that moment until the 30-day sweep. Both are
   * wrong the instant the profile goes.
   *
   * `keep` is every login id the catalogue still carries, variant 0 included
   * where any provider still probes the stored URL. Empty deletes nothing: it
   * means the provider fetch came back with nothing to compare against, which
   * is a state to leave alone rather than a request to wipe the cache.
   */
  pruneVariants(keep: Set<number>): number {
    if (keep.size === 0) return 0;
    const holes = [...keep].map(() => '?').join(',');
    return this.db
      .prepare(`DELETE FROM probe_cache WHERE variant_id NOT IN (${holes})`)
      .run(...keep).changes;
  }
}
