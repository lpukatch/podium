import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SoakResult } from './probe';
import {
  observeSoakContent,
  type SoakContentEvidence,
  type SoakContentObservation,
  summarizeSoakContent,
} from './soak-content';
import {
  CONFIRMATION_SOAK_REASON,
  EVENT_SOAK_REASON,
  RECOVERY_SOAK_REASON,
  targetedSoakPriority,
  targetedSoakReason,
} from './soak-plan';
import { SoakVisualMonitor } from './soak-visual';
import { Store } from './store';

const MINUTE = 60_000;
const BASE = Date.UTC(2026, 11, 19);
const ANIMATION = [20, 65, 110, 160, 210];
let seed = 342;
const MOVING = Array.from({ length: 125 }, () => {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return seed % 233;
});

function repeat(cycle: number[], count: number) {
  return Array.from({ length: count }, () => cycle).flat();
}

function sample(levels: number[], minute: number, step = 1): SoakContentObservation {
  const monitor = new SoakVisualMonitor();
  for (const [index, level] of levels.entries()) {
    monitor.timestamp(index * step);
    monitor.write(Uint8Array.from({ length: 72 }, (_, pixel) => level + (pixel % 9)));
  }
  const endedAt = BASE + minute * MINUTE;
  return {
    id: `observation-${minute}`,
    startedAt: endedAt - levels.length * step * 1000,
    endedAt,
    coverage: monitor.result(),
    candidates: monitor.candidates,
    reconnected: false,
  };
}

function record(observations: SoakContentObservation[]) {
  return observations.reduce<SoakContentEvidence | undefined>(observeSoakContent, undefined)!;
}

describe('independent soak content observations', () => {
  it('keeps a static holding screen separate from a later animated repeat', () => {
    const both = sample([...Array(32).fill(85), ...repeat(ANIMATION, 8)], 2);
    expect(record([both])).toMatchObject({
      freeze: { confirmed: false },
      loop: { confirmed: false },
    });
    const animation = sample(repeat(ANIMATION, 8), 8);
    expect(record([both, animation])).toMatchObject({ loop: { confirmed: true } });
    expect(record([both, animation]).freeze).toBeUndefined();
    const still = sample(Array(32).fill(86), 8);
    expect(record([both, still])).toMatchObject({ freeze: { confirmed: true } });
    expect(record([both, still]).loop).toBeUndefined();
  });

  it('requires compatible periods and matching content across phase shifts and fractional periods', () => {
    const first = sample(repeat(ANIMATION, 8), 2, 1.04);
    const shifted = sample(repeat([110, 160, 210, 20, 65], 8), 8, 1.03);
    expect(record([first, shifted]).loop).toMatchObject({
      confirmed: true,
      candidate: { periodSeconds: expect.closeTo(5.15) },
    });
    const other = sample(repeat([38, 82, 127, 181, 228], 8), 8);
    const slower = sample(repeat([...ANIMATION, 200, 35, 128], 6), 8);
    for (const candidate of [other, slower]) {
      expect(record([first, candidate]).loop?.confirmed).toBe(false);
    }
  });

  it.each(['repeated advert', 'goal replay'])('leaves a brief %s unconfirmed', () => {
    const clip = repeat(ANIMATION, 2);
    const first = sample([...clip, ...MOVING], 2);
    const adjacent = sample([...clip, ...MOVING], 5);
    expect(record([first, adjacent]).loop?.confirmed).toBe(false);
    const live = sample(MOVING, 8);
    expect(summarizeSoakContent(record([first, adjacent, live]), live.endedAt).state).toBe('clear');
  });

  it('does not confirm different halftime and countdown screens or motion', () => {
    const halftime = sample(Array(40).fill(70), 2);
    const differentSlate = sample(Array(40).fill(130), 8);
    expect(record([halftime, differentSlate]).freeze?.confirmed).toBe(false);
    const countdown = sample(
      Array.from({ length: 40 }, (_, i) => i * 6),
      14,
    );
    expect(record([halftime, differentSlate, countdown]).freeze).toBeUndefined();
    expect(record([countdown]).loop).toBeUndefined();
  });

  it('ignores duplicate and overlapping windows and requires enough media in both checks', () => {
    const short = sample(repeat(ANIMATION, 2), 2);
    const long = sample(repeat(ANIMATION, 9), 8);
    const before = record([short, long]);
    expect(before.loop?.confirmed).toBe(false);
    expect(observeSoakContent(before, long)).toBe(before);
    expect(observeSoakContent(before, { ...long, id: 'overlap', endedAt: long.endedAt + 1 })).toBe(
      before,
    );
    expect(record([short, long, sample(repeat(ANIMATION, 9), 14)]).loop?.confirmed).toBe(true);
  });

  it('requires two adequate clean checks and expires during an outage', () => {
    const cycle = MOVING.slice(0, 40);
    const first = sample(repeat(cycle, 3), 2);
    const confirmed = sample(repeat(cycle, 3), 8);
    const short = sample(MOVING.slice(0, 46), 14);
    const busy = sample([], 16);
    const reconnect = { ...sample(MOVING, 18), reconnected: true };
    const clean = sample(MOVING, 24);
    const prefix = [first, confirmed, short, busy, reconnect, clean];
    expect(record(prefix.slice(0, -1)).loop).toMatchObject({ confirmed: true, cleanChecks: 0 });
    const recovering = record(prefix);
    expect(summarizeSoakContent(recovering, clean.endedAt).state).toBe('recovering');
    expect(observeSoakContent(recovering, clean)).toBe(recovering);
    expect(summarizeSoakContent(recovering, BASE + 38 * MINUTE).state).toBe('unknown');
    const live = sample(MOVING, 30);
    expect(summarizeSoakContent(record([...prefix, live]), live.endedAt).state).toBe('clear');
  });

  it('resets recovery when the same fault returns', () => {
    const still = (minute: number) => sample(Array(40).fill(85), minute);
    const observations = [still(2), still(8), sample(MOVING, 14), still(20)];
    expect(summarizeSoakContent(record(observations), BASE + 20 * MINUTE).state).toBe('confirmed');
  });

  it('backs off persistent matches, keeps the original expiry and prioritizes live screening', () => {
    const still = (minute: number) => sample(Array(40).fill(85), minute);
    const confirmed = record([still(2), still(8), still(14)]);
    const last = {
      streamId: 1,
      completedAt: confirmed.endedAt,
      heldMs: 40_000,
      drops: 0,
      failedDials: 0,
      unreachable: false,
      contentHealth: summarizeSoakContent(confirmed, confirmed.endedAt),
    };
    expect(targetedSoakReason(last, BASE + 19 * MINUTE, BASE, false, false)).toBeUndefined();
    const recovery = targetedSoakReason(last, BASE + 24 * MINUTE, BASE, false, false);
    expect(recovery).toBe(RECOVERY_SOAK_REASON);
    const screening = targetedSoakReason(undefined, BASE + 24 * MINUTE, BASE, false);
    expect(
      [recovery!, screening!].sort((a, b) => targetedSoakPriority(a) - targetedSoakPriority(b)),
    ).toEqual([EVENT_SOAK_REASON, RECOVERY_SOAK_REASON]);
    const stillFaulted = observeSoakContent(confirmed, still(25))!;
    expect(summarizeSoakContent(stillFaulted, BASE + 37 * MINUTE).freeze).toMatchObject({
      state: 'confirmed',
      observedAt: BASE + 25 * MINUTE,
      expiresAt: BASE + 38 * MINUTE,
    });
    expect(summarizeSoakContent(stillFaulted, BASE + 38 * MINUTE).state).toBe('unknown');
  });

  it('starts a new suspicion when a confirmed freeze changes to a different picture', () => {
    const original = Array(40).fill(85);
    const evidence = record([
      sample(original, 2),
      sample(original, 8),
      sample(MOVING, 14),
      sample(Array(49).fill(175), 20),
    ]);
    expect(summarizeSoakContent(evidence, evidence.endedAt).freeze).toMatchObject({
      state: 'suspected',
      observedAt: BASE + 20 * MINUTE,
      seconds: 48,
    });
  });

  it('rechecks a fresh raw candidate after old evidence without reusing a folded observation', () => {
    const observation = sample(Array(40).fill(85), 2);
    const last = {
      streamId: 1,
      completedAt: BASE + 30 * MINUTE,
      heldMs: 40_000,
      drops: 1,
      failedDials: 0,
      unreachable: false,
      diagnostics: {
        videoCoverage: observation.coverage,
        visual: { kind: 'freeze', seconds: 39 } as const,
      },
      contentHealth: summarizeSoakContent(record([observation]), BASE + 33 * MINUTE),
    };
    expect(
      targetedSoakReason(
        { ...last, observationId: 'fresh' },
        BASE + 33 * MINUTE,
        BASE,
        false,
        false,
      ),
    ).toBe(CONFIRMATION_SOAK_REASON);
    expect(
      targetedSoakReason(
        { ...last, observationId: observation.id },
        BASE + 33 * MINUTE,
        BASE,
        false,
        false,
      ),
    ).toBeUndefined();
  });

  it('persists across restart, schedules independent rechecks and resets on identity change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-content-'));
    const db = join(dir, 'state.sqlite');
    let store = new Store(db);
    const identity = new Map([[1, { streamHash: 'old' }]]);
    const save = (
      observation: SoakContentObservation | undefined,
      hash: string,
      minute: number,
      contentContext?: string,
    ) => {
      vi.setSystemTime(BASE + minute * MINUTE);
      const result: SoakResult = {
        legs: [],
        heldMs: 40_000,
        drops: 0,
        failedDials: 0,
        unreachable: false,
        stopped: false,
        diagnostics: { videoCoverage: observation?.coverage, contentContext },
        contentObservation: observation,
      };
      store.finishSoak(1, result, undefined, hash);
    };
    const last = () => store.soakResults([1], identity).get(1);
    try {
      const freeze = (minute: number) => sample(Array(40).fill(81), minute);
      save(freeze(2), 'old', 2);
      expect(targetedSoakReason(last(), BASE + 6 * MINUTE, undefined, true)).toBeUndefined();
      expect(targetedSoakReason(last(), BASE + 7 * MINUTE, undefined, true)).toBe(
        CONFIRMATION_SOAK_REASON,
      );
      store.close();
      store = new Store(db);
      save(freeze(8), 'old', 8);
      expect(last()?.contentHealth?.state).toBe('confirmed');
      expect(JSON.stringify(last())).not.toContain('signature');
      expect(targetedSoakReason(last(), BASE + 13 * MINUTE, BASE, false, false)).toBe(
        RECOVERY_SOAK_REASON,
      );
      expect(
        targetedSoakReason(last(), BASE + 13 * MINUTE, BASE + 9 * MINUTE, false, false),
      ).toBeUndefined();
      identity.set(1, { streamHash: 'new' });
      expect(last()).toBeUndefined();
      save(undefined, 'new', 10);
      save(freeze(16), 'new', 16);
      expect(last()?.contentHealth?.state).toBe('suspected');
      // Fresh observations for one stream cannot confirm a fault across
      // fixtures, even if the pattern and physical stream did not change.
      save(freeze(22), 'new', 22, 'fixture-a');
      expect(last()?.contentHealth?.state).toBe('suspected');
      save(freeze(28), 'new', 28, 'fixture-b');
      expect(last()?.contentHealth?.state).toBe('suspected');
      save(freeze(34), 'new', 34, 'fixture-b');
      expect(last()?.contentHealth?.state).toBe('confirmed');
      vi.setSystemTime(BASE + 65 * MINUTE);
      expect(last()?.contentHealth?.state).toBe('unknown');
    } finally {
      store.close();
      vi.useRealTimers();
      rmSync(dir, { recursive: true });
    }
  });
});
