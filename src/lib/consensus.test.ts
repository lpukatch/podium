import { describe, expect, it } from 'vitest';
import {
  type AudioFingerprint,
  alignFingerprints,
  checkStreamConsensus,
  compareFingerprints,
  computeAudioFingerprint,
  describeConsensus,
  evaluateConsensus,
  FEED_ALIGNMENT,
  FRAME_SIZE,
  SAMPLE_RATE,
  strongestPair,
} from './consensus';

/** Generate synthetic 16-bit mono PCM buffer with an amplitude-modulated tone. */
function generatePcm(
  durationSec: number,
  freqHz: number,
  modFreqHz = 2,
  noiseLevel = 0.05,
): Buffer {
  const numSamples = Math.floor(durationSec * SAMPLE_RATE);
  const buf = Buffer.alloc(numSamples * 2);

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    // Amplitude modulation creates an envelope shape (speech/music rhythmic bursts)
    const envelope = 0.5 * (1 + Math.sin(2 * Math.PI * modFreqHz * t));
    const carrier = Math.sin(2 * Math.PI * freqHz * t);
    const noise = (Math.random() * 2 - 1) * noiseLevel;

    const sampleFloat = Math.max(-1, Math.min(1, (carrier * envelope + noise) * 0.8));
    const sampleInt16 = Math.round(sampleFloat * 32767);
    buf.writeInt16LE(sampleInt16, i * 2);
  }

  return buf;
}

/** Shift PCM buffer forward in time by padding zeros at the front. */
function shiftPcm(original: Buffer, shiftSeconds: number): Buffer {
  const shiftBytes = Math.floor(shiftSeconds * SAMPLE_RATE) * 2;
  const padding = Buffer.alloc(shiftBytes);
  return Buffer.concat([padding, original]).subarray(0, original.length);
}

describe('consensus audio fingerprinting', () => {
  it('computes fingerprints from raw PCM buffers', () => {
    const pcm = generatePcm(3, 440);
    const fp = computeAudioFingerprint(pcm);

    expect(fp.sampleCount).toBe(3 * SAMPLE_RATE);
    expect(fp.frames.length).toBeGreaterThan(20);

    // Frame features should be standardized (mean near 0, std near 1)
    const rmsValues = fp.frames.map((f) => f.rms);
    const meanRms = rmsValues.reduce((a, b) => a + b, 0) / rmsValues.length;
    expect(Math.abs(meanRms)).toBeLessThan(0.01);
  });

  it('handles short or empty buffers gracefully', () => {
    const emptyFp = computeAudioFingerprint(Buffer.alloc(0));
    expect(emptyFp.frames).toHaveLength(0);

    const tinyFp = computeAudioFingerprint(Buffer.alloc(FRAME_SIZE - 2));
    expect(tinyFp.frames).toHaveLength(0);
  });

  it('accepts PCM slices with an odd byte offset', () => {
    const unaligned = Buffer.alloc(2_001).subarray(1);
    expect(() => computeAudioFingerprint(unaligned)).not.toThrow();
  });

  it('matches identical streams with near-perfect similarity', () => {
    const pcmA = generatePcm(4, 440, 1.5);
    const pcmB = Buffer.from(pcmA); // exact clone

    const fpA = computeAudioFingerprint(pcmA);
    const fpB = computeAudioFingerprint(pcmB);

    const comp = compareFingerprints(fpA, fpB);
    expect(comp.matched).toBe(true);
    expect(comp.similarity).toBeGreaterThan(0.95);
    expect(Math.abs(comp.offsetSeconds)).toBeLessThan(0.1);
  });

  it('matches time-delayed versions of the same broadcast', () => {
    // Stream B arrives 0.5s delayed behind Stream A (common across IPTV CDNs)
    const pcmA = generatePcm(5, 520, 2);
    const pcmB = shiftPcm(pcmA, 0.5);

    const fpA = computeAudioFingerprint(pcmA);
    const fpB = computeAudioFingerprint(pcmB);

    const comp = compareFingerprints(fpA, fpB);
    expect(comp.matched).toBe(true);
    expect(comp.similarity).toBeGreaterThan(0.85);
    // Detected time offset should be close to 0.5s
    expect(Math.abs(comp.offsetSeconds - 0.5)).toBeLessThan(0.15);
  });

  it('rejects completely different audio content', () => {
    // Stream A: 440 Hz with 1 Hz modulation (e.g. linear sports commentary)
    const pcmA = generatePcm(4, 440, 1.0);
    // Stream B: 1200 Hz with 5 Hz modulation (e.g. FAST studio news audio)
    const pcmB = generatePcm(4, 1200, 5.0);

    const fpA = computeAudioFingerprint(pcmA);
    const fpB = computeAudioFingerprint(pcmB);

    const comp = compareFingerprints(fpA, fpB);
    expect(comp.matched).toBe(false);
    expect(comp.similarity).toBeLessThan(0.4);
  });

  describe('evaluateConsensus', () => {
    it('identifies consensus cluster and isolates the news loop outlier', () => {
      // 3 feeds carrying the same network broadcast (with slight timing/noise differences)
      const broadcast = generatePcm(5, 440, 1.5);
      const fp1 = computeAudioFingerprint(broadcast);
      const fp2 = computeAudioFingerprint(shiftPcm(broadcast, 0.2));
      const fp3 = computeAudioFingerprint(shiftPcm(broadcast, 0.4));

      // 1 feed carrying completely different content (e.g. local 24/7 news loop)
      const newsAudio = generatePcm(5, 1000, 4.0);
      const fpNews = computeAudioFingerprint(newsAudio);

      const report = evaluateConsensus([
        { streamId: 101, name: 'ABC 13 OTA Feed 1', fingerprint: fp1 },
        { streamId: 102, name: 'ABC 13 OTA Feed 2', fingerprint: fp2 },
        { streamId: 103, name: 'ABC 13 Cable Feed 3', fingerprint: fp3 },
        { streamId: 999, name: 'Amazon US: ABC13 Houston (News Loop)', fingerprint: fpNews },
      ]);

      expect(report.analyzedCount).toBe(4);
      // The 3 linear feeds form the consensus cluster
      expect(report.consensusCluster).toEqual(expect.arrayContaining([101, 102, 103]));
      expect(report.consensusCluster).not.toContain(999);

      // Stream 999 is correctly flagged as an outlier
      expect(report.outliers).toHaveLength(1);
      expect(report.outliers[0]!.streamId).toBe(999);
      expect(report.outliers[0]!.similarityToCluster).toBeLessThan(0.4);
      expect(report.outliers[0]!.reason).toContain('divergent audio');
    });

    it('reports no outliers when all feeds agree', () => {
      const broadcast = generatePcm(4, 500, 2);
      const fp1 = computeAudioFingerprint(broadcast);
      const fp2 = computeAudioFingerprint(shiftPcm(broadcast, 0.15));

      const report = evaluateConsensus([
        { streamId: 10, name: 'Feed 1', fingerprint: fp1 },
        { streamId: 20, name: 'Feed 2', fingerprint: fp2 },
      ]);

      expect(report.consensusCluster).toEqual([10, 20]);
      expect(report.outliers).toHaveLength(0);
    });

    it('handles solitary or invalid streams gracefully', () => {
      const report = evaluateConsensus([
        { streamId: 10, name: 'Solitary Feed', fingerprint: null },
      ]);

      expect(report.analyzedCount).toBe(0);
      expect(report.consensusCluster).toEqual([]);
      expect(report.outliers).toHaveLength(0);
    });
  });

  describe('checkStreamConsensus', () => {
    it('executes bounded parallel extraction and evaluates consensus', async () => {
      const commonPcm = generatePcm(4, 440, 1.5);
      const outlierPcm = generatePcm(4, 1200, 4.0);

      const fakeExtractor = async (url: string) => {
        if (url.includes('outlier')) return outlierPcm;
        if (url.includes('fail')) throw new Error('Stream 404');
        return commonPcm;
      };

      const report = await checkStreamConsensus(
        [
          { id: 1, url: 'http://stream/feed1', name: 'Feed 1' },
          { id: 2, url: 'http://stream/feed2', name: 'Feed 2' },
          { id: 3, url: 'http://stream/outlier', name: 'Amazon US News Loop' },
          { id: 4, url: 'http://stream/fail', name: 'Dead Feed' },
        ],
        { extractPcm: fakeExtractor, maxCandidates: 4, maxConcurrent: 2 },
      );

      expect(report.analyzedCount).toBe(3);
      expect(report.consensusCluster).toEqual(expect.arrayContaining([1, 2]));
      expect(report.outliers).toHaveLength(1);
      expect(report.outliers[0]!.streamId).toBe(3);
      expect(report.outliers[0]!.similarityToCluster).toBeLessThan(0.4);
      // The extractor's own error reaches the report; a generic failure string
      // would hide which feed failed and why.
      expect(report.failures).toEqual([{ streamId: 4, name: 'Dead Feed', reason: 'Stream 404' }]);
    });

    it('bounds in-flight extractions and skips past the candidate cap', async () => {
      let inFlight = 0;
      let peak = 0;
      const slowExtractor = async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return generatePcm(4, 440, 1.5);
      };

      const streams = [1, 2, 3, 4, 5, 6].map((id) => ({
        id,
        url: `http://stream/feed${id}`,
        name: `Feed ${id}`,
      }));
      const report = await checkStreamConsensus(streams, {
        extractPcm: slowExtractor,
        maxCandidates: 4,
        maxConcurrent: 2,
      });

      expect(peak).toBeLessThanOrEqual(2);
      expect(report.analyzedCount).toBe(4);
      // The four sampled feeds agree outright, but two feeds were never
      // sampled, so the report withholds the confirmed verdict rather than
      // vouching for feeds it did not compare.
      expect(report.status).toBe('inconclusive');
      expect(report.consensusCluster).toEqual([1, 2, 3, 4]);
      expect(report.failures).toEqual([
        { streamId: 5, name: 'Feed 5', reason: 'Candidate limit exceeded' },
        { streamId: 6, name: 'Feed 6', reason: 'Candidate limit exceeded' },
      ]);
    });
  });
});

// Deterministic, nonperiodic features prevent a repeating tone from masking
// misalignment or accidentally matching unrelated audio.
function features(seed: number): AudioFingerprint {
  let state = seed;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  };
  return {
    frames: Array.from({ length: 159 }, () => ({ rms: random(), zcr: random(), flux: random() })),
    durationSeconds: 8,
    sampleCount: 64000,
  };
}

describe('conservative consensus decisions', () => {
  const a = features(1);
  const b = features(42);
  it('does not choose a winner when two feeds disagree', () => {
    const inputs = [
      { streamId: 1, fingerprint: a },
      { streamId: 2, fingerprint: b },
    ];
    for (const order of [inputs, [...inputs].reverse()]) {
      expect(evaluateConsensus(order)).toMatchObject({
        status: 'inconclusive',
        consensusCluster: [],
        outliers: [],
      });
    }
  });
  it('does not choose a winner for a two versus two split', () => {
    expect(
      evaluateConsensus([
        { streamId: 1, fingerprint: a },
        { streamId: 2, fingerprint: a },
        { streamId: 3, fingerprint: b },
        { streamId: 4, fingerprint: b },
      ]),
    ).toMatchObject({ status: 'inconclusive', consensusCluster: [], outliers: [] });
  });
  it('returns inconclusive for failed, empty, and solitary samples', () => {
    for (const inputs of [
      [],
      [{ streamId: 1, fingerprint: null, error: 'failure' }],
      [{ streamId: 1, fingerprint: a }],
    ]) {
      expect(evaluateConsensus(inputs)).toMatchObject({
        status: 'inconclusive',
        consensusCluster: [],
        outliers: [],
      });
    }
  });
  it('retains extraction failures even when the remaining pair agrees', () => {
    expect(
      evaluateConsensus([
        { streamId: 1, fingerprint: a },
        { streamId: 2, fingerprint: a },
        { streamId: 3, error: 'failure' },
      ]),
    ).toMatchObject({
      status: 'inconclusive',
      consensusCluster: [1, 2],
      failures: [{ streamId: 3 }],
    });
  });
  it('requires the outlier threshold as well as majority agreement', () => {
    const mixed = {
      ...a,
      frames: a.frames.map((frame, i) => ({
        rms: 0.55 * frame.rms + 0.835 * b.frames[i]!.rms,
        zcr: 0.55 * frame.zcr + 0.835 * b.frames[i]!.zcr,
        flux: 0.55 * frame.flux + 0.835 * b.frames[i]!.flux,
      })),
    };
    const sim = compareFingerprints(a, mixed).similarity;
    expect(sim).toBeGreaterThan(0.4);
    expect(sim).toBeLessThan(0.65);
    expect(
      evaluateConsensus([
        { streamId: 1, fingerprint: a },
        { streamId: 2, fingerprint: a },
        { streamId: 3, fingerprint: mixed },
      ]),
    ).toMatchObject({ status: 'inconclusive', outliers: [] });
  });
  it('aligns nonperiodic audio near the supported two-second delay', () => {
    const delayed = { ...a, frames: [...b.frames.slice(0, 36), ...a.frames.slice(0, -36)] };
    expect(compareFingerprints(a, delayed)).toMatchObject({
      matched: true,
      similarity: 1,
      offsetSeconds: 1.8,
    });
  });
  it('confirms agreement and reports divergence only with a clear majority', () => {
    expect(
      evaluateConsensus([
        { streamId: 1, fingerprint: a },
        { streamId: 2, fingerprint: a },
      ]).status,
    ).toBe('confirmed');
    expect(
      evaluateConsensus([
        { streamId: 1, fingerprint: a },
        { streamId: 2, fingerprint: a },
        { streamId: 3, fingerprint: b },
      ]),
    ).toMatchObject({ status: 'divergent', outliers: [{ streamId: 3 }] });
  });
  it('reports a partial verdict when one pair agrees among four', () => {
    // The shape a multi-provider channel actually produces live: two feeds
    // share a broadcast and the other two agree with nobody. The old
    // all-or-nothing rule returned an empty cluster here, and the run's one
    // solid finding vanished behind "inconclusive".
    const c = features(77);
    expect(
      evaluateConsensus([
        { streamId: 1, fingerprint: a },
        { streamId: 2, fingerprint: a },
        { streamId: 3, fingerprint: b },
        { streamId: 4, fingerprint: c },
      ]),
    ).toMatchObject({ status: 'partial', consensusCluster: [1, 2], outliers: [] });
  });
  it('reads the strongest pair once despite mirrored keys', () => {
    expect(strongestPair({ '3:4': 0.2, '4:3': 0.2, '1:2': 0.984, '2:1': 0.984 })).toEqual({
      a: 1,
      b: 2,
      similarity: 0.984,
    });
    expect(strongestPair({})).toBeNull();
  });
  it('describes a report in one loggable line', () => {
    expect(
      describeConsensus({
        status: 'partial',
        failures: [],
        analyzedCount: 4,
        consensusCluster: [1, 2],
        outliers: [],
        pairwise: { '1:2': 0.984, '2:1': 0.984 },
      }),
    ).toBe('partial -- 2 of 4 feeds agree, rest unverified (best pair 1:2 at 0.984)');
    expect(
      describeConsensus({
        status: 'divergent',
        failures: [{ streamId: 4, reason: 'timeout' }],
        analyzedCount: 3,
        consensusCluster: [1, 2],
        outliers: [{ streamId: 3, similarityToCluster: 0.2, reason: 'divergent' }],
        pairwise: { '1:2': 0.9, '2:1': 0.9 },
      }),
    ).toBe(
      'divergent -- 1 outlier(s) against a 2-feed majority (best pair 1:2 at 0.900), 1 failed extraction',
    );
  });
});

describe('capture scheduling', () => {
  it('holds extraction to two in flight and never queues feeds past the cap', async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const pending = checkStreamConsensus(
      Array.from({ length: 5 }, (_, id) => ({ id, url: String(id) })),
      {
        extractPcm: async (url, options) => {
          started.push(url);
          expect(options.seconds).toBe(8);
          await new Promise<void>((resolve) => releases.push(resolve));
          return Buffer.alloc(0);
        },
      },
    );
    // The default throttle starts the first two candidates and goes no
    // further until one lands -- all four at once was the behaviour the
    // option's name promised to prevent. The scheduler hands out its slots
    // on its first tick, so give it one before reading what started.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(['0', '1']);
    releases.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(['0', '1', '2']);
    releases.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).toEqual(['0', '1', '2', '3']);
    // The fifth feed is past the candidate cap: freeing every slot must not
    // start it in a later batch. The cap skips; it does not queue.
    for (const release of releases.splice(0)) release();
    const report = await pending;
    expect(started).toEqual(['0', '1', '2', '3']);
    expect(report.status).toBe('inconclusive');
    expect(report.failures).toHaveLength(5);
  });
});

/**
 * Speech-like and aperiodic, so a lag has one right answer. `generatePcm`'s
 * modulated tone repeats every cycle of its envelope and would match at any
 * multiple of that period.
 */
function broadcastPcm(seconds: number, seed = 7): Buffer {
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const numSamples = Math.floor(seconds * SAMPLE_RATE);
  const out = new Float32Array(numSamples);
  const twoPi = 2 * Math.PI;
  const place = (start: number, dur: number, fn: (x: number) => number) => {
    const first = Math.round(start * SAMPLE_RATE);
    const count = Math.round(dur * SAMPLE_RATE);
    for (let i = 0; i < count && first + i < numSamples; i++)
      out[first + i]! += fn(i / SAMPLE_RATE);
  };
  let t = 0.2;
  while (t < seconds) {
    const syllables = 1 + Math.floor(random() * 8);
    for (let s = 0; s < syllables && t < seconds; s++) {
      const dur = 0.08 + random() * 0.27;
      const f0 = 85 + random() * 160;
      const amp = 0.3 + random() * 0.5;
      const phase = [random(), random(), random(), random()].map((p) => p * twoPi);
      place(t, dur, (x) => {
        const envelope = Math.min(1, x * 70) * (0.35 + 0.65 * Math.exp(-x * 6));
        let harmonic = 0;
        for (let h = 1; h <= 4; h++)
          harmonic += (1 / h) * Math.sin(twoPi * f0 * h * x + phase[h - 1]!);
        return amp * 0.5 * envelope * harmonic;
      });
      t += dur + 0.02 + random() * 0.1;
    }
    t += random() < 0.04 ? 1.5 + random() * 1.5 : 0.15 + random() * 1.2;
  }
  // Every real capture carries a noise floor. Without one, zero crossings in
  // the quiet frames of the clean feed follow its tone and those of the noisy
  // feed follow the noise, and the zero-crossing feature anti-correlates.
  for (let i = 0; i < numSamples; i++) out[i] = out[i]! + (random() - 0.5) * 0.008;
  return toPcm(out, 1, 0, 0, seed);
}

/** Apply what a second provider does to the same audio: level, bandwidth, noise. */
function toPcm(
  samples: Float32Array,
  gain: number,
  noise: number,
  lowpassHz: number,
  seed: number,
): Buffer {
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000 - 0.5;
  };
  const buf = Buffer.alloc(samples.length * 2);
  let smoothed = 0;
  const decay = lowpassHz ? Math.exp((-2 * Math.PI * lowpassHz) / SAMPLE_RATE) : 0;
  for (let i = 0; i < samples.length; i++) {
    let x = samples[i]! * gain + random() * noise;
    if (lowpassHz) {
      smoothed = (1 - decay) * x + decay * smoothed;
      x = smoothed;
    }
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x * 32767))), i * 2);
  }
  return buf;
}

const cut = (pcm: Buffer, startSeconds: number, seconds: number): Buffer =>
  pcm.subarray(
    Math.round(startSeconds * SAMPLE_RATE) * 2,
    Math.round((startSeconds + seconds) * SAMPLE_RATE) * 2,
  );

/** A second provider's version of a stretch: half as loud, band-limited, noisier. */
const impaired = (pcm: Buffer, startSeconds: number, seconds: number, seed = 99): Buffer => {
  const slice = cut(pcm, startSeconds, seconds);
  const samples = new Float32Array(slice.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = slice.readInt16LE(i * 2) / 32768;
  return toPcm(samples, 0.5, 0.02, 3500, seed);
};

describe('feed alignment', () => {
  const source = broadcastPcm(240);
  const fingerprint = (pcm: Buffer) => computeAudioFingerprint(pcm);
  const capture = Math.round(FEED_ALIGNMENT.maxLagSeconds + 2 * FEED_ALIGNMENT.minOverlapSeconds);

  it('finds a feed tens of seconds behind where the two-second search does not', () => {
    const a = fingerprint(cut(source, 100, capture));
    const b = fingerprint(impaired(source, 88, capture));
    expect(compareFingerprints(a, b).matched).toBe(false);
    const aligned = alignFingerprints(a, b, FEED_ALIGNMENT);
    expect(aligned).toMatchObject({ matched: true, slices: { total: 9, agreeing: 9 } });
    expect(aligned.overlapSeconds).toBeCloseTo(48, 1);
    expect(aligned).not.toHaveProperty('uncertain');
    expect(aligned.offsetSeconds).toBeCloseTo(12, 1);
    expect(aligned.similarity).toBeGreaterThan(0.9);
    // The sign is the answer to "which is ahead": B reaches A's audio 12 s later.
    expect(alignFingerprints(b, a, FEED_ALIGNMENT).offsetSeconds).toBeCloseTo(-12, 1);
  });

  it('refuses to score shared audio shorter than the minimum', () => {
    // 40 s apart with 45 s captures leaves 5 s in common. The historic 0.75 s
    // minimum matches on it, a stretch a chance correlation can cover. The
    // check does not score the pair at all: 45 s cannot test 40 s of lag while
    // keeping 10 s in common, and scoring only the lags that fit would read as
    // "different audio" for a feed the range never reached.
    const a = fingerprint(cut(source, 100, 45));
    const b = fingerprint(impaired(source, 60, 45));
    expect(alignFingerprints(a, b, { maxLagSeconds: 40 })).toMatchObject({
      matched: true,
      offsetSeconds: 40,
    });
    expect(alignFingerprints(a, b, FEED_ALIGNMENT)).toMatchObject({
      matched: false,
      reason: 'overlap',
    });
    // Long enough to test the whole range, the same lag matches: 52 s leaves
    // 12 s in common at 40 s.
    expect(
      alignFingerprints(
        fingerprint(cut(source, 100, 52)),
        fingerprint(impaired(source, 60, 52)),
        FEED_ALIGNMENT,
      ),
    ).toMatchObject({ matched: true, offsetSeconds: 40 });
    // A capture cut short by a timeout is a shorter capture. Captured at the
    // same time as a full one, it is refused for the same reason, whatever
    // the milliseconds between their starts round to: a 30 s capture of a feed
    // 12 s behind would otherwise be scored on lags -40 to +20 s alone.
    const cutShort = fingerprint(impaired(source, 88, 30));
    expect(
      alignFingerprints(fingerprint(cut(source, 100, 60)), cutShort, FEED_ALIGNMENT),
    ).toMatchObject({ matched: false, reason: 'overlap' });
    expect(
      alignFingerprints(fingerprint(cut(source, 100, 60)), cutShort, {
        ...FEED_ALIGNMENT,
        skewSeconds: 0.02,
      }),
    ).toMatchObject({ matched: false, reason: 'overlap' });
    // Captures too short to share the minimum anywhere are not compared at all.
    expect(
      alignFingerprints(
        fingerprint(cut(source, 100, 8)),
        fingerprint(impaired(source, 88, 8)),
        FEED_ALIGNMENT,
      ),
    ).toMatchObject({
      matched: false,
      reason: 'overlap',
    });
  });

  it('keeps a match through a local ad break on one feed', () => {
    const a = fingerprint(cut(source, 100, capture));
    const withAds = Buffer.from(impaired(source, 88, capture));
    // Twenty seconds of B's capture carry its own adverts instead of the shared programme.
    impaired(source, 200, 20, 5).copy(withAds, 20 * SAMPLE_RATE * 2);
    const aligned = alignFingerprints(a, fingerprint(withAds), FEED_ALIGNMENT);
    expect(aligned).toMatchObject({ matched: true });
    expect(aligned.offsetSeconds).toBeCloseTo(12, 1);
    expect(aligned.slices.agreeing).toBeGreaterThanOrEqual(3);
    expect(aligned.slices.agreeing).toBeLessThan(aligned.slices.total);
    expect(aligned.similarity).toBeGreaterThan(0.8);
  });

  it('withholds the lag when the audio repeats', () => {
    // A kick every half second under two alternating notes: every multiple of
    // the period lines up as well as the true lag, and so does an unrelated stretch.
    const music = new Float32Array(120 * SAMPLE_RATE);
    for (let i = 0; i < music.length; i++) {
      const t = i / SAMPLE_RATE;
      const beat = t % 0.5;
      const note = Math.floor(t / 0.5) % 4 < 2 ? 220 : 330;
      const bar = t % 1;
      let melody = 0;
      for (let h = 1; h <= 5; h += 2) melody += (1 / h) * Math.sin(2 * Math.PI * note * h * bar);
      music[i] =
        Math.sin(2 * Math.PI * 55 * beat) * Math.exp(-beat * 18) * 0.9 +
        0.3 * melody * Math.exp(-bar * 2);
    }
    const bed = toPcm(music, 1, 0, 0, 3);
    const a = fingerprint(cut(bed, 30, 52));
    for (const start of [37, 61]) {
      const aligned = alignFingerprints(a, fingerprint(cut(bed, start, 52)), FEED_ALIGNMENT);
      expect(aligned.matched).toBe(true);
      expect(aligned.uncertain).toBe('repetitive');
      expect(aligned.runnerUp).toBeGreaterThan(0.85);
    }
    // Varied audio under the same beat has one right answer.
    const varied = fingerprint(impaired(source, 100, capture));
    const aligned = alignFingerprints(
      fingerprint(cut(source, 88, capture)),
      varied,
      FEED_ALIGNMENT,
    );
    expect(aligned.runnerUp).toBeLessThan(aligned.similarity - FEED_ALIGNMENT.minPeakMargin);
  });

  it('searches where two captures that did not start together can meet', () => {
    const a = fingerprint(cut(source, 100, capture));
    // B's capture began 8 s after A's and B runs 38 s ahead: its first audio
    // is A's audio from 46 s in, an offset outside the 40 s lag range until
    // the range is shifted by the stagger.
    const b = fingerprint(impaired(source, 146, capture));
    expect(alignFingerprints(a, b, FEED_ALIGNMENT).matched).toBe(false);
    const aligned = alignFingerprints(a, b, { ...FEED_ALIGNMENT, skewSeconds: 8 });
    expect(aligned).toMatchObject({ matched: true });
    expect(aligned.offsetSeconds).toBeCloseTo(-46, 1);
    // Started 45 s apart, the two were not open together long enough to test
    // every lag in range, so the pair is not compared at all rather than
    // scored on the lags that happened to fit.
    expect(alignFingerprints(a, b, { ...FEED_ALIGNMENT, skewSeconds: 45 })).toMatchObject({
      matched: false,
      reason: 'overlap',
    });
  });

  it('reports the lag between matching feeds and names the one that is ahead', () => {
    const inputs = [
      { streamId: 1, fingerprint: fingerprint(cut(source, 100, capture)), startedAt: 1_000 },
      { streamId: 2, fingerprint: fingerprint(impaired(source, 88, capture)), startedAt: 1_400 },
      { streamId: 3, fingerprint: fingerprint(impaired(source, 70, capture)), startedAt: 900 },
    ];
    for (const order of [inputs, [...inputs].reverse()]) {
      const report = evaluateConsensus(order, undefined, FEED_ALIGNMENT);
      expect(report.status).toBe('confirmed');
      // A capture that began later was read against a live edge that had
      // moved on, so its offset understates the other feed's lead by the gap:
      // feed 2 began 0.4 s after feed 1, and feed 3 0.1 s before it.
      expect(report.lags).toEqual({ '1:2': 12.4, '1:3': 29.9, '2:3': 17.5 });
      expect(report.leading).toEqual({ streamId: 1, minSeconds: 12.4, maxSeconds: 29.9 });
      expect(report.comparisons?.['1:2']).toMatchObject({ matched: true, offsetSeconds: 12 });
    }
  });

  it('leaves feeds in step without a leader', () => {
    const same = fingerprint(cut(source, 100, capture));
    const report = evaluateConsensus(
      [
        { streamId: 1, fingerprint: same, startedAt: 0 },
        { streamId: 2, fingerprint: same, startedAt: 0 },
      ],
      undefined,
      FEED_ALIGNMENT,
    );
    expect(report.status).toBe('confirmed');
    expect(report.lags).toEqual({ '1:2': 0 });
    expect(report.leading).toBeUndefined();
  });

  it('reports a feed captured too late as not compared, not as divergent', () => {
    const a = fingerprint(cut(source, 100, capture));
    // Captured 70 s after A, so the two share two seconds of broadcast.
    const b = fingerprint(impaired(source, 158, capture));
    const report = evaluateConsensus(
      [
        { streamId: 1, fingerprint: a, startedAt: 0 },
        { streamId: 2, fingerprint: b, startedAt: 70_000 },
        { streamId: 3, fingerprint: fingerprint(cut(source, 100, capture)), startedAt: 10 },
      ],
      undefined,
      FEED_ALIGNMENT,
    );
    expect(report.status).toBe('inconclusive');
    expect(report.consensusCluster).toEqual([1, 3]);
    expect(report.outliers).toEqual([]);
    expect(report.comparisons?.['1:2']).toMatchObject({ reason: 'overlap' });
    expect(report.pairwise).not.toHaveProperty('1:2');
    expect(report.failures).toEqual([
      {
        streamId: 2,
        name: undefined,
        reason: 'Too little audio in common with the other feeds to compare',
      },
    ]);
    expect(report.analyzedCount).toBe(2);
  });

  it('keeps a lag out of a report when the pair is repetitive', () => {
    const report = evaluateConsensus(
      [
        { streamId: 1, fingerprint: fingerprint(cut(broadcastPcm(8, 1), 0, 8)), startedAt: 0 },
        { streamId: 2, fingerprint: fingerprint(cut(broadcastPcm(8, 1), 0, 8)), startedAt: 0 },
      ],
      undefined,
      { minPeakMargin: 10 },
    );
    expect(report.consensusCluster).toEqual([1, 2]);
    expect(report.comparisons?.['1:2']?.uncertain).toBe('repetitive');
    expect(report.lags).toEqual({});
    expect(report.leading).toBeUndefined();
  });

  it('describes the lead in the log line', () => {
    const base = {
      status: 'confirmed' as const,
      failures: [],
      analyzedCount: 2,
      consensusCluster: [1, 2],
      outliers: [],
      pairwise: { '1:2': 0.99, '2:1': 0.99 },
    };
    expect(describeConsensus({ ...base, lags: { '1:2': 0 } })).toBe(
      'confirmed -- all 2 feeds agree (best pair 1:2 at 0.990, no feed clearly ahead)',
    );
    expect(
      describeConsensus({
        ...base,
        lags: { '1:2': 12 },
        leading: { streamId: 1, minSeconds: 12, maxSeconds: 12 },
      }),
    ).toBe('confirmed -- all 2 feeds agree (best pair 1:2 at 0.990, feed 1 ahead by 12 to 12 s)');
  });

  describe('capture scheduling by lane', () => {
    it('captures a feed only on a lane with a spare connection', async () => {
      const report = await checkStreamConsensus(
        [
          { id: 1, url: 'http://stream/1', providerId: 10, profileId: 0 },
          { id: 2, url: 'http://stream/2', providerId: 11, profileId: 0 },
        ],
        {
          limits: new Map([
            ['10:0', 1],
            ['11:0', 0],
          ]),
          extractPcm: async () => cut(source, 100, 8),
        },
      );
      expect(report.failures).toEqual([
        { streamId: 2, name: undefined, reason: 'No spare provider connection to sample audio' },
      ]);
    });

    it('never exceeds a lane, so a one-connection lane captures its feeds in turn', async () => {
      const inFlight = new Map<string, number>();
      const peak = new Map<string, number>();
      const report = await checkStreamConsensus(
        [
          { id: 1, url: 'http://stream/1', providerId: 10, profileId: 0 },
          { id: 2, url: 'http://stream/2', providerId: 10, profileId: 0 },
          { id: 3, url: 'http://stream/3', providerId: 11, profileId: 0 },
        ],
        {
          limits: new Map([
            ['10:0', 1],
            ['11:0', 1],
          ]),
          maxConcurrent: 3,
          extractPcm: async (url) => {
            const lane = url.endsWith('/3') ? '11' : '10';
            inFlight.set(lane, (inFlight.get(lane) ?? 0) + 1);
            peak.set(lane, Math.max(peak.get(lane) ?? 0, inFlight.get(lane)!));
            await new Promise((resolve) => setTimeout(resolve, 5));
            inFlight.set(lane, inFlight.get(lane)! - 1);
            return cut(source, 100, 8);
          },
        },
      );
      expect([...peak]).toEqual([
        ['10', 1],
        ['11', 1],
      ]);
      expect(report.analyzedCount).toBe(3);
    });

    it('aligns with the given options and corrects for staggered starts', async () => {
      // One connection on the lane, so B's capture begins when A's ends,
      // about 0.1 s later: B's first audio is then A's audio from 11.9 s in.
      const report = await checkStreamConsensus(
        [
          { id: 1, url: 'http://stream/a', name: 'A', providerId: 10, profileId: 0 },
          { id: 2, url: 'http://stream/b', name: 'B', providerId: 10, profileId: 0 },
        ],
        {
          limits: new Map([['10:0', 1]]),
          sampleSeconds: 60,
          alignment: FEED_ALIGNMENT,
          extractPcm: async (url) => {
            if (url.endsWith('/b')) return impaired(source, 88.1, 60);
            await new Promise((resolve) => setTimeout(resolve, 100));
            return cut(source, 100, 60);
          },
        },
      );
      expect(report.status).toBe('confirmed');
      expect(report.comparisons?.['1:2']).toMatchObject({ matched: true, offsetSeconds: 11.9 });
      // The stagger is added to the offset: B is 12 s behind, not 11.9.
      expect(report.lags?.['1:2']).toBeCloseTo(12, 0);
      expect(report.leading?.streamId).toBe(1);
    });
  });
});
