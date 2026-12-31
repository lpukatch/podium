/**
 * Lightweight audio fingerprinting and cross-stream consensus analysis.
 *
 * Compares concurrently requested audio samples. Agreement is evidence
 * of matching audio, not proof of a particular broadcast source.
 * Audio is decoded as mono 8 kHz PCM; at most four feeds are sampled.
 *
 * Two feeds of one broadcast are rarely in step. ffmpeg starts an HLS stream
 * three segments from the end of its playlist, so a feed cut in 10 s segments
 * is read 20 to 30 s behind its live edge against 8 to 12 s for one cut in
 * 4 s, before any transcode chain. The
 * alignment therefore searches the whole lag range the captures can share,
 * and a longer range needs a longer capture. It also needs the captures to
 * overlap in wall-clock time: two feeds sampled one after the other share
 * no audio, so a provider with one spare connection compares sequentially
 * and those pairs say so rather than scoring zero. Local ad breaks are
 * tolerated by scoring the shared audio in slices, and repetitive audio --
 * where several lags score as well as the true one -- is reported with its
 * lag withheld instead of a wrong number.
 */

import { type ChildProcess, spawn } from 'child_process';
import { type FeedPlaylist, hashFeedSegment, inspectFeedPlaylist } from './feed-playlist';
import { protocolArgs, rejectUrl, trackChild, userAgentArgs } from './probe';
import { laneKey, type ProbeJob, runLanes } from './scheduler';

interface FrameFeature {
  /** Root-mean-square energy of the frame. */
  rms: number;
  /** Zero-crossing rate (frequency / spectral density indicator). */
  zcr: number;
  /** High-frequency energy flux (first-order difference energy). */
  flux: number;
}

export interface AudioFingerprint {
  frames: FrameFeature[];
  durationSeconds: number;
  sampleCount: number;
}

export interface ComparisonResult {
  /**
   * The score a match is judged on. With fewer than two slices of shared
   * audio it is the correlation over the whole overlap; from two slices on it
   * is the mean of the better half of them, so a local ad break on one feed
   * cannot hide the agreement around it.
   */
  similarity: number;
  /**
   * Seconds A reaches the shared audio before B: positive means A is ahead.
   * Corrected for captures that did not start together by the caller.
   */
  offsetSeconds: number;
  matched: boolean;
  /** Audio the two captures share at the chosen offset. */
  overlapSeconds: number;
  /** Slices of the shared audio, and how many of them correlate at the threshold. */
  slices: { total: number; agreeing: number };
  /** The best score more than a second away from the chosen offset. */
  runnerUp: number;
  /** Nothing to compare: the captures share too little audio anywhere in the lag range. */
  reason?: 'overlap';
  /**
   * The audio repeats, so other lags score as well as the chosen one and
   * `offsetSeconds` would be a guess. The pair still matches.
   */
  uncertain?: 'repetitive';
}

export interface StreamConsensusInput {
  streamId: number;
  name?: string;
  fingerprint?: AudioFingerprint | null;
  error?: string;
  /** When this feed's capture began, in milliseconds since the epoch. */
  startedAt?: number;
}

export interface ConsensusReport {
  /**
   * `confirmed`: every sampled feed agreed with no extraction failures.
   * `divergent`: a majority cluster with at least one feed clearly outside it.
   * `partial`: a unique agreeing clique that is not a majority (two of four,
   * say) -- the agreement is real, the remaining feeds are just unverified.
   * `inconclusive`: nothing verifiable was learned.
   * `metadata`: playlist or segment evidence was reported without sampling audio.
   */
  status: 'confirmed' | 'divergent' | 'partial' | 'inconclusive' | 'metadata';
  /** Playlist timing or exact sampled segment matches, independent of audio verdicts. */
  metadata?: {
    liveEdges?: Array<{ streamId: number; seconds: number }>;
    matchingSegments?: Array<[number, number]>;
  };
  /** Feeds whose audio could not be compared, with the caller's reason where one exists. */
  failures: Array<{ streamId: number; name?: string; reason: string }>;
  /** Feeds with a fingerprint that could be compared against at least one other. */
  analyzedCount: number;
  /** Stream IDs in verified audio agreement: the majority for
   * `confirmed`/`divergent`, the agreeing clique alone for `partial`. */
  consensusCluster: number[];
  /** Stream IDs with divergent audio (e.g. 24/7 FAST news loops). */
  outliers: Array<{
    streamId: number;
    name?: string;
    similarityToCluster: number;
    reason: string;
  }>;
  /** Pairwise similarity lookup for compared pairs: "streamA:streamB" -> score in [0, 1], mirrored. */
  pairwise: Record<string, number>;
  /**
   * Every compared pair by canonical key "low:high": the similarity, the lag,
   * and why a lag was withheld. Pairs with no shared audio are here too,
   * with `reason`, and are absent from `pairwise`.
   */
  comparisons?: Record<string, ComparisonResult>;
  /**
   * Seconds the lower-id feed is ahead of the higher-id one, by the same key,
   * for matching pairs whose lag is not withheld. Start-skew corrected.
   */
  lags?: Record<string, number>;
  /** The cluster feed ahead of every other cluster feed with a measured lag. */
  leading?: { streamId: number; minSeconds: number; maxSeconds: number };
  /** Widest lag the pairs were searched for, in seconds. */
  maxLagSeconds?: number;
}

/** Sample rate for fingerprinting (8 kHz mono is sufficient for speech/music envelopes). */
export const SAMPLE_RATE = 8000;
/** Frame size in samples: 800 samples = 100 ms. */
export const FRAME_SIZE = 800;
/** Hop size in samples: 400 samples = 50 ms (50% overlap). */
const HOP_SIZE = 400;
/** Fingerprint frames per second of audio. */
const FRAMES_PER_SECOND = SAMPLE_RATE / HOP_SIZE;
/** Minimum similarity score to consider two streams carrying the same broadcast. */
const MATCH_THRESHOLD = 0.65;
/** Similarity ceiling below which a stream is classified as a divergent outlier. */
const OUTLIER_THRESHOLD = 0.4;
/** The historic search: up to two seconds of broadcast or startup delay. */
const DEFAULT_MAX_LAG_SECONDS = 2;
/** Below fifteen frames (0.75 s) a correlation says nothing. */
const MIN_FRAMES = 15;
/** Length of one slice of shared audio, in seconds. */
const SLICE_SECONDS = 5;
const SLICE_FRAMES = SLICE_SECONDS * FRAMES_PER_SECOND;
/** Offsets this close to the chosen one are the same peak's shoulders, not rivals. */
const PEAK_EXCLUSION_FRAMES = FRAMES_PER_SECOND;

export interface AlignmentOptions {
  /** Widest lag to test, in seconds. */
  maxLagSeconds?: number;
  /**
   * Shortest shared audio to trust, in seconds. A correlation over a second
   * or two of audio reaches the match threshold by chance at some offset in a
   * wide search; one over ten does not.
   */
  minOverlapSeconds?: number;
  /**
   * How far the chosen offset's score must stand above the best score more
   * than a second away before its lag is reported. Repetitive audio matches
   * at every multiple of its period and fails this.
   */
  minPeakMargin?: number;
  /**
   * Agreeing slices a match needs before it may rest on slices alone rather
   * than on the whole overlap. Fifteen seconds at the default.
   */
  minAgreeingSlices?: number;
  /**
   * Seconds B's capture began after A's. The lag range is shifted by it, so
   * two captures taken one after the other are still searched where their
   * audio can meet. `offsetSeconds` stays raw; the caller adds the skew back.
   */
  skewSeconds?: number;
}

/**
 * Capture and alignment for the on-demand check. A capture must be long
 * enough to share the minimum overlap at the widest lag, and some more: a
 * minute covers feeds up to 40 s apart with 20 s to spare, which spans the
 * gap between a 10 s-segment playout and a 4 s-segment one plus a transcode
 * chain.
 */
export const FEED_ALIGNMENT = {
  maxLagSeconds: 40,
  minOverlapSeconds: 10,
  minPeakMargin: 0.15,
} as const satisfies AlignmentOptions;
export const FEED_SAMPLE_SECONDS =
  FEED_ALIGNMENT.maxLagSeconds + 2 * FEED_ALIGNMENT.minOverlapSeconds;
/** ffmpeg reads the first segments in a burst and then at playback speed, so a capture runs for less than its length. */
export const FEED_SAMPLE_TIMEOUT_MS = FEED_SAMPLE_SECONDS * 1000 + 30_000;

/**
 * Compute an acoustic energy & spectral feature fingerprint from raw 16-bit PCM.
 */
export function computeAudioFingerprint(pcm: Buffer, sampleRate = SAMPLE_RATE): AudioFingerprint {
  const sampleCount = Math.floor(pcm.byteLength / 2);
  if (sampleCount < FRAME_SIZE) {
    return { frames: [], durationSeconds: sampleCount / sampleRate, sampleCount };
  }

  const byteLength = sampleCount * 2;
  const aligned =
    pcm.byteOffset % 2 === 0
      ? pcm
      : Buffer.from(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + byteLength));
  const int16 = new Int16Array(aligned.buffer, aligned.byteOffset, sampleCount);
  const numFrames = Math.floor((sampleCount - FRAME_SIZE) / HOP_SIZE) + 1;
  const rawFrames: FrameFeature[] = new Array(numFrames);

  let sumRms = 0;
  let sumZcr = 0;
  let sumFlux = 0;

  for (let f = 0; f < numFrames; f++) {
    const offset = f * HOP_SIZE;
    let sumSq = 0;
    let zc = 0;
    let diffSq = 0;

    let prevSample = int16[offset]! / 32768.0;
    sumSq += prevSample * prevSample;

    for (let i = 1; i < FRAME_SIZE; i++) {
      const sample = int16[offset + i]! / 32768.0;
      sumSq += sample * sample;
      if ((prevSample >= 0 && sample < 0) || (prevSample < 0 && sample >= 0)) {
        zc++;
      }
      const diff = sample - prevSample;
      diffSq += diff * diff;
      prevSample = sample;
    }

    const rms = Math.sqrt(sumSq / FRAME_SIZE);
    const zcr = zc / (FRAME_SIZE - 1);
    const flux = Math.sqrt(diffSq / (FRAME_SIZE - 1));

    rawFrames[f] = { rms, zcr, flux };
    sumRms += rms;
    sumZcr += zcr;
    sumFlux += flux;
  }

  // Standardization: remove global DC / volume offsets across frames
  const meanRms = sumRms / numFrames;
  const meanZcr = sumZcr / numFrames;
  const meanFlux = sumFlux / numFrames;

  let varRms = 0;
  let varZcr = 0;
  let varFlux = 0;

  for (const frame of rawFrames) {
    varRms += (frame.rms - meanRms) ** 2;
    varZcr += (frame.zcr - meanZcr) ** 2;
    varFlux += (frame.flux - meanFlux) ** 2;
  }

  const stdRms = Math.sqrt(varRms / numFrames) || 1e-6;
  const stdZcr = Math.sqrt(varZcr / numFrames) || 1e-6;
  const stdFlux = Math.sqrt(varFlux / numFrames) || 1e-6;

  const normalizedFrames: FrameFeature[] = rawFrames.map((frame) => ({
    rms: (frame.rms - meanRms) / stdRms,
    zcr: (frame.zcr - meanZcr) / stdZcr,
    flux: (frame.flux - meanFlux) / stdFlux,
  }));

  return {
    frames: normalizedFrames,
    durationSeconds: sampleCount / sampleRate,
    sampleCount,
  };
}

/**
 * Calculate Pearson correlation coefficient for acoustic features over an overlapping window.
 */
function computeWindowPearson(
  framesA: FrameFeature[],
  framesB: FrameFeature[],
  startA: number,
  startB: number,
  len: number,
): { rRms: number; rZcr: number; rFlux: number } {
  if (len < 15) return { rRms: 0, rZcr: 0, rFlux: 0 };
  let sumRmsA = 0,
    sumRmsB = 0;
  let sumZcrA = 0,
    sumZcrB = 0;
  let sumFluxA = 0,
    sumFluxB = 0;

  for (let i = 0; i < len; i++) {
    const a = framesA[startA + i]!;
    const b = framesB[startB + i]!;
    sumRmsA += a.rms;
    sumRmsB += b.rms;
    sumZcrA += a.zcr;
    sumZcrB += b.zcr;
    sumFluxA += a.flux;
    sumFluxB += b.flux;
  }

  const meanRmsA = sumRmsA / len;
  const meanRmsB = sumRmsB / len;
  const meanZcrA = sumZcrA / len;
  const meanZcrB = sumZcrB / len;
  const meanFluxA = sumFluxA / len;
  const meanFluxB = sumFluxB / len;

  let numRms = 0,
    varRmsA = 0,
    varRmsB = 0;
  let numZcr = 0,
    varZcrA = 0,
    varZcrB = 0;
  let numFlux = 0,
    varFluxA = 0,
    varFluxB = 0;

  for (let i = 0; i < len; i++) {
    const a = framesA[startA + i]!;
    const b = framesB[startB + i]!;

    const dRmsA = a.rms - meanRmsA;
    const dRmsB = b.rms - meanRmsB;
    numRms += dRmsA * dRmsB;
    varRmsA += dRmsA * dRmsA;
    varRmsB += dRmsB * dRmsB;

    const dZcrA = a.zcr - meanZcrA;
    const dZcrB = b.zcr - meanZcrB;
    numZcr += dZcrA * dZcrB;
    varZcrA += dZcrA * dZcrA;
    varZcrB += dZcrB * dZcrB;

    const dFluxA = a.flux - meanFluxA;
    const dFluxB = b.flux - meanFluxB;
    numFlux += dFluxA * dFluxB;
    varFluxA += dFluxA * dFluxA;
    varFluxB += dFluxB * dFluxB;
  }

  const denomRms = Math.sqrt(varRmsA * varRmsB);
  const denomZcr = Math.sqrt(varZcrA * varZcrB);
  const denomFlux = Math.sqrt(varFluxA * varFluxB);

  return {
    rRms: denomRms > 1e-9 ? numRms / denomRms : 0,
    rZcr: denomZcr > 1e-9 ? numZcr / denomZcr : 0,
    rFlux: denomFlux > 1e-9 ? numFlux / denomFlux : 0,
  };
}

/**
 * Weighted fusion: RMS envelope carries the bulk of musical/speech pacing,
 * while ZCR and flux confirm spectral shape.
 */
function fused(
  framesA: FrameFeature[],
  framesB: FrameFeature[],
  startA: number,
  startB: number,
  len: number,
): number {
  const { rRms, rZcr, rFlux } = computeWindowPearson(framesA, framesB, startA, startB, len);
  return Math.max(0, Math.min(1, 0.5 * rRms + 0.25 * rZcr + 0.25 * rFlux));
}

/**
 * The mean of the better half of the slices. A local ad break replaces a
 * stretch of audio on one feed only; averaging every slice lets that stretch
 * drag a real match under the threshold, and the median already does once
 * the break fills half the capture.
 */
function betterHalf(scores: number[]): number {
  const kept = scores.toSorted((a, b) => b - a).slice(0, Math.ceil(scores.length / 2));
  return kept.reduce((sum, value) => sum + value, 0) / kept.length;
}

interface Candidate {
  offset: number;
  overlap: number;
  /** Correlation over the whole overlap. */
  whole: number;
  /** Correlation per `SLICE_SECONDS` slice of it. */
  slices: number[];
}

/** Two feeds closer than this are in step; no leader is named between them. */
const MIN_LEAD_SECONDS = 0.5;

const pairKey = (a: number, b: number): string => `${Math.min(a, b)}:${Math.max(a, b)}`;

/**
 * Cross-correlate two fingerprints across the whole lag range their
 * captures can share, and score the best offset on its slices as well as on
 * the whole overlap.
 *
 * A match needs the score at the threshold, backed either by the whole
 * overlap or by enough agreeing slices. Its lag is reported only when no
 * rival offset more than a second away scores almost as well: repetitive
 * audio matches at every multiple of its period, and the first such offset
 * to win is an artifact of the search order, not a measurement.
 */
export function alignFingerprints(
  fpA: AudioFingerprint,
  fpB: AudioFingerprint,
  options: AlignmentOptions = {},
): ComparisonResult {
  const nothing = (reason?: 'overlap'): ComparisonResult => ({
    similarity: 0,
    offsetSeconds: 0,
    matched: false,
    overlapSeconds: 0,
    slices: { total: 0, agreeing: 0 },
    runnerUp: 0,
    ...(reason ? { reason } : {}),
  });
  const lenA = fpA.frames.length;
  const lenB = fpB.frames.length;
  if (lenA < MIN_FRAMES || lenB < MIN_FRAMES) return nothing();

  const maxLag = Math.round((options.maxLagSeconds ?? DEFAULT_MAX_LAG_SECONDS) * FRAMES_PER_SECOND);
  const minOverlap = Math.max(
    MIN_FRAMES,
    Math.round((options.minOverlapSeconds ?? MIN_FRAMES / FRAMES_PER_SECOND) * FRAMES_PER_SECOND),
  );
  const minMargin = options.minPeakMargin ?? 0;
  const minAgreeing = options.minAgreeingSlices ?? 3;
  const skew = Math.round((options.skewSeconds ?? 0) * FRAMES_PER_SECOND);
  // Two captures can be compared only if every lag in range leaves the
  // minimum overlap. A capture that began `skew` later was open with the
  // other for `length - skew`, and a capture cut short by a timeout is simply
  // a shorter one; once the widest lag no longer fits beside that, the lags
  // at one end of the range have too little audio to test, and a low score at
  // the lags that could be tested is an absence of evidence, not a verdict.
  // This holds whatever the skew: feeds captured together differ in start by
  // milliseconds, and a rule that carved out a skew rounded to zero would let
  // a cut-short capture flip its verdict on that rounding.
  if (Math.min(lenA, lenB) - Math.abs(skew) - maxLag < minOverlap) {
    return nothing('overlap');
  }

  // Slide fpB relative to fpA. A positive offset lines B's later audio up
  // with A's earlier audio, so B plays the same broadcast that much later.
  // The skew moves the window: a capture that began `skew` later meets the
  // other one that much further along.
  const candidates: Candidate[] = [];
  const minOffset = Math.max(-(maxLag + skew), -(lenA - minOverlap));
  const maxOffset = Math.min(maxLag - skew, lenB - minOverlap);
  for (let offset = minOffset; offset <= maxOffset; offset++) {
    const startA = Math.max(0, -offset);
    const endA = Math.min(lenA, lenB - offset);
    const overlap = endA - startA;
    if (overlap < minOverlap) continue;
    const whole = fused(fpA.frames, fpB.frames, startA, startA + offset, overlap);
    const slices: number[] = [];
    for (let start = startA; start + SLICE_FRAMES <= endA; start += SLICE_FRAMES) {
      slices.push(fused(fpA.frames, fpB.frames, start, start + offset, SLICE_FRAMES));
    }
    candidates.push({ offset, overlap, whole, slices });
  }
  if (candidates.length === 0) return nothing('overlap');

  // One slice is the whole overlap seen narrowly; the slice score needs two.
  const score = (candidate: Candidate): number =>
    candidate.slices.length >= 2 ? betterHalf(candidate.slices) : candidate.whole;
  // Ties go to the offset nearest zero: between two equally scored lags the
  // smaller claim is the honest one.
  let best = candidates[0]!;
  for (const candidate of candidates) {
    if (
      score(candidate) > score(best) ||
      (score(candidate) === score(best) && Math.abs(candidate.offset) < Math.abs(best.offset))
    ) {
      best = candidate;
    }
  }
  const similarity = score(best);
  const agreeing = best.slices.filter((value) => value >= MATCH_THRESHOLD).length;
  const runnerUp = candidates.reduce(
    (top, candidate) =>
      Math.abs(candidate.offset - best.offset) > PEAK_EXCLUSION_FRAMES
        ? Math.max(top, score(candidate))
        : top,
    0,
  );
  const matched =
    similarity >= MATCH_THRESHOLD && (best.whole >= MATCH_THRESHOLD || agreeing >= minAgreeing);
  return {
    similarity: Math.round(similarity * 1000) / 1000,
    offsetSeconds: Math.round((best.offset / FRAMES_PER_SECOND) * 100) / 100,
    matched,
    overlapSeconds: best.overlap / FRAMES_PER_SECOND,
    slices: { total: best.slices.length, agreeing },
    runnerUp: Math.round(runnerUp * 1000) / 1000,
    ...(matched && similarity - runnerUp < minMargin ? { uncertain: 'repetitive' } : {}),
  };
}

/**
 * The historic comparison: fingerprints slid by at most `maxOffsetFrames`
 * (40 frames is 2 s). For the eight-second captures it was written for the
 * whole overlap is the score; a longer one is scored on its slices like any
 * other alignment.
 */
export function compareFingerprints(
  fpA: AudioFingerprint,
  fpB: AudioFingerprint,
  maxOffsetFrames = 40,
): ComparisonResult {
  return alignFingerprints(fpA, fpB, { maxLagSeconds: maxOffsetFrames / FRAMES_PER_SECOND });
}

/**
 * Evaluate candidate streams for a channel to discover the consensus broadcast cluster
 * and identify outlier feeds (e.g. news loops).
 *
 * A pair whose captures did not overlap in time is not scored at all. A feed
 * with no scored pair is reported as a failure: "not compared" is not
 * "divergent", and the outlier rule would read a zero as disagreement.
 */
export function evaluateConsensus(
  inputs: StreamConsensusInput[],
  threshold = MATCH_THRESHOLD,
  alignment: AlignmentOptions = {},
): ConsensusReport {
  const fingerprinted = inputs.filter(
    (i) => i.fingerprint && i.fingerprint.frames.length >= MIN_FRAMES,
  );
  const failures = inputs
    .filter((input) => !fingerprinted.includes(input))
    .map((input) => ({
      streamId: input.streamId,
      name: input.name,
      // The caller's own reason -- a timeout, a rejected URL, the candidate
      // cap -- is more legible on the panel than a generic failure string.
      reason: input.error ?? 'Insufficient audio to compare',
    }));
  const pairwise: Record<string, number> = {};
  const comparisons: Record<string, ComparisonResult> = {};
  const lags: Record<string, number> = {};
  const maxLagSeconds = alignment.maxLagSeconds ?? DEFAULT_MAX_LAG_SECONDS;
  const inconclusive = (analyzed: StreamConsensusInput[]): ConsensusReport => ({
    status: 'inconclusive',
    failures,
    analyzedCount: analyzed.length,
    consensusCluster: [],
    outliers: [],
    pairwise,
    comparisons,
    lags,
    maxLagSeconds,
  });

  if (fingerprinted.length < 2) return inconclusive(fingerprinted);

  // Compute pairwise similarities, always with the lower stream id first so
  // a positive offset means the same thing in every pair.
  const matrix: Map<number, Map<number, number>> = new Map();
  const byId = new Map(fingerprinted.map((input) => [input.streamId, input]));
  const compared = new Set<number>();
  for (let i = 0; i < fingerprinted.length; i++) {
    for (let j = i + 1; j < fingerprinted.length; j++) {
      const first = fingerprinted[i]!;
      const second = fingerprinted[j]!;
      const [low, high] = first.streamId < second.streamId ? [first, second] : [second, first];
      // The offset is measured between the starts of the two captures, not
      // against the clock. A capture that began later was read against a
      // live edge that had already moved on, so its audio is that much
      // further along and the offset understates the other feed's lead.
      const startedLow = byId.get(low.streamId)?.startedAt;
      const startedHigh = byId.get(high.streamId)?.startedAt;
      const skewSeconds =
        startedHigh !== undefined && startedLow !== undefined
          ? (startedHigh - startedLow) / 1000
          : 0;
      const result = alignFingerprints(low.fingerprint!, high.fingerprint!, {
        ...alignment,
        skewSeconds,
      });
      const key = pairKey(low.streamId, high.streamId);
      comparisons[key] = result;
      if (result.reason === 'overlap') continue;
      compared.add(low.streamId);
      compared.add(high.streamId);
      pairwise[`${low.streamId}:${high.streamId}`] = result.similarity;
      pairwise[`${high.streamId}:${low.streamId}`] = result.similarity;
      if (!matrix.has(low.streamId)) matrix.set(low.streamId, new Map());
      if (!matrix.has(high.streamId)) matrix.set(high.streamId, new Map());
      matrix.get(low.streamId)!.set(high.streamId, result.similarity);
      matrix.get(high.streamId)!.set(low.streamId, result.similarity);
      if (result.matched && !result.uncertain) {
        lags[key] = Math.round((result.offsetSeconds + skewSeconds) * 100) / 100;
      }
    }
  }
  const valid = fingerprinted.filter((input) => compared.has(input.streamId));
  for (const input of fingerprinted) {
    if (!compared.has(input.streamId)) {
      failures.push({
        streamId: input.streamId,
        name: input.name,
        reason: 'Too little audio in common with the other feeds to compare',
      });
    }
  }

  if (valid.length < 2) return inconclusive(valid);

  // Find pairwise-agreeing groups rather than order-dependent seed groups.
  // The capture path limits inputs to four, so this small clique search is bounded.
  const clusters: number[][] = [];
  function search(group: number[], remaining: number[]) {
    if (remaining.length === 0) {
      if (group.length >= 2) clusters.push(group);
      return;
    }
    const [id, ...rest] = remaining;
    search(group, rest);
    if (group.every((member) => (matrix.get(member)?.get(id!) ?? 0) >= threshold)) {
      search([...group, id!], rest);
    }
  }
  search(
    [],
    valid.map((s) => s.streamId),
  );
  clusters.sort((a, b) => b.length - a.length);
  const largest = clusters[0] ?? [];
  const hasMajority = largest.length >= 2 && largest.length > valid.length / 2;
  const unique = largest.length > (clusters[1]?.length ?? 0);
  // A unique clique is a finding even when it is not a majority. Two of four
  // sampled feeds agreeing is the common shape of a multi-provider channel --
  // regional playouts and local ad breaks split the field -- and hiding it
  // behind an empty cluster threw away the one solid fact the run had
  // produced: those feeds demonstrably share audio.
  const consensusCluster = unique ? largest : [];

  /** How far `id` is ahead of `other` by the shared lags; undefined when withheld. */
  const leadOf = (id: number, other: number): number | undefined => {
    const lag = lags[pairKey(id, other)];
    return lag === undefined ? undefined : id < other ? lag : -lag;
  };
  /**
   * The cluster feed ahead of every other cluster feed by more than half a
   * second, when there is exactly that one. Feeds within half a second are
   * in step, a feed with a withheld lag is not placed, and a cycle of leads
   * is noise, so either leaves the report without a leader.
   */
  const leader = (cluster: number[]): ConsensusReport['leading'] => {
    if (cluster.length < 2) return undefined;
    const leaders: NonNullable<ConsensusReport['leading']>[] = [];
    for (const id of cluster) {
      const leads = cluster.filter((other) => other !== id).map((other) => leadOf(id, other));
      if (!leads.every((lead) => lead !== undefined && lead > MIN_LEAD_SECONDS)) continue;
      const values = leads.filter((lead): lead is number => lead !== undefined);
      leaders.push({
        streamId: id,
        minSeconds: Math.min(...values),
        maxSeconds: Math.max(...values),
      });
    }
    return leaders.length === 1 ? leaders[0] : undefined;
  };
  const leading = leader(consensusCluster);
  const report = (
    status: ConsensusReport['status'],
    outliers: ConsensusReport['outliers'],
  ): ConsensusReport => ({
    status,
    failures,
    analyzedCount: valid.length,
    consensusCluster,
    outliers,
    pairwise,
    comparisons,
    lags,
    maxLagSeconds,
    ...(leading ? { leading } : {}),
  });
  if (consensusCluster.length === 0) return report('inconclusive', []);
  // Without a majority there is no "rest of the channel" to judge divergent --
  // two agreeing feeds cannot outvote anything -- so a partial verdict stops
  // at naming who agrees, and outlier classification stays a
  // majority-cluster finding.
  if (!hasMajority) return report('partial', []);
  const consensusSet = new Set(consensusCluster);

  const outliers: ConsensusReport['outliers'] = [];

  for (const s of valid) {
    if (consensusSet.has(s.streamId)) continue;

    // Calculate average similarity against consensus cluster members
    let sumSim = 0;
    for (const cId of consensusCluster) {
      sumSim += matrix.get(s.streamId)?.get(cId) ?? 0;
    }
    const avgSim = consensusCluster.length > 0 ? sumSim / consensusCluster.length : 0;

    if (avgSim < OUTLIER_THRESHOLD) {
      outliers.push({
        streamId: s.streamId,
        name: s.name,
        similarityToCluster: Math.round(avgSim * 1000) / 1000,
        reason: 'Audio differs from the majority of sampled feeds (divergent audio)',
      });
    }
  }

  return report(
    outliers.length > 0
      ? 'divergent'
      : failures.length === 0 && consensusCluster.length === valid.length
        ? 'confirmed'
        : 'inconclusive',
    outliers,
  );
}

/**
 * The highest pairwise score in a report, with mirrored keys read once.
 *
 * A summary wants the one number that says how close a run came to agreement;
 * picking it out of a four-feed map's twelve entries (half of them mirrors) is
 * work every caller would otherwise repeat.
 */
export function strongestPair(
  pairwise: ConsensusReport['pairwise'],
): { a: number; b: number; similarity: number } | null {
  let best: { a: number; b: number; similarity: number } | null = null;
  const seen = new Set<string>();
  for (const [rawKey, similarity] of Object.entries(pairwise)) {
    const ids = rawKey.split(':').map(Number);
    if (ids.length !== 2 || ids.some((n) => !Number.isInteger(n))) continue;
    const a = Math.min(ids[0]!, ids[1]!);
    const b = Math.max(ids[0]!, ids[1]!);
    const key = `${a}:${b}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!best || similarity > best.similarity) best = { a, b, similarity };
  }
  return best;
}

/**
 * One loggable line for a report: the verdict, who agreed, how close it came,
 * and by how much the leading feed is ahead.
 *
 * Consensus runs nowhere else in the worker, so without a line like this an
 * operator cannot tell from the container logs whether any of it ever ran.
 */
export function describeConsensus(report: ConsensusReport): string {
  const best = strongestPair(report.pairwise);
  const pair = best
    ? `best pair ${best.a}:${best.b} at ${best.similarity.toFixed(3)}`
    : 'no pair scored';
  const lead = report.leading
    ? `, feed ${report.leading.streamId} ahead by ${report.leading.minSeconds} to ${report.leading.maxSeconds} s`
    : Object.keys(report.lags ?? {}).length > 0
      ? ', no feed clearly ahead'
      : '';
  const failed = report.failures.length > 0 ? `, ${report.failures.length} failed extraction` : '';
  const cluster = report.consensusCluster.length;
  switch (report.status) {
    case 'metadata':
      return report.metadata?.liveEdges
        ? `playlist live edges measured for ${report.metadata.liveEdges.length} feeds`
        : `identical segments across ${report.analyzedCount} feeds`;
    case 'confirmed':
      return `confirmed -- all ${report.analyzedCount} feeds agree (${pair}${lead})`;
    case 'divergent':
      return `divergent -- ${report.outliers.length} outlier(s) against a ${cluster}-feed majority (${pair}${lead})${failed}`;
    case 'partial':
      return `partial -- ${cluster} of ${report.analyzedCount} feeds agree, rest unverified (${pair}${lead})${failed}`;
    case 'inconclusive':
      return `inconclusive -- no agreement among ${report.analyzedCount} feeds (${pair})${failed}`;
  }
}

/**
 * Extract a bounded 8 kHz mono 16-bit PCM buffer from a stream using ffmpeg.
 *
 * Uses `-vn` to avoid video decode and bounds the returned PCM buffer.
 */
/** Options for audio extraction, shared by the default and injected extractors. */
export interface ExtractAudioOptions {
  seconds?: number;
  timeoutMs?: number;
  userAgent?: string;
  ffmpegPath?: string;
}

async function extractAudioPcm(url: string, options: ExtractAudioOptions = {}): Promise<Buffer> {
  const seconds = options.seconds ?? 8;
  const timeoutMs = options.timeoutMs ?? 12000;
  const ffmpegPath = options.ffmpegPath ?? 'ffmpeg';

  if (rejectUrl(url)) {
    throw new Error(`Rejected URL: ${url}`);
  }

  const maxBytes = SAMPLE_RATE * 2 * (seconds + 1); // 16-bit = 2 bytes per sample
  const args = [
    '-y',
    '-hide_banner',
    '-v',
    'error',
    '-threads',
    '1',
    // The same two rules every probe spawn follows: the user agent is an
    // HTTP-only option ffmpeg rejects on other transports, and the protocol
    // whitelist keeps a provider playlist from naming a file:// or udp://
    // segment this decode would otherwise follow.
    ...(options.userAgent ? userAgentArgs(url, options.userAgent) : []),
    ...protocolArgs(url),
    '-t',
    String(seconds),
    '-i',
    url,
    '-vn',
    '-ac',
    '1',
    '-ar',
    String(SAMPLE_RATE),
    '-f',
    's16le',
    'pipe:1',
  ];

  return new Promise<Buffer>((resolve, reject) => {
    let child: ChildProcess | null = null;
    try {
      // ffmpegPath defaults to a bare `ffmpeg` resolved from PATH, never a file
      // in this project. Without the opt-out Turbopack cannot prove that and
      // traces the whole source tree into the standalone output.
      child = spawn(/*turbopackIgnore: true*/ ffmpegPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      trackChild(child);
    } catch (err) {
      return reject(err);
    }

    const chunks: Buffer[] = [];
    let bytesRead = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (child) {
        child.stdout?.removeAllListeners();
        child.stderr?.removeAllListeners();
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    };

    const finish = (buf: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buf);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      // A slow CDN or an HLS stall that never lets ffmpeg reach `-t` can still
      // have delivered most of the sample -- five of eight seconds is fifty
      // frames, well past the fifteen a fingerprint needs. The close handler
      // accepts exactly this partial output, so the timeout must not be
      // stricter about it than an abnormal exit is.
      if (chunks.length > 0) finish(Buffer.concat(chunks));
      else fail(new Error(`Audio extraction timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      chunks.push(chunk);
      bytesRead += chunk.length;
      if (bytesRead >= maxBytes) {
        finish(Buffer.concat(chunks, maxBytes));
      }
    });

    child.stderr?.on('data', () => {
      // Ignored: ffmpeg stderr logging
    });

    child.on('error', fail);
    child.on('close', (code) => {
      if (code === 0 || chunks.length > 0) {
        finish(Buffer.concat(chunks));
      } else {
        fail(new Error(`ffmpeg exited with code ${code}`));
      }
    });
  });
}

/**
 * Run audio consensus check on a list of candidate streams.
 * Requests bounded audio samples together, computes fingerprints,
 * and performs cross-stream pairwise consensus analysis.
 *
 * Captures go through the probe scheduler, so a provider's spare
 * connections bound its feeds here exactly as the probe phase's probes are
 * bounded, and a feed on a lane with none is reported rather than sampled.
 * That has a cost to the comparison: two feeds on a lane that allows one
 * connection are captured one after the other and share no audio, so their
 * pair is reported as not compared rather than scored.
 */
export async function checkStreamConsensus(
  streams: Array<{
    id: number;
    url: string;
    name?: string;
    userAgent?: string;
    /** The stream's provider and login, which pick the lane whose spare connections bound the capture. */
    providerId?: number;
    profileId?: number;
  }>,
  options: {
    sampleSeconds?: number;
    timeoutMs?: number;
    /** Fallback user agent; a stream's own takes precedence. */
    userAgent?: string;
    /** Candidate cap, at most four. Excess feeds are skipped, never sampled in later batches. */
    maxCandidates?: number;
    /**
     * How many extractions run at once across every lane. A cap on
     * candidates alone would start every ffmpeg decode simultaneously; this
     * bounds the decodes in flight the way the probe phase's own
     * machine-level cap bounds its probes.
     */
    maxConcurrent?: number;
    /**
     * Lane key (`provider:profile`, see `laneKey`) to spare connections, as
     * the probe phase computed them. A lane absent from the map has none,
     * as there. Without a map every feed is its own lane with one connection.
     */
    limits?: Map<string, number>;
    /** How fingerprints are aligned. The default is the historic two-second search. */
    alignment?: AlignmentOptions;
    /** Try bounded HLS playlist and segment reads first. */
    playlistMetadata?: boolean;
    extractPcm?: (url: string, opts: ExtractAudioOptions) => Promise<Buffer>;
  } = {},
): Promise<ConsensusReport> {
  const extractor = options.extractPcm ?? extractAudioPcm;
  const candidateCap = Math.min(4, Math.max(1, Math.floor(options.maxCandidates ?? 4)));
  const candidates = streams.slice(0, candidateCap);
  const limits = options.limits ?? new Map<string, number>();
  const inputs: StreamConsensusInput[] = [];

  const extractOne = async (job: ProbeJob): Promise<StreamConsensusInput> => {
    const stream = candidates.find((candidate) => candidate.id === job.streamId)!;
    // Recorded before the dial, not at the first sample: the position ffmpeg
    // reads from is fixed when it fetches the playlist, moments after it
    // starts, while the first segments then arrive in a burst.
    const startedAt = Date.now();
    const base = { streamId: stream.id, name: stream.name, startedAt };
    try {
      const pcm = await extractor(stream.url, {
        seconds: options.sampleSeconds ?? 8,
        timeoutMs: options.timeoutMs ?? 12000,
        userAgent: stream.userAgent ?? options.userAgent,
      });
      return { ...base, fingerprint: computeAudioFingerprint(pcm) };
    } catch (err) {
      return {
        ...base,
        fingerprint: null,
        error: err instanceof Error ? err.message : 'Audio extraction failed',
      };
    }
  };

  const jobs: ProbeJob[] = [];
  for (const [stepOrder, stream] of candidates.entries()) {
    // A stream without a provider is its own lane.
    const providerId = stream.providerId ?? stream.id;
    const profileId = stream.profileId ?? 0;
    const spare = options.limits
      ? (options.limits.get(laneKey(providerId, profileId)) ?? 0)
      : undefined;
    if (spare !== undefined && spare <= 0) {
      inputs.push({
        streamId: stream.id,
        name: stream.name,
        error: 'No spare provider connection to sample audio',
      });
      continue;
    }
    jobs.push({
      streamId: stream.id,
      channelId: 0,
      url: stream.url,
      providerId,
      profileId,
      userAgent: stream.userAgent,
      stepOrder,
    });
  }
  for (const stream of streams.slice(candidateCap)) {
    inputs.push({ streamId: stream.id, name: stream.name, error: 'Candidate limit exceeded' });
  }

  const run = <T>(phaseJobs: ProbeJob[], probe: (job: ProbeJob) => Promise<T>) =>
    runLanes(phaseJobs, {
      limits,
      maxConcurrent: options.maxConcurrent ?? 2,
      probe,
      onChannelComplete: async () => {},
    });
  let metadata: ConsensusReport['metadata'];
  if (options.playlistMetadata && jobs.length >= 2) {
    const playlists = new Map<number, FeedPlaylist>();
    await run(jobs, async (job) => {
      const playlist = await inspectFeedPlaylist(job.url, job.userAgent ?? options.userAgent);
      if (playlist) playlists.set(job.streamId, playlist);
      return playlist;
    });
    const liveEdges = jobs.flatMap(({ streamId }) => {
      const seconds = playlists.get(streamId)?.liveEdgeSeconds;
      return seconds === undefined ? [] : [{ streamId, seconds }];
    });
    const segmentJobs = jobs.filter(({ streamId }) => playlists.get(streamId)?.segment);
    const matchingSegments: Array<[number, number]> = [];
    if (liveEdges.length === streams.length) {
      metadata = { liveEdges };
    } else if (segmentJobs.length >= 2) {
      const hashes = new Map<number, string>();
      await run(segmentJobs, async (job) => {
        const segment = playlists.get(job.streamId)?.segment;
        const hash =
          segment && (await hashFeedSegment(segment, job.userAgent ?? options.userAgent));
        if (hash) hashes.set(job.streamId, hash);
        return hash;
      });
      for (const [index, { streamId: a }] of segmentJobs.entries()) {
        const hash = hashes.get(a);
        if (!hash) continue;
        for (const { streamId: b } of segmentJobs.slice(index + 1)) {
          if (hash === hashes.get(b)) matchingSegments.push([a, b]);
        }
      }
      if (matchingSegments.length > 0) metadata = { matchingSegments };
    }
    const allPairs = (jobs.length * (jobs.length - 1)) / 2;
    if (metadata?.liveEdges || matchingSegments.length === allPairs) {
      return {
        status: 'metadata',
        metadata,
        failures: inputs.map(({ streamId, name, error }) => ({
          streamId,
          name,
          reason: error ?? 'Feed unavailable',
        })),
        analyzedCount: jobs.length,
        consensusCluster: [],
        outliers: [],
        pairwise: {},
      };
    }
  }

  // A partial segment match is still useful evidence, but all audio captures
  // start from the same phase so unmatched pairs can share enough audio.
  await run(jobs, async (job) => {
    const input = await extractOne(job);
    inputs.push(input);
    return input;
  });

  // Completion order under the scheduler varies run to run; the verdict
  // does not depend on input order, but a stable order keeps the report
  // comparable across two checks of the same channel.
  inputs.sort((a, b) => a.streamId - b.streamId);
  const report = evaluateConsensus(inputs, MATCH_THRESHOLD, options.alignment);
  return metadata ? { ...report, metadata } : report;
}
