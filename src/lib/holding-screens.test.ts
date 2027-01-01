import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeContent } from './content-display';
import { HOLDING_SAMPLE_TTL_MS, holdingFingerprint, matchesHoldingScreen } from './holding-screens';
import type { SoakResult } from './probe';
import { SCREEN_HEIGHT, SCREEN_REVIEW_TTL_MS, SCREEN_WIDTH } from './screen-capture';
import { SOAK_CONTENT_EXPIRY_MS, SOAK_CONTENT_RETRY_MS } from './soak-content';
import { CONFIRMATION_SOAK_REASON, targetedSoakCheck } from './soak-plan';
import { SoakVisualMonitor } from './soak-visual';
import { Store } from './store';

const BASE = Date.UTC(2026, 11, 19);
const USA = 101;
const ESPN = 202;

function artwork(seed: number) {
  return Uint8Array.from({ length: 72 }, () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return 32 + ((seed >>> 24) % 192);
  });
}

function noisy(frame: Uint8Array) {
  return frame.map((pixel, index) => pixel + 7 + (index % 5) - 2);
}

function still(frame: Uint8Array, count = 24) {
  return Array.from({ length: count }, () => frame);
}

function monitor(frames: Uint8Array[]) {
  const sampler = new SoakVisualMonitor(true);
  for (const [index, frame] of frames.entries()) {
    sampler.timestamp(index);
    sampler.write(frame);
  }
  return sampler;
}

function finished(frames: Uint8Array[], endedAt: number): SoakResult {
  const sampler = monitor(frames);
  return {
    heldMs: frames.length * 1000,
    drops: 0,
    failedDials: 0,
    unreachable: false,
    stopped: false,
    legs: [],
    diagnostics: { videoCoverage: sampler.result(), visual: sampler.finding },
    contentObservation: {
      id: String(endedAt),
      startedAt: endedAt - frames.length * 1000,
      endedAt,
      coverage: sampler.result(),
      candidates: sampler.candidates,
      holdingSample: sampler.holdingSample,
      reconnected: false,
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe('holding screen fingerprints', () => {
  it('matches a static reference across encoding noise and brightness shifts', () => {
    const slate = artwork(196);
    const reference = holdingFingerprint(monitor(still(slate)).holdingSample!)!;
    expect(reference.kind).toBe('static');
    expect(matchesHoldingScreen(reference, monitor(still(noisy(slate))).holdingSample!)).toBe(true);
  });

  it('rejects different and similar artwork, logo-only overlap, and a transition to live video', () => {
    const slate = artwork(196);
    const other = artwork(835);
    const lookalike = slate.map((pixel, i) => (i % 9 >= 4 && i >= 36 ? other[i]! : pixel));
    const logoOnly = Array.from({ length: 24 }, (_, frame) =>
      artwork(frame + 400).map((pixel, i) => (i % 9 < 4 && i < 36 ? slate[i]! : pixel)),
    );
    const reference = holdingFingerprint(monitor(still(slate)).holdingSample!)!;
    for (const negative of [
      still(other),
      still(lookalike),
      logoOnly,
      [...still(slate, 23), other],
      still(new Uint8Array(72)),
      still(new Uint8Array(72).fill(100)),
    ]) {
      expect(matchesHoldingScreen(reference, monitor(negative).holdingSample!)).toBe(false);
    }
    expect(
      holdingFingerprint(monitor(still(new Uint8Array(72).fill(100))).holdingSample!),
    ).toBeUndefined();
  });

  it('recognizes an ordered animation after 8 frames versus 60 for a 30-second repeat', () => {
    const cycle = Array.from({ length: 30 }, (_, index) => artwork(index + 90));
    const reference = holdingFingerprint(monitor(cycle).holdingSample!)!;
    expect(reference.kind).toBe('animated');
    const shifted = cycle.slice(8, 16).map(noisy);
    expect(matchesHoldingScreen(reference, monitor(shifted.slice(1)).holdingSample!)).toBe(false);
    expect(matchesHoldingScreen(reference, monitor(shifted).holdingSample!)).toBe(true);
    expect(matchesHoldingScreen(reference, monitor(shifted.toReversed()).holdingSample!)).toBe(
      false,
    );
    expect(monitor([...cycle, ...cycle.slice(0, -1)]).finding).toBeUndefined();
    expect(monitor([...cycle, ...cycle]).finding).toMatchObject({
      kind: 'loop',
      periodSeconds: 30,
    });
  });

  it('does not bridge gaps in paired media timestamps', () => {
    const slate = artwork(196);
    const sampler = monitor(still(slate));
    sampler.timestamp(50);
    sampler.write(slate);
    expect(holdingFingerprint(sampler.holdingSample!)).toBeUndefined();
  });
});

describe('holding screen review and follow-up', () => {
  it('keeps a still thumbnail for later review even after the picture changes', () => {
    let now = BASE;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const slate = artwork(196);
    const sampler = new SoakVisualMonitor(false, true, () => now);
    const feed = (frame: Uint8Array, timestamp: number) => {
      const pixels = Uint8Array.from({ length: SCREEN_WIDTH * SCREEN_HEIGHT }, (_, i) => {
        const y = Math.floor(i / SCREEN_WIDTH);
        const x = i % SCREEN_WIDTH;
        return frame[Math.floor((y * 8) / SCREEN_HEIGHT) * 9 + Math.floor((x * 9) / SCREEN_WIDTH)]!;
      });
      sampler.write(pixels.subarray(0, 100));
      sampler.write(pixels.subarray(100));
      sampler.timestamp(timestamp);
    };
    for (let i = 0; i < 12; i++) feed(slate, i);
    expect(sampler.screenCapture).toBeUndefined();
    feed(slate, 12);
    now += 1_000;
    feed(artwork(356), 13);
    const capture = sampler.screenCapture!;
    expect(capture.capturedAt).toBe(BASE);
    expect(capture.png.subarray(1, 4).toString()).toBe('PNG');
    expect(matchesHoldingScreen(capture.fingerprint, monitor(still(slate)).holdingSample!)).toBe(
      true,
    );

    const store = new Store(':memory:');
    try {
      const result = finished(still(slate), now);
      result.contentObservation!.screenCapture = capture;
      const source = {
        channel: 'Sports',
        programme: 'Live game',
        stream: 'Main feed',
        provider: 'Provider',
      };
      store.finishSoak(USA, result, undefined, 'usa', { screenSource: source });
      store.finishSoak(ESPN, result, undefined, 'espn', {
        screenSource: { ...source, stream: 'Alternate feed' },
      });
      now += 86_400_000;
      const groups = store.screenReview();
      expect(groups).toHaveLength(1);
      const group = groups[0]!;
      expect(group.captures).toHaveLength(2);
      expect(group.captures[0]).toMatchObject({ ...source, capturedAt: BASE });
      expect(store.screenReviewImage(group.id)).toEqual(capture.png);
      expect(store.screenReview(BASE + SCREEN_REVIEW_TTL_MS)).toEqual([]);
      expect(store.screenReviewImage(group.id, BASE + SCREEN_REVIEW_TTL_MS)).toBeUndefined();
      expect(store.reviewScreen(group.id, 'Regional blackout')).toBe('reviewed');
      expect(store.screenReview()).toEqual([]);
      expect(store.screenReviewImage(group.id)).toBeUndefined();
      expect(store.holdingReferences()).toMatchObject([{ label: 'Regional blackout' }]);
      store.recordSoakResult(ESPN, finished(still(slate), now), 'espn');
      expect(store.soakResults([ESPN]).get(ESPN)?.holdingScreenMatch?.label).toBe(
        'Regional blackout',
      );
    } finally {
      store.close();
    }
  });

  it('saves an approved USA sample, matches ESPN, and stops matching on disable or deletion', () => {
    let now = BASE;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const store = new Store(':memory:');
    try {
      const slate = artwork(196);
      expect(store.needsHoldingSample(USA)).toBe(false);
      const id = store.reportPlayback({ channelId: 1, streamId: USA, symptom: 'holding_screen' });
      expect(store.needsHoldingSample(USA)).toBe(true);
      expect(store.needsHoldingSample(ESPN)).toBe(false);
      const request = store.pendingSoaks()[0]!;
      now += 25_000;
      store.finishSoak(USA, finished(still(slate), now), request, 'usa');
      const [report] = store.playbackReports(1);
      expect(report).toMatchObject({ status: 'complete', holdingSampleAt: now });
      expect(JSON.stringify(report)).not.toMatch(/fingerprint|holdingSample"|regions/);
      expect(store.holdingReferences()).toEqual([]);
      expect(store.rememberHoldingScreen(1, id, now, 'Sling', new Map([[USA, 'changed']]))).toBe(
        'unavailable',
      );
      expect(store.rememberHoldingScreen(1, id, now, 'Sling', new Map([[USA, 'usa']]))).toBe(
        'saved',
      );
      expect(store.rememberHoldingScreen(1, id, now, 'Sling', new Map([[USA, 'usa']]))).toBe(
        'unavailable',
      );
      expect(store.needsHoldingSample(ESPN)).toBe(true);
      const [reference] = store.holdingReferences();
      expect(reference).toMatchObject({ label: 'Sling', enabled: true, lastMatchedAt: null });
      expect(reference).not.toHaveProperty('fingerprint');

      now += 20_000;
      // Eight matching frames provide an advisory match without a freeze verdict.
      store.recordSoakResult(ESPN, finished(still(noisy(slate), 8), now), 'espn');
      const match = store.soakResults([ESPN]).get(ESPN)!;
      expect(match).toMatchObject({
        holdingScreenMatch: { label: 'Sling', observedAt: now },
        contentHealth: { state: 'unknown' },
      });
      expect(describeContent(match, now).findings).toEqual([
        expect.objectContaining({ label: 'Matched holding screen: Sling' }),
      ]);
      expect(store.holdingReferences()[0]?.lastMatchedAt).toBe(now);
      const kickoff = now + SOAK_CONTENT_RETRY_MS + 1000;
      expect(targetedSoakCheck(match, kickoff - 1, undefined, true)).toBeUndefined();
      expect(targetedSoakCheck(match, kickoff, kickoff, false)).toEqual({
        reason: CONFIRMATION_SOAK_REASON,
        dueAt: kickoff,
        expiresAt: now + SOAK_CONTENT_EXPIRY_MS,
      });
      const transitioned = finished([...still(slate, 7), artwork(380)], kickoff + 10_000);
      store.recordSoakResult(ESPN, transitioned, 'espn');
      expect(store.soakResults([ESPN]).get(ESPN)?.holdingScreenMatch).toBeUndefined();

      store.recordSoakResult(ESPN, finished(still(slate, 8), kickoff + 20_000), 'espn');
      expect(store.updateHoldingReference(reference!.id, false)).toBe(true);
      expect(store.soakResults([ESPN]).get(ESPN)?.holdingScreenMatch).toBeUndefined();
      expect(store.needsHoldingSample(ESPN)).toBe(false);
      expect(store.updateHoldingReference(reference!.id, true)).toBe(true);
      expect(store.soakResults([ESPN]).get(ESPN)?.holdingScreenMatch).toBeUndefined();
      expect(store.updateHoldingReference(reference!.id, null)).toBe(true);
      store.recordSoakResult(ESPN, finished(still(slate, 8), kickoff + 30_000), 'espn');
      expect(store.soakResults([ESPN]).get(ESPN)?.holdingScreenMatch).toBeUndefined();
      expect(store.holdingReferences()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('does not let an old sample become a reference', () => {
    let now = BASE;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const store = new Store(':memory:');
    try {
      const id = store.reportPlayback({ channelId: 1, streamId: USA, symptom: 'holding_screen' });
      now += 25_000;
      store.finishSoak(USA, finished(still(artwork(196)), now), store.pendingSoaks()[0], 'usa');
      const capturedAt = now;
      now += HOLDING_SAMPLE_TTL_MS;
      expect(store.playbackReports(1)[0]?.holdingSampleAt).toBeUndefined();
      expect(store.rememberHoldingScreen(1, id, capturedAt, 'Sling', new Map([[USA, 'usa']]))).toBe(
        'unavailable',
      );
    } finally {
      store.close();
    }
  });
});
