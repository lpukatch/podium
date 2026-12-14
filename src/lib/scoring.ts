/**
 * Stream ranking.
 *
 * Weights mirror the configuration this replaces so that a migrated install
 * produces a familiar ordering: resolution and bitrate dominate, fps and codec
 * break ties.
 */

import { type AudioLanguageEvidence, audioLanguageEvidence } from './audio-language';
import type { PrimaryRetentionConfig } from './primary-retention-config';
import { isInterlaced, type ProbeResult } from './probe';
import type { FailoverConfig } from './provider-failover';
import {
  MAX_RESOLUTIONS,
  type MaxResolution,
  MIN_RESOLUTIONS,
  type MinResolution,
} from './resolution';
import {
  dropsPerHour,
  observedPlaying,
  type StabilityRecord,
  stabilityScore,
  TOLERATED_DROPS_PER_HOUR,
  tooUnstable,
} from './stability';

/** Normalisation ceilings. Anything at or above these scores 1.0 for that term. */
const MAX_HEIGHT = 2160;
const MAX_BITRATE_KBPS = 12_000;
const MAX_FPS = 60;
/**
 * Where `weights.uhdBitrateKbps` takes over from `MAX_BITRATE_KBPS`.
 *
 * The same boundary `tierOfHeight` in quality.ts calls `uhd`, and generous for
 * the same reason: 2160 and 1920-tall letterboxed feeds are both UHD in
 * practice.
 */
const UHD_HEIGHT = 1800;
/**
 * Below this an interlaced stream is reporting coded frames, at or above it
 * fields. 1080i25 and 1080i30 are the only interlaced formats broadcast, so an
 * interlaced stream claiming ~50 or ~60 is quoting its field rate -- there is
 * no interlaced format with 50 whole frames a second. 48 rather than 50 so
 * 59.94 and the 50/1.001 variants land on the right side of it.
 */
const FIELD_RATE_FLOOR = 48;
/** 5.1. Anything wider (7.1) is still a full score rather than a bonus. */
const MAX_AUDIO_CHANNELS = 6;
/** What a good E-AC-3 5.1 track on these providers runs at. */
const MAX_AUDIO_KBPS = 256;

export type HdrPreference = 'none' | 'hlg' | 'pq';

export interface Weights {
  resolution: number;
  bitrate: number;
  fps: number;
  codec: number;
  /**
   * How much surround audio is worth.
   *
   * Small on purpose: at 0.1 against the other four, audio can only decide
   * between streams whose video is already close, which is the case it exists
   * for -- the same channel carried twice, once with 5.1 and once without. It
   * cannot promote a 720p feed over a 1080p one on the strength of a
   * soundtrack.
   *
   * Note that a channel whose 5.1 track only appears during live coverage will
   * score differently either side of the event, and so can change position
   * between passes. That is the measurement being honest about a stream that
   * genuinely changed, and is accepted rather than damped.
   */
  audio: number;
  /**
   * How much the preferred HDR flavour is worth.
   *
   * Small on purpose, for the same reason `audio` is: it exists to separate
   * two HDR variants of the same channel -- HLG and HDR10/PQ from one provider
   * are hevc / yuv420p10le / 3840x2160 alike, and which took slot 0 came down
   * to a few kbps -- and must not promote a lower resolution or a genuinely
   * thin stream. It is a tilt rather than a tiebreak, though: at
   * `NEW_INSTALL_HDR` the preferred flavour still leads with ~1.9 Mbps less UHD
   * HEVC. Inert while `hdrPreference` is `none`, whatever its value.
   *
   * Defaults to 0 so an existing rules file, which cannot mention a term that
   * did not exist when it was written, keeps its exact ordering. New installs
   * are seeded with `NEW_INSTALL_HDR`.
   */
  hdr: number;
  /**
   * Which HDR transfer function to prefer, read from `ProbeResult.colorTransfer`:
   * `hlg` is `arib-std-b67`, `pq` is `smpte2084`. `none` makes the `hdr` term
   * neutral for every stream. See `hdrScore`.
   */
  hdrPreference: HdrPreference;
  preferH265: boolean;
  /**
   * Below this, a stream is treated as dead however healthy its metadata looks.
   *
   * ffprobe happily reports "1080p" for a feed delivering 193kbps, which is
   * unwatchable. Ranking such a stream merely last still leaves it ahead of an
   * honestly-dead one, and it is not a usable fallback -- so it sinks with the
   * dead instead.
   *
   * Deliberately *not* scaled by `hevcBitrateFactor`. This is a health check,
   * not a quality comparison: at 1080p a 300kbps feed is unwatchable whatever
   * encoded it, and letting the factor lower the floor would admit streams the
   * floor exists to reject.
   */
  minBitrateKbps: number;
  /**
   * What one kbps of HEVC is worth in H.264 kbps, for the bitrate term only.
   *
   * The term this fixes: `bitrate` and `codec` are added independently, so the
   * codec bonus is a flat `weights.codec * 0.5` -- 0.05 at the default weights
   * -- while HEVC's advantage is *multiplicative on the bitrate*. Against a
   * perceptually equal pair (h264 9000kbps vs hevc 4500kbps) the bitrate term
   * costs HEVC 0.150 and the codec bonus repays 0.050, so the better-encoded
   * stream loses by 0.100. Measured on a live install: an HEVC 1080p feed at
   * 7038kbps scored 0.6621 against 0.6874 for an H.264 one at 9371kbps, and
   * would have needed 7871kbps merely to tie -- when 5000 should already win.
   *
   * A flat bonus cannot represent a multiplicative gain, so the correction
   * belongs on the bitrate, not beside it -- and once it is there, the `codec`
   * term stops paying for efficiency too. See `score`: above 1.0 the two codecs
   * are level on that term, or the same advantage is counted twice.
   *
   * Defaults to 1.0 -- no correction -- for the same reason `audio` defaults
   * to 0. An existing rules file cannot mention a term that did not exist when
   * it was written, and this one reorders channels: on the install it was
   * measured against, the full seeded configuration moves slot 0 on 10 of 413
   * multi-stream channels, every one of them among the 85 that rank the two
   * codecs against each other. New installs are seeded with
   * `NEW_INSTALL_HEVC_FACTOR`, which is the value we would pick freely.
   */
  hevcBitrateFactor: number;
  /**
   * The bitrate that scores full marks above `UHD_HEIGHT`.
   *
   * `MAX_BITRATE_KBPS` is calibrated for 1080p, and a ceiling that suits 1080p
   * starves four times the pixels: on a live install 18 of 25 2160p streams sat
   * at or above it, so every one scored a flat 1.0 and the bitrate term could
   * not tell a 13Mbps UHD feed from a 20Mbps one. Six channels had two or more
   * streams tied that way, leaving their order to fps and codec alone.
   *
   * Applying `hevcBitrateFactor` makes that worse, since UHD is where HEVC is
   * most common -- which is why the two ship together rather than separately.
   *
   * Defaults to `MAX_BITRATE_KBPS`, which is exactly today's flat behaviour;
   * new installs are seeded with `NEW_INSTALL_UHD_BITRATE_KBPS`.
   */
  uhdBitrateKbps: number;
  /**
   * How much a stream's record of actually holding is worth.
   *
   * The term that answers a failure no probe can see: a feed that measures
   * perfectly for five seconds and then dies every forty. See `stability.ts`
   * for where the evidence comes from and what does and does not count as
   * some.
   *
   * Larger than `audio` or `hdr` on purpose, and for the opposite reason those
   * two are small. They separate streams that are already near-equals; this
   * one has to be able to overturn a genuine quality lead, because the stream
   * it exists to demote is usually the best-looking one on the channel -- that
   * is how it got to slot 0.
   *
   * It only ever subtracts within the measured. A measured stream with nothing
   * against it keeps full marks on the term; a stream the ledger has never
   * seen play gets no term at all -- see the note on unmeasured streams in
   * `stability.ts` -- and once this weight is on, `rank` sinks such a stream
   * below every measured one outright.
   *
   * Defaults to 0 -- inert -- for the reason every term added since the first
   * release does: an existing rules file cannot mention a term that did not
   * exist when it was written, and an upgrade must not reshuffle channels
   * nobody asked to change. New installs are seeded with
   * `NEW_INSTALL_STABILITY`.
   */
  stability: number;
  /**
   * Drops an hour above which a stream is not fit to lead a channel.
   *
   * The health check beside the weight, in the relation `minBitrateKbps` has to
   * the `bitrate` term. The weight expresses a preference among streams worth
   * ranking; this says a stream has proved itself unwatchable and must not be
   * served first whatever its picture measures. A stream over the line sinks
   * below every stream that has not, keeps its score, and stays ahead of the
   * ones that are actually broken -- the same treatment `minResolution` gets,
   * and for the same reason: it is a preference about what leads, not a
   * verdict that the stream is dead.
   *
   * Needs the same evidence floor the weight does, so a single incident can
   * never trip it. 0 disables it, which is the default.
   */
  maxDropsPerHour: number;
  /**
   * The smallest picture a stream may carry and still be offered.
   *
   * Never read from the rules file's `ordering` block: it is resolved per
   * channel, from the channel's rule or else its group's policy, and laid onto
   * the pass's weights by `withResolutionFloor`. Absent means no floor, which
   * is every channel nobody has set one on.
   *
   * Unlike `minBitrateKbps` this is a preference, not a health check. A 720p
   * feed plays; it is just not what this channel should lead with. So a stream
   * below it sinks with the unusable ones and is never auto-assigned, but keeps
   * its score and ranks ahead of every stream that is actually broken -- see
   * `isHealthy`. A channel where nothing clears the floor therefore keeps its
   * quality order rather than collapsing to stream id.
   */
  minResolution?: MinResolution;
  /**
   * The largest picture a stream may carry and still be offered.
   *
   * The floor's mirror, resolved the same way -- per channel, from the
   * channel's rule or else its group's policy, laid onto the pass's weights by
   * `withResolutionCeiling`. Absent means no cap, which is every channel
   * nobody has set one on.
   *
   * The reason to want one: a provider that carries the same channel in 1080p
   * and 4K presents both as equals, and everything else in this file will
   * prefer the 4K one -- more lines, more bitrate. An operator capping a
   * channel at 1080p is saying their client, their bandwidth or their eyes
   * stop there, and would otherwise be maintaining aliases purely to keep the
   * 4K feed out.
   *
   * A preference like the floor, not a health check: a stream over it sinks
   * with the unusable ones and is never auto-assigned, but keeps its score
   * and ranks ahead of every stream that is actually broken.
   */
  maxResolution?: MaxResolution;
}

export const DEFAULT_WEIGHTS: Weights = {
  resolution: 0.35,
  bitrate: 0.4,
  fps: 0.15,
  codec: 0.1,
  // Zero here is not an opinion about audio -- it is what a rules file that
  // predates the term means. Ranking is the one thing an operator notices
  // changing under them, so an upgrade must not reshuffle channels that were
  // never asked to change. New installs are seeded with `NEW_INSTALL_AUDIO`
  // instead (see EMPTY_RULES_DOC), which is the value we would pick freely.
  audio: 0,
  // Inert together: a zero weight, and a preference that scores every stream
  // the same anyway. Both exist so an upgrade cannot reshuffle anything.
  hdr: 0,
  hdrPreference: 'none',
  // Inert for the same reason, and doubly so: at weight 0 the term contributes
  // nothing, and at `maxDropsPerHour` 0 the health check never fires. An
  // install upgrading into the ledger collects evidence without acting on it
  // until somebody says to.
  stability: 0,
  maxDropsPerHour: 0,
  preferH265: true,
  minBitrateKbps: 500,
  // Both inert: 1.0 applies no codec correction, and a UHD ceiling equal to
  // MAX_BITRATE_KBPS is the flat ceiling every install has had until now.
  hevcBitrateFactor: 1,
  uhdBitrateKbps: MAX_BITRATE_KBPS,
};

/**
 * The audio weight a fresh install starts with, written into its rules file
 * rather than defaulted here so that upgrading never changes an existing order.
 * Also what "Reset to defaults" restores, since it is what podium ships today.
 */
export const NEW_INSTALL_AUDIO = 0.1;

/**
 * The stability weight a fresh install starts with.
 *
 * Sized by measuring it, against the H.264 1080p / 5.3 Mbps feed the whole
 * ledger was written for. At 0.15 on the default set, scoring that stream four
 * ways:
 *
 *     clean                      0.5449
 *     two drops in six hours     0.5123   (-0.033)
 *     two drops in 110 seconds   0.4165   (-0.128)
 *     never observed             0.4767   no term at all -- see below
 *
 * and the streams it then has to place against:
 *
 *     clean 1080p at 2 Mbps      0.4493   beats the flapping 5.3 Mbps feed
 *     clean 720p  at 3 Mbps      0.4275   beats it
 *     clean 480p  at 1.2 Mbps    0.3415   does not
 *
 * which is the shape to want. A demonstrably flapping stream loses slot 0 to
 * any comparable stream that holds -- including one carrying barely a third of
 * the bitrate -- without falling below a genuinely poor feed it would still be
 * better than between drops. The occasional dropper gives up 0.033 and moves
 * nowhere, which is the other half: an evening with a hiccup in it must not
 * reshuffle a channel.
 *
 * The never-observed row is the one no weight can argue with: an unmeasured
 * 4K feed outscores every stream in this table (0.8750) on its remaining
 * terms, and no value here punishes that, because the term excludes the
 * unmeasured rather than scoring them. That is why `rank`'s unmeasured sink
 * is keyed to this weight being on -- sinking never-observed streams below
 * every measured one whatever their scores -- and why `planSoaks` takes
 * never-observed streams first: the only way out of that bucket is to be
 * measured.
 *
 * `maxDropsPerHour` is deliberately *not* seeded alongside it. The weight
 * degrades gracefully and shows its work in the score column; the health check
 * is a cliff, and a cliff belongs to an operator who has looked at their own
 * ledger and chosen where to put it.
 */
export const NEW_INSTALL_STABILITY = 0.15;

/**
 * The HDR weight a fresh install starts with. Half of `audio`, for choosing
 * between two HDR variants whose video is close -- and at this weight "close"
 * is ~1.9 Mbps on a 15 Mbps UHD HEVC pair (pinned in hdr-preference.test.ts).
 * Seeded with `hdrPreference` left at `none`,
 * so it does nothing until an operator picks a flavour.
 */
export const NEW_INSTALL_HDR = 0.05;

/**
 * HEVC's bitrate equivalence for a fresh install.
 *
 * 1.6 rather than the 2.0 the codec's headline BD-rate figure would suggest.
 * That figure is measured on encoder comparisons at fixed quality; what these
 * providers actually ship is a transcode whose HEVC ladder is not tuned as hard
 * as the marketing case, and overstating the factor promotes thin HEVC feeds
 * over healthy H.264 ones. Swept against a live install, over the 85 channels
 * that carry both codecs: HEVC takes slot 0 on 24 of them at 1.0, 25 at 1.3, 32
 * at 1.6 and 47 at 2.0 -- and the jump to 2.0 is where feeds start winning at
 * half the effective bitrate of what they displace. Seeded rather than
 * defaulted for the reason in `Weights`.
 */
export const NEW_INSTALL_HEVC_FACTOR = 1.6;

/**
 * The UHD bitrate ceiling for a fresh install: twice `MAX_BITRATE_KBPS`.
 *
 * Chosen to stop the saturation rather than to model UHD exactly -- at 24000
 * the live install's saturated streams fall from 23 to 20 and its 2160p score
 * ties from 11 to 9, while the 1080p population, which is 60% of every stream
 * measured, is untouched. A per-resolution reference table was tried first and
 * was worse in both directions: it saturated 606 of 2405 streams and tripled
 * the ties, because a 1080p reference low enough to matter clamps every healthy
 * 1080p feed to 1.0 and stops discriminating exactly where the streams are.
 */
export const NEW_INSTALL_UHD_BITRATE_KBPS = 24_000;

/**
 * The frames a second a viewer actually sees.
 *
 * ffprobe reports an interlaced stream's rate two different ways depending on
 * how the encoder coded it: as whole frames (1080i25 -> 25) or as fields
 * (1080i25 -> 50). The second reading is why a provider's 25fps interlaced feed
 * can present as 50fps and, on a healthy bitrate, outrank a genuine 50p stream
 * -- it wins the fps term on a number that describes half-pictures.
 *
 * Halving it is safe because no interlaced format carries 50 whole frames a
 * second: at or above `FIELD_RATE_FLOOR`, an interlaced stream is quoting
 * fields, so the true frame rate is half. Progressive streams, and interlaced
 * ones already reporting coded frames, pass through untouched -- and so does
 * anything whose `field_order` ffprobe could not determine, since `isInterlaced`
 * only counts an explicit answer.
 */
export function frameRate(result: Pick<ProbeResult, 'fps' | 'fieldOrder'>): number {
  if (!result.fps) return 0;
  if (!isInterlaced(result) || result.fps < FIELD_RATE_FLOOR) return result.fps;
  return result.fps / 2;
}

/**
 * A stream's bitrate in the units the bitrate term is normalised in.
 *
 * H.264 is the reference codec, so it and everything else pass through
 * unchanged: the factor describes HEVC's efficiency specifically, and applying
 * a guessed one to, say, mpeg2video would invent an advantage nobody measured.
 */
export function effectiveBitrateKbps(result: ProbeResult, weights: Weights): number {
  const codec = (result.videoCodec || '').toLowerCase();
  const hevc = codec === 'hevc' || codec === 'h265';
  return result.bitrateKbps * (hevc ? weights.hevcBitrateFactor : 1);
}

/**
 * True when a stream actually plays: alive, not a black screen, and not under
 * the bitrate floor.
 *
 * Split from `isUsable` because the resolution floor is a different kind of
 * question. A stream failing this is broken and scores 0; one that passes it
 * but falls short of a channel's resolution floor is merely not wanted first.
 */
export function isHealthy(
  result: ProbeResult,
  weights: Weights = DEFAULT_WEIGHTS,
  audioOnly = false,
): boolean {
  return playbackProblem(result, weights, audioOnly) === null;
}

type PlaybackProblem = 'dead' | 'black' | 'bitrate-floor' | 'no-audio';

function playbackProblem(
  result: ProbeResult,
  weights: Weights,
  audioOnly: boolean,
): PlaybackProblem | null {
  if (!result.alive) return 'dead';
  // A slate is not a fallback. Alive, correctly sized, healthy bitrate -- and
  // showing nothing.
  if (result.black) return 'black';
  // For audio-only streams (or streams with no video codec/height), video bitrate floor (e.g. 500kbps) does not apply.
  if (audioOnly || (!result.videoCodec && !result.height)) {
    return result.audioBitrateKbps > 0 || result.bitrateKbps > 0 || result.audioChannels > 0
      ? null
      : 'no-audio';
  }
  return belowBitrateFloor(result, weights) ? 'bitrate-floor' : null;
}

/**
 * True when a stream measured under `weights.minBitrateKbps`: the bitrate half
 * of `isHealthy`, exported so a reader that shows the verdict cannot disagree
 * with the check that applies it.
 *
 * False whenever the floor has nothing to judge: a floor of 0 (turned off), a
 * bitrate of 0 (never measured, not "delivers nothing"), and a stream with no
 * picture or on an audio-only channel, where a video floor does not apply.
 */
export function belowBitrateFloor(
  result: ProbeResult,
  weights: Weights = DEFAULT_WEIGHTS,
  audioOnly = false,
): boolean {
  if (audioOnly || (!result.videoCodec && !result.height)) return false;
  if (weights.minBitrateKbps <= 0 || result.bitrateKbps <= 0) return false;
  return result.bitrateKbps < weights.minBitrateKbps;
}

/**
 * Whether a stream's picture clears `weights.minResolution`.
 *
 * A stream with no picture at all does not clear a picture floor. Reading that
 * the other way -- "it never mentioned a resolution, so let it through" -- lets
 * the stream that told us the least beat every stream that admitted to being
 * merely 720p, and with auto-assign on it is how a video-less radio feed gets
 * *added* to an HD channel. The floor is an explicit instruction about what a
 * viewer is served, so an absent picture fails it.
 *
 * Failing is survivable, which is what makes this the safe direction: the
 * stream keeps its score, stays ahead of everything actually broken, and the
 * short unknown-bitrate TTL re-probes it into its true position.
 *
 * An audio-only channel has no picture to judge and is exempt outright.
 */
export function meetsResolutionFloor(
  result: ProbeResult,
  weights: Weights = DEFAULT_WEIGHTS,
  audioOnly = false,
): boolean {
  const floor = weights.minResolution ? MIN_RESOLUTIONS[weights.minResolution] : undefined;
  if (!floor || audioOnly) return true;
  return (result.height || 0) >= floor.height || (result.width || 0) >= floor.width;
}

/**
 * Whether a stream's picture sits under `weights.maxResolution`.
 *
 * The floor's mirror, including the anamorphic tolerance: over the cap only
 * when *both* dimensions are, so a 2.39:1 letterbox at 1920x800 does not
 * breach a 1080p cap while a 2560x1440 breaches it both ways. A stream with
 * no picture at all is under every cap -- the floor asks "at least", where
 * absence fails it; the cap asks "at most", where absence is trivially true.
 *
 * Over the cap is survivable in the same way under the floor is: the stream
 * keeps its score and stays ahead of everything actually broken.
 *
 * An audio-only channel has no picture to judge and is exempt outright.
 */
export function meetsResolutionCeiling(
  result: ProbeResult,
  weights: Weights = DEFAULT_WEIGHTS,
  audioOnly = false,
): boolean {
  const ceiling = weights.maxResolution ? MAX_RESOLUTIONS[weights.maxResolution] : undefined;
  if (!ceiling || audioOnly) return true;
  return (result.height || 0) <= ceiling.height || (result.width || 0) <= ceiling.width;
}

/**
 * True when a stream is worth offering: healthy, clearing the channel's
 * resolution floor if it has one, and under its ceiling. What ranking sinks on
 * and auto-assign admits.
 */
export function isUsable(
  result: ProbeResult,
  weights: Weights = DEFAULT_WEIGHTS,
  audioOnly = false,
): boolean {
  return (
    isHealthy(result, weights, audioOnly) &&
    meetsResolutionFloor(result, weights, audioOnly) &&
    meetsResolutionCeiling(result, weights, audioOnly)
  );
}

/**
 * True when the probe came back alive without ever resolving a bitrate.
 *
 * Not the same as a slow stream: live TS/HLS rarely declares `bit_rate`, so the
 * number comes from the ffmpeg sample, and a 0 means that sample never landed
 * (disabled, timed out, or empty). The stream might be the best on its channel
 * or the worst -- we simply did not measure it.
 */
export function bitrateUnknown(result: ProbeResult): boolean {
  return result.bitrateKbps <= 0;
}

/**
 * How good the audio is, in [0, 1].
 *
 * Channel count leads because it is the difference a listener actually hears,
 * and the track's declared bitrate separates streams that tie on it -- a 5.1
 * feed at 128kbps is not the equal of one at 256. A stream carrying no audio
 * at all scores 0: ffprobe lists every track a stream has, so nothing found
 * means nothing there.
 */
export function audioScore(result: ProbeResult): number {
  const channels = Math.min((result.audioChannels || 0) / MAX_AUDIO_CHANNELS, 1);
  if (channels <= 0) return 0;
  const bitrate = Math.min((result.audioBitrateKbps || 0) / MAX_AUDIO_KBPS, 1);
  return channels * 0.75 + bitrate * 0.25;
}

/** ffprobe's `color_transfer` names for the two HDR flavours an operator can prefer. */
const HDR_TRANSFER: Record<Exclude<HdrPreference, 'none'>, string> = {
  hlg: 'arib-std-b67',
  pq: 'smpte2084',
};

/**
 * The stream's HDR flavour as a small ordinal: `0` SDR, `1` HLG, `2` PQ, and
 * `null` when ffprobe did not say.
 *
 * `color_transfer` already carries this, but as a string, and Teamarr's
 * `stats_metric` rules cast whatever they read to a float. A string fails
 * that cast, so every comparator fails and `is_unknown` fires on "bt709" as
 * readily as on a missing value. This is the same three-way reading as
 * `hdrScore` -- built from the same names, so the two cannot disagree -- in a
 * shape a threshold can use: `>= 1` is any HDR, `== 1` HLG, `== 2` PQ.
 *
 * Unknown stays `null` rather than a sentinel. A live TS that never declared
 * a transfer is not SDR, and a `-1` would let a `>= 0` rule match streams
 * nobody knows anything about; `null` is what `is_unknown` exists for.
 *
 * Two collisions are deliberate. `0` is every declared transfer that is not
 * one of the two, so `bt709` and an unrecognised `smpte428` read the same:
 * for ordering the only question is whether the stream is HDR. And Dolby
 * Vision profile 5 lands on `null` beside an undescribed stream, because it
 * carries its colour in its own RPU rather than the VUI fields ffprobe reads.
 */
export function hdrFormat(result: Pick<ProbeResult, 'colorTransfer'>): 0 | 1 | 2 | null {
  const transfer = (result.colorTransfer ?? '').toLowerCase();
  if (!transfer) return null;
  if (transfer === HDR_TRANSFER.hlg) return 1;
  if (transfer === HDR_TRANSFER.pq) return 2;
  return 0;
}

/**
 * How well the stream's HDR flavour matches the preference, in [0, 1].
 *
 * Three answers, not two. The preferred flavour scores 1 and the other HDR
 * flavour 0, which is the whole job. Everything else -- SDR, a live TS that
 * never declared a transfer, a verdict cached before `colorTransfer` existed
 * -- sits at 0.5: not knowing is neither the thing asked for nor the thing
 * asked against. SDR is not left untouched by that, though: sitting halfway,
 * it overtakes the flavour that was not picked when the two are close. With
 * no preference every stream scores 0.5, so
 * the term cancels out of the ranking whatever its weight.
 */
export function hdrScore(result: Pick<ProbeResult, 'colorTransfer'>, weights: Weights): number {
  if (weights.hdrPreference === 'none') return 0.5;
  const transfer = (result.colorTransfer ?? '').toLowerCase();
  if (!transfer) return 0.5;
  if (transfer === HDR_TRANSFER[weights.hdrPreference]) return 1;
  const other = weights.hdrPreference === 'hlg' ? HDR_TRANSFER.pq : HDR_TRANSFER.hlg;
  return transfer === other ? 0 : 0.5;
}

/**
 * Score a probe result in [0, 1]. A dead, black or sub-bitrate stream always
 * scores 0. One below a resolution floor keeps its score, so the streams that
 * sank for that reason alone are still ordered among themselves.
 */
export function score(
  result: ProbeResult,
  weights: Weights = DEFAULT_WEIGHTS,
  audioOnly = false,
  stability?: StabilityRecord,
): number {
  if (!isHealthy(result, weights, audioOnly)) return 0;

  if (audioOnly || (!result.videoCodec && !result.height)) {
    const channels = Math.min((result.audioChannels || 2) / MAX_AUDIO_CHANNELS, 1);
    const rate = Math.min(
      (result.audioBitrateKbps || result.bitrateKbps || 128) / MAX_AUDIO_KBPS,
      1,
    );
    const sampleRate = Math.min((result.audioSampleRate || 44100) / 48000, 1);
    let codec = 0.5;
    const ac = (result.audioCodec || '').toLowerCase();
    if (ac === 'flac' || ac === 'alac') codec = 1.0;
    else if (ac === 'eac3' || ac === 'ac3' || ac === 'aac') codec = 0.8;
    else if (ac === 'mp3') codec = 0.6;
    const quality = channels * 0.4 + rate * 0.4 + sampleRate * 0.1 + codec * 0.1;
    // The stability term applies to a radio feed exactly as it does to video --
    // a stream that dies every forty seconds is unlistenable too. It used to
    // be missing from this branch, so soaking audio channels gathered evidence
    // the ranking then ignored. The four audio terms above sum to 1, so this
    // is normalised the same way the video branch is: at weight 0 the result
    // is unchanged to the last digit, which is what keeps an upgrade still.
    // A feed nobody has ever heard gets no term -- the video branch below
    // explains why the weight zeroes rather than the score.
    const observed = observedPlaying(stability);
    const w = observed ? Math.max(0, weights.stability) : 0;
    const total = (quality + (observed ? stabilityScore(stability) * w : 0)) / (1 + w);
    return Math.round(total * 10_000) / 10_000;
  }

  const resolution = result.height ? Math.min(result.height / MAX_HEIGHT, 1) : 0;
  // The ceiling follows the picture, not the stream: a UHD feed is judged
  // against what UHD costs. See `Weights.uhdBitrateKbps`.
  const ceiling = result.height >= UHD_HEIGHT ? weights.uhdBitrateKbps : MAX_BITRATE_KBPS;
  const bitrate =
    result.bitrateKbps && ceiling > 0
      ? Math.min(effectiveBitrateKbps(result, weights) / ceiling, 1)
      : 0;
  const rate = frameRate(result);
  const fps = rate ? Math.min(rate / MAX_FPS, 1) : 0;

  let codec = 0;
  const name = (result.videoCodec || '').toLowerCase();
  const isHevc = name === 'hevc' || name === 'h265';
  const isH264 = name === 'h264' || name === 'avc';
  if (isHevc || isH264) {
    // Once `hevcBitrateFactor` prices HEVC's efficiency into the bitrate term,
    // paying for it again here counts it twice -- and the second payment is a
    // flat bonus that does not know how big the first one was, so it overturns
    // real bitrate deficits. Measured on a live install at the seeded factor:
    // 20 of the 25 channels that changed hands did so on this bonus *despite*
    // the HEVC stream having the lower effective bitrate, one of them at
    // 4594kbps against 7847. Above 1.0 the two codecs are therefore level here
    // and the bitrate term alone separates them, which is the whole point of
    // moving the correction onto it. `codec` still earns its weight: it is what
    // sinks mpeg2video and anything else that is neither.
    codec = weights.hevcBitrateFactor > 1 ? 1 : isHevc === weights.preferH265 ? 1 : 0.5;
  } else if (name) codec = 0.25;

  // Divided by the weights rather than assumed to sum to 1.
  //
  // The four original weights do sum to 1, so this changes nothing for a
  // default install -- but adding a fifth term to a set that already totals 1
  // would otherwise push every score up and clamp the good ones together at
  // 1.0, which is where a ranking loses the ability to tell them apart. An
  // install that had already tuned its weights to some other total keeps its
  // order too: dividing by a constant cannot reorder anything.
  //
  // The stability weight drops out entirely for a stream the ledger has never
  // seen play -- not zero marks, which would read absence as the worst
  // record, and not full marks, which would read it as the best. Dropped from
  // the numerator and the normaliser both, an unmeasured stream's score is
  // the weighted mean of the terms that were measured. At weight 0 this is
  // bit-identical to before: the term was inert either way.
  const observed = observedPlaying(stability);
  const stabilityWeight = observed ? weights.stability : 0;
  const sum =
    weights.resolution +
    weights.bitrate +
    weights.fps +
    weights.codec +
    weights.audio +
    weights.hdr +
    stabilityWeight;
  if (sum <= 0) return 0;

  const total =
    (resolution * weights.resolution +
      bitrate * weights.bitrate +
      fps * weights.fps +
      codec * weights.codec +
      audioScore(result) * weights.audio +
      hdrScore(result, weights) * weights.hdr +
      // The same `observedPlaying` the weight asked, so the record is known
      // to exist here -- `stabilityScore` takes a record, not a maybe, and
      // that is deliberate: see its note on absent records.
      (observed ? stabilityScore(stability) * stabilityWeight : 0)) /
    sum;

  return Math.round(Math.min(total, 1) * 10_000) / 10_000;
}

export interface RankEntry {
  streamId: number;
  stepOrder: number;
  providerId: number;
  result: ProbeResult;
  /**
   * What the passive ledger has on this stream, when anything.
   *
   * Optional because most streams have none: nobody has watched them, and
   * absence is the "never observed playing" state -- no stability term in the
   * score, and a sink below the measured once the stability weight is on.
   * Supplied by the caller from `Store.stabilityRecords` so that ranking
   * stays a pure function of what it is handed.
   */
  stability?: StabilityRecord;
  /** Timestamp of the verdict used here. Only worker probes can advance a streak. */
  measurement?: { at: number; fresh: boolean };
}

/** How the comparator chooses between two equally-usable streams. */
export type OrderingMode = 'quality' | 'provider' | 'alias';

/**
 * Resolved ranking strategy. Built once per pass from the rules `ordering`
 * block plus the live provider list by `resolveOrdering` (see ordering.ts).
 */
export interface RankStrategy {
  mode: OrderingMode;
  weights: Weights;
  /**
   * `providerId -> preferred tier` (0 = most preferred). Providers absent from
   * the map sort last, at `MAX_SAFE_INTEGER`. Only consulted in `provider` mode.
   */
  providerRank: Map<number, number>;
  /** Canonical base language from the channel group's policy. */
  preferredAudioLanguage?: string;
  failover?: FailoverConfig;
  primaryRetention?: PrimaryRetentionConfig;
}

/** A match can make up at most 0.05 on the 0–1 quality scale. */
const AUDIO_LANGUAGE_BONUS = 500; // Score units of 0.0001.

/** Quality-first, default weights, no provider preference. */
export const DEFAULT_STRATEGY: RankStrategy = {
  mode: 'quality',
  weights: DEFAULT_WEIGHTS,
  providerRank: new Map(),
};

export type RankingReason =
  | 'eligibility'
  | 'playback'
  | 'drop-rate'
  | 'alias-order'
  | 'provider-order'
  | 'measured-bitrate'
  | 'observed-playback'
  | 'preferred-language'
  | 'quality-score'
  | 'stream-id'
  | 'tie';

interface RankingCandidate {
  streamId: number;
  providerId: number;
  providerTier: number | null;
  stepOrder: number;
  qualityScore: number;
  languageBonus: number;
  languageEvidence: AudioLanguageEvidence | null;
  usable: boolean;
  playbackProblem: PlaybackProblem | null;
  belowResolution: boolean;
  overResolution: boolean;
  width: number;
  height: number;
  bitrateKbps: number | null;
  observedPlayback: boolean;
  dropsPerHour: number | null;
  unstable: boolean;
  /** Failover uses the stability ledger's default limit if ranking has no limit. */
  failoverUnstable?: boolean;
}

export interface RankingDecision {
  policy: {
    mode: OrderingMode;
    minBitrateKbps: number;
    minResolution: MinResolution | null;
    maxResolution: MaxResolution | null;
    maxDropsPerHour: number;
    stabilityWeight: number;
    preferredAudioLanguage: string | null;
  };
  /** Best first. Each reason compares this candidate with the named position. */
  candidates: (RankingCandidate & {
    againstPrevious: RankingReason | null;
    againstFirst: RankingReason | null;
  })[];
}

function rankingCandidates(entries: RankEntry[], strategy: RankStrategy, audioOnly: boolean) {
  const { weights, mode, providerRank, preferredAudioLanguage } = strategy;
  const candidates: RankingCandidate[] = entries.map((entry) => {
    const { result, stability } = entry;
    const problem = playbackProblem(result, weights, audioOnly);
    const belowResolution = !meetsResolutionFloor(result, weights, audioOnly);
    const overResolution = !meetsResolutionCeiling(result, weights, audioOnly);
    const usable = problem === null && !belowResolution && !overResolution;
    const unstable = tooUnstable(stability, weights.maxDropsPerHour);
    const observed = observedPlaying(stability);
    const languageEvidence = preferredAudioLanguage
      ? audioLanguageEvidence(result, preferredAudioLanguage)
      : null;
    return {
      streamId: entry.streamId,
      providerId: entry.providerId,
      providerTier: mode === 'provider' ? (providerRank.get(entry.providerId) ?? null) : null,
      stepOrder: entry.stepOrder,
      qualityScore: score(result, weights, audioOnly, stability),
      languageBonus:
        usable && !unstable && languageEvidence?.status === 'match'
          ? AUDIO_LANGUAGE_BONUS / 10_000
          : 0,
      languageEvidence,
      usable,
      playbackProblem: problem,
      belowResolution,
      overResolution,
      width: result.width,
      height: result.height,
      bitrateKbps: bitrateUnknown(result) ? null : result.bitrateKbps,
      observedPlayback: observed,
      dropsPerHour: observed ? dropsPerHour(stability) : null,
      unstable,
      ...(strategy.failover?.slots
        ? {
            failoverUnstable: tooUnstable(
              stability,
              weights.maxDropsPerHour > 0 ? weights.maxDropsPerHour : TOLERATED_DROPS_PER_HOUR,
            ),
          }
        : {}),
    };
  });
  return candidates.sort((a, b) => compareCandidates(a, b, strategy)[0]);
}

/** Negative puts a first. The same result drives both sorting and explanations. */
function compareCandidates(
  a: RankingCandidate,
  b: RankingCandidate,
  strategy: RankStrategy,
): [difference: number, reason: RankingReason] {
  if (a.usable !== b.usable) return [a.usable ? -1 : 1, 'eligibility'];
  const playback = Number(a.playbackProblem !== null) - Number(b.playbackProblem !== null);
  if (playback !== 0) return [playback, 'playback'];

  // A measured failure outranks explicit preference. Missing evidence below
  // does not: provider and alias policy still lead among equally stable feeds.
  if (a.unstable !== b.unstable) return [a.unstable ? 1 : -1, 'drop-rate'];
  if (strategy.mode === 'alias' && a.stepOrder !== b.stepOrder) {
    return [a.stepOrder - b.stepOrder, 'alias-order'];
  }
  if (strategy.mode === 'provider') {
    const tier =
      (a.providerTier ?? Number.MAX_SAFE_INTEGER) - (b.providerTier ?? Number.MAX_SAFE_INTEGER);
    if (tier !== 0) return [tier, 'provider-order'];
  }

  if ((a.bitrateKbps === null) !== (b.bitrateKbps === null)) {
    return [a.bitrateKbps === null ? 1 : -1, 'measured-bitrate'];
  }
  if (strategy.weights.stability > 0 && a.observedPlayback !== b.observedPlayback) {
    return [a.observedPlayback ? -1 : 1, 'observed-playback'];
  }

  const quality = b.qualityScore - a.qualityScore;
  const language = b.languageBonus - a.languageBonus;
  if (language !== 0) {
    const adjusted =
      Math.round(b.qualityScore * 10_000) -
      Math.round(a.qualityScore * 10_000) +
      Math.round(language * 10_000);
    // A bonus is decisive only if it breaks a tie or changes who wins.
    if (adjusted !== 0 && Math.sign(adjusted) !== Math.sign(quality)) {
      return [adjusted, 'preferred-language'];
    }
  }
  if (quality !== 0) return [quality, 'quality-score'];
  const id = a.streamId - b.streamId;
  return [id, id !== 0 ? 'stream-id' : 'tie'];
}

export function rankingPreference(
  winner: RankingDecision['candidates'][number],
  other: RankingDecision['candidates'][number],
  strategy: RankStrategy,
): RankingReason {
  return compareCandidates(winner, other, strategy)[1];
}

/** A serializable snapshot of what ranked, why, and under which policy. */
export function explainRanking(
  entries: RankEntry[],
  strategy: RankStrategy = DEFAULT_STRATEGY,
  audioOnly = false,
): RankingDecision {
  const { mode, weights, preferredAudioLanguage } = strategy;
  const candidates = rankingCandidates(entries, strategy, audioOnly);
  return {
    policy: {
      mode,
      minBitrateKbps: weights.minBitrateKbps,
      minResolution: weights.minResolution ?? null,
      maxResolution: weights.maxResolution ?? null,
      maxDropsPerHour: weights.maxDropsPerHour,
      stabilityWeight: weights.stability,
      preferredAudioLanguage: preferredAudioLanguage ?? null,
    },
    candidates: candidates.map((candidate, i) => {
      const previous = candidates[i - 1];
      const first = candidates[0];
      const againstPrevious = previous ? compareCandidates(previous, candidate, strategy)[1] : null;
      return {
        ...candidate,
        againstPrevious,
        againstFirst:
          previous && first && previous !== first
            ? compareCandidates(first, candidate, strategy)[1]
            : againstPrevious,
      };
    }),
  };
}

/**
 * Order stream ids best-first.
 *
 * Unusable streams always sink regardless of mode -- dead, black, under the
 * bitrate floor, or under the channel's resolution floor -- and among them a
 * stream that only misses the resolution floor goes ahead of one that does not
 * play at all. The mode then picks the primary key, streams whose bitrate was
 * never measured sink within it, and so -- once the stability weight is on --
 * do streams the ledger has never seen play. Quality score breaks ties after
 * that, with a small bonus for the preferred language on a usable, stable
 * feed. A stable stream-id sort is the last resort:
 *
 * - `quality` (default): score, then streamId.
 * - `provider`: preferred providers first (by `providerRank`), then score
 *   within each tier.
 * - `alias`: the regex/alias step order leads -- for an operator who curated it
 *   deliberately -- with score breaking ties within a step.
 */
export function rank(
  entries: RankEntry[],
  strategy: RankStrategy = DEFAULT_STRATEGY,
  audioOnly = false,
): number[] {
  return rankingCandidates(entries, strategy, audioOnly).map((entry) => entry.streamId);
}
