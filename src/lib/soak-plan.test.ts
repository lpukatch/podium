/**
 * The soak sweep's two pieces of arithmetic: when it may run, and what it
 * should spend the night on.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CONFIRMATION_SOAK_REASON,
  EVENT_SOAK_REASON,
  laneQuotas,
  makeKickDetector,
  minutesLeftInWindow,
  oneRoundBudgetMs,
  parseSoakWindow,
  planSoaks,
  SOAK_DISPATCH_SLACK_MS,
  type SoakCandidate,
  soakLimits,
  soaksThatFit,
  soakWindowOpen,
  takePerLane,
  targetedSoakCheck,
} from './soak-plan';
import type { StabilityRecord } from './stability';
import type { StoredSoakResult } from './store';

const DAY = 86_400_000;
const NOW = new Date('2026-09-16T12:00:00').getTime();

/** Local time on a fixed day, so the window tests do not depend on the clock. */
function at(hhmm: string): Date {
  return new Date(`2026-09-16T${hhmm}:00`);
}

function record(over: Partial<StabilityRecord> = {}): StabilityRecord {
  return {
    streamId: 1,
    legs: 1,
    breaks: 0,
    stalls: 0,
    watchedMs: 60_000,
    stalledMs: 0,
    lastSeenAt: NOW,
    ...over,
  };
}

function candidate(over: Partial<SoakCandidate> = {}): SoakCandidate {
  return { streamId: 1, channelId: 100, slot: 0, ...over };
}

describe('targeted video observations', () => {
  const start = NOW - 10 * 60_000;
  const short: StoredSoakResult = {
    streamId: 1,
    heldMs: 45_000,
    completedAt: NOW - 6 * 60_000,
    drops: 0,
    failedDials: 0,
    unreachable: false,
    diagnostics: {
      videoCoverage: {
        usableFrames: 45,
        sampledSeconds: 44,
        longestWindowSeconds: 44,
        maxTestedPeriodSeconds: 22,
      },
    },
  };

  it('escalates a short clean screen, but accepts coverage of the full tested range', () => {
    expect(targetedSoakCheck(short, NOW, start, false)).toEqual({
      reason: EVENT_SOAK_REASON,
      dueAt: start,
    });
    const broad = {
      ...short,
      diagnostics: {
        videoCoverage: {
          usableFrames: 125,
          sampledSeconds: 124,
          longestWindowSeconds: 124,
          maxTestedPeriodSeconds: 60,
        },
      },
    };
    expect(targetedSoakCheck(broad, NOW, start, false)).toBeUndefined();
  });

  it('dates confirmation from the due finding rather than the loop or an older recovery', () => {
    const freeze = {
      state: 'suspected',
      observedAt: start,
      retryAt: NOW - 60_000,
      expiresAt: NOW + 15 * 60_000,
    } as const;
    const last: StoredSoakResult = {
      ...short,
      contentHealth: {
        state: 'suspected',
        lastObservationId: 'observation',
        lastObservedAt: short.completedAt,
        freeze,
        loop: { ...freeze, retryAt: NOW + 60_000 },
      },
    };
    const confirmation = {
      reason: CONFIRMATION_SOAK_REASON,
      dueAt: freeze.retryAt,
      expiresAt: freeze.expiresAt,
    };
    expect(targetedSoakCheck(last, NOW, start, false)).toEqual(confirmation);
    expect(
      targetedSoakCheck(
        {
          ...last,
          contentHealth: {
            ...last.contentHealth!,
            loop: { ...freeze, state: 'confirmed', retryAt: NOW - 2 * 60_000 },
          },
        },
        NOW,
        start,
        false,
      ),
    ).toEqual(confirmation);
  });

  it.each([
    { kind: 'loop', periodSeconds: 20, confidence: 95 },
    { kind: 'freeze', seconds: 20 },
  ] as const)(
    'rechecks a suspected $kind without scheduling endless confirmation requests',
    (visual) => {
      const suspected: StoredSoakResult = {
        ...short,
        diagnostics: {
          ...short.diagnostics,
          visual,
        },
      };
      expect(targetedSoakCheck(suspected, NOW, start, false)?.reason).toBe(
        'Recheck suspected freeze or loop',
      );
      expect(targetedSoakCheck(suspected, NOW, undefined, false)).toBeUndefined();
      expect(targetedSoakCheck(suspected, NOW, undefined, true)?.reason).toBe(
        CONFIRMATION_SOAK_REASON,
      );
      expect(
        targetedSoakCheck(
          {
            ...suspected,
            diagnostics: {
              ...suspected.diagnostics,
              selection: { reason: CONFIRMATION_SOAK_REASON, scheduledSeconds: 240 },
            },
          },
          NOW,
          start,
          false,
        ),
      ).toBeUndefined();
    },
  );
});

describe('parseSoakWindow', () => {
  it('reads a plain range', () => {
    expect(parseSoakWindow('03:00-06:00')).toEqual({ startMin: 180, endMin: 360 });
  });

  it('reads one that wraps past midnight', () => {
    expect(parseSoakWindow('22:30-04:15')).toEqual({ startMin: 1350, endMin: 255 });
  });

  it('tolerates whitespace and a single-digit hour', () => {
    expect(parseSoakWindow(' 3:05 - 6:00 ')).toEqual({ startMin: 185, endMin: 360 });
  });

  it('is off rather than wrong for anything it cannot read', () => {
    // Null is the "switched off" state: a malformed window must never default
    // to some window nobody chose.
    for (const spec of [
      '',
      '  ',
      '3-6',
      '25:00-04:00',
      '03:60-04:00',
      '03:00',
      '03:00-04:00-05:00',
    ])
      expect(parseSoakWindow(spec)).toBeNull();
  });

  it('treats an empty range as off rather than as all day', () => {
    expect(parseSoakWindow('03:00-03:00')).toBeNull();
  });
});

describe('soakWindowOpen', () => {
  it('is open inside a plain range and shut outside it', () => {
    expect(soakWindowOpen('03:00-06:00', at('03:00'))).toBe(true);
    expect(soakWindowOpen('03:00-06:00', at('05:59'))).toBe(true);
    expect(soakWindowOpen('03:00-06:00', at('06:00'))).toBe(false);
    expect(soakWindowOpen('03:00-06:00', at('02:59'))).toBe(false);
  });

  it('handles a window that wraps past midnight', () => {
    expect(soakWindowOpen('22:00-04:00', at('23:30'))).toBe(true);
    expect(soakWindowOpen('22:00-04:00', at('01:00'))).toBe(true);
    expect(soakWindowOpen('22:00-04:00', at('04:00'))).toBe(false);
    expect(soakWindowOpen('22:00-04:00', at('12:00'))).toBe(false);
  });

  it('is shut when no window is set', () => {
    expect(soakWindowOpen('', at('03:00'))).toBe(false);
  });
});

describe('minutesLeftInWindow', () => {
  it('counts down to the end of a plain range', () => {
    expect(minutesLeftInWindow('03:00-06:00', at('05:00'))).toBe(60);
  });

  it('counts across midnight from either side of it', () => {
    expect(minutesLeftInWindow('22:00-04:00', at('23:00'))).toBe(300);
    expect(minutesLeftInWindow('22:00-04:00', at('01:00'))).toBe(180);
  });

  it('is zero when the window is shut', () => {
    expect(minutesLeftInWindow('03:00-06:00', at('12:00'))).toBe(0);
    expect(minutesLeftInWindow('', at('03:00'))).toBe(0);
  });
});

describe('minutesLeftInWindow across DST transitions', () => {
  // The windows are judged in the install's own local time, so the arithmetic
  // has to survive the two nights a year when local time is not uniform.
  // America/New_York: 2026-03-08 springs forward 02:00 -> 03:00 EST->EDT,
  // 2026-11-01 falls back 02:00 -> 01:00 EDT->EST.
  const REAL_TZ = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = 'America/New_York';
  });
  afterAll(() => {
    process.env.TZ = REAL_TZ;
  });

  /** Local wall-clock components under the zone set above. */
  function local(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute = 0,
    second = 0,
    ms = 0,
  ): Date {
    return new Date(year, month - 1, day, hour, minute, second, ms);
  }

  it('shuts at the spring-forward jump when the gap swallows the end minute', () => {
    // The clock never reaches 02:30 on this day: it jumps 01:59:59 -> 03:00,
    // and minute-of-day leaps from 119 straight past the window's end at 150.
    // The old wall arithmetic reported 45 minutes and let the sweep run 30
    // real minutes past the close, holding provider connections into morning.
    expect(minutesLeftInWindow('01:30-02:30', local(2026, 3, 8, 1, 45))).toBe(15);
    expect(soakWindowOpen('01:30-02:30', local(2026, 3, 8, 1, 59, 59, 999))).toBe(true);
    expect(soakWindowOpen('01:30-02:30', local(2026, 3, 8, 3, 0))).toBe(false);
  });

  it('subtracts the skipped hour when the end minute lands after the gap', () => {
    // 01:45 EST to 03:30 EDT is 45 real minutes, not the 105 the plain
    // minute difference claims.
    expect(minutesLeftInWindow('01:00-03:30', local(2026, 3, 8, 1, 45))).toBe(45);
  });

  it('counts a wrapped window up to the jump, not past it', () => {
    // 22:00-02:30 entered before midnight: the wall difference claims 90
    // minutes, but the close is the 02:00->03:00 jump, one real hour away.
    expect(minutesLeftInWindow('22:00-02:30', local(2026, 3, 8, 1, 0))).toBe(60);
  });

  it('gives the repeated hour back on the fall-back night', () => {
    // 01:00 EDT to 04:00 is five wall hours but six real ones: the clock
    // relives 01:00-02:00, and the window genuinely stays open longer.
    expect(minutesLeftInWindow('22:00-04:00', local(2026, 11, 1, 1, 0))).toBe(240);
  });

  it('shuts at the fall-back jump when the repeated hour sits before the window', () => {
    // 01:30-04:00 at 01:45 EDT: the clock falls back to 01:00 EST, dropping
    // minute-of-day below the window's start, so the session ends at the
    // jump -- and reopens half an hour later, which the runner re-evaluates
    // phase by phase.
    expect(minutesLeftInWindow('01:30-04:00', local(2026, 11, 1, 1, 45))).toBe(15);
    expect(soakWindowOpen('01:30-04:00', local(2026, 11, 1, 1, 20))).toBe(false);
    expect(soakWindowOpen('01:30-04:00', local(2026, 11, 1, 1, 40))).toBe(true);
  });

  it('closes the second pass of a window that ends inside the repeated hour', () => {
    // 00:30-01:30 at 01:05 EST is the second time round: the first 01:30
    // (EDT) has already gone, so the close is the second one, 25 minutes
    // away -- not tomorrow's. Plain wall arithmetic got this right before the
    // transition-aware count replaced it; the close search must not lose it.
    // Built from a UTC literal because new Date(y, m, d, h, m) resolves an
    // ambiguous wall time to its earlier occurrence, so a constructor-built
    // minute never reaches this pass.
    const secondPass = new Date('2026-11-01T06:05:00Z');
    expect(secondPass.getHours()).toBe(1);
    expect(minutesLeftInWindow('00:30-01:30', secondPass)).toBe(25);
    expect(minutesLeftInWindow('22:00-01:30', secondPass)).toBe(25);
  });

  it('keeps counting across the fall-back night when the end minute sits just past midnight', () => {
    // 22:00-00:15 at 22:05 EST on 2026-11-01: the day's only occurrence of
    // 00:15 (00:15 EDT -- the fall-back repeat covers 01:00-01:59, so 00:15
    // never happens twice) is hours gone, so the close is tomorrow's. Stepping
    // a day from the first occurrence did
    // not get there: 24 hours after 00:15 EDT is 23:15 EST, still November 1,
    // so setHours snapped to the same instant and the close never moved past
    // now -- the whole evening session read as having no minutes left while
    // the open predicate still admitted the sweep, and the runner sized a
    // negative budget from it. Soaking silently stopped for the night's
    // entire window on every install whose window ends in the first hour
    // after midnight.
    expect(minutesLeftInWindow('22:00-00:15', local(2026, 11, 1, 22, 5))).toBe(130);
    expect(minutesLeftInWindow('23:45-00:15', local(2026, 11, 1, 23, 50))).toBe(25);
    expect(minutesLeftInWindow('20:00-00:59', local(2026, 11, 1, 23, 0))).toBe(119);
  });

  it('keeps counting across the spring-forward eve where the day step lands a date late', () => {
    // A 23-hour day overcorrects the step the 25-hour one needed: at 23:00
    // EST on March 7 the lost hour carries `now + 24h` onto March 9, so the
    // pin lands on 00:15 EDT March 9 -- a full day past the true close of
    // 00:15 EST March 8. The minute scan walks the pin back, so the session
    // still ends exactly at 00:15. After the jump the evening is EDT, the
    // step lands on the next date's 00:15 exactly, and no scan is needed.
    // Built from UTC literals: the eve minutes sit on the unambiguous side
    // of the jump.
    const eve = new Date('2026-03-08T04:00:00Z'); // March 7, 23:00 EST
    expect(minutesLeftInWindow('22:00-00:15', eve)).toBe(75);
    expect(minutesLeftInWindow('23:45-00:15', new Date('2026-03-08T04:50:00Z'))).toBe(25);
    expect(minutesLeftInWindow('20:00-00:59', new Date('2026-03-08T03:05:00Z'))).toBe(174);
    expect(minutesLeftInWindow('22:00-00:15', local(2026, 3, 8, 22, 5))).toBe(130);
    for (const [spec, iso] of [
      ['22:00-00:15', '2026-03-08T04:00:00Z'],
      ['23:45-00:15', '2026-03-08T04:50:00Z'],
      ['20:00-00:59', '2026-03-08T03:05:00Z'],
      ['22:00-00:15', '2026-03-09T02:05:00Z'],
    ] as const) {
      const now = new Date(iso);
      const partial = now.getSeconds() * 1_000 + now.getMilliseconds();
      const deadline = now.getTime() + minutesLeftInWindow(spec, now) * 60_000 - partial;
      expect(soakWindowOpen(spec, new Date(deadline))).toBe(false);
      expect(soakWindowOpen(spec, new Date(deadline - 1))).toBe(true);
    }
  });

  it('matches the open predicate at every minute of the fall-back night, both passes', () => {
    // The sweep above builds minutes with the local constructor, which
    // resolves an ambiguous wall time to its earlier occurrence -- so it
    // never visits the second pass of the repeated hour, exactly where a
    // window ending inside that hour sizes its budget from tomorrow. UTC
    // literals are unambiguous: after the 06:00Z jump every minute is the
    // second pass of the wall hour it names, and whole-hour offsets keep
    // minute boundaries aligned across both passes.
    //
    // The last two windows end just past midnight, and their evening session
    // runs 03:00Z-05:59Z on November 2 -- past the 1,500-minute mark this
    // sweep stopped at, which is why the night's dead window went unseen.
    // 1,860 minutes reaches 07:00Z, covering the evening session of every
    // window here plus the next morning's.
    const specs = ['00:30-01:30', '22:00-01:30', '01:15-02:30', '22:00-00:15', '23:00-00:59'];
    for (const spec of specs) {
      for (let k = 0; k < 1860; k++) {
        const now = new Date(Date.UTC(2026, 10, 1) + k * 60_000);
        const open = soakWindowOpen(spec, now);
        expect(open).toBe(minutesLeftInWindow(spec, now) > 0);
        if (open) {
          const partial = now.getSeconds() * 1_000 + now.getMilliseconds();
          const deadline = now.getTime() + minutesLeftInWindow(spec, now) * 60_000 - partial;
          expect(soakWindowOpen(spec, new Date(deadline))).toBe(false);
          expect(soakWindowOpen(spec, new Date(deadline - 1))).toBe(true);
        }
      }
    }
  });

  it('matches the open predicate at every minute of the transition nights', () => {
    for (const [year, month, day] of [
      [2026, 3, 8],
      [2026, 11, 1],
      [2026, 6, 16],
    ] as const) {
      for (let minuteOfDay = 0; minuteOfDay < 1440; minuteOfDay++) {
        const now = new Date(year, month - 1, day, Math.floor(minuteOfDay / 60), minuteOfDay % 60);
        const open = soakWindowOpen('01:30-02:30', now);
        expect(open).toBe(minutesLeftInWindow('01:30-02:30', now) > 0);
        // A pass sized by the countdown ends exactly at the close: not a
        // millisecond past it, and not before the last open instant.
        if (open) {
          const partial = now.getSeconds() * 1_000 + now.getMilliseconds();
          const deadline =
            now.getTime() + minutesLeftInWindow('01:30-02:30', now) * 60_000 - partial;
          expect(soakWindowOpen('01:30-02:30', new Date(deadline))).toBe(false);
          expect(soakWindowOpen('01:30-02:30', new Date(deadline - 1))).toBe(true);
        }
      }
    }
  });
});

describe('soaksThatFit', () => {
  it('fills the lanes for the time available', () => {
    // Three hours, eight lanes, three minutes each.
    expect(soaksThatFit(180, 8, 180)).toBe(480);
  });

  it('never queues one that the window would cut off', () => {
    // Eight minutes leaves two whole three-minute soaks per lane, not two and
    // two thirds. Overrunning holds connections into the morning.
    expect(soaksThatFit(8, 1, 180)).toBe(2);
  });

  it('is zero with no time, no lanes, or no duration', () => {
    expect(soaksThatFit(0, 8, 180)).toBe(0);
    expect(soaksThatFit(180, 0, 180)).toBe(0);
    expect(soaksThatFit(180, 8, 0)).toBe(0);
  });
});

describe('planSoaks', () => {
  const base = { maxPerChannel: 3, maxAgeMs: 14 * DAY, now: NOW, limit: 10 };

  it('prioritizes a new primary despite recent watching and reserves a routine slot', () => {
    expect(
      planSoaks({
        ...base,
        now: 0,
        candidates: [
          { streamId: 1, channelId: 1, slot: 0, reason: 'Primary without a backup' },
          {
            streamId: 2,
            channelId: 2,
            slot: 0,
            reason: 'Recently promoted primary',
            promotedAt: 1,
          },
          { streamId: 3, channelId: 3, slot: 1, reason: 'First backup' },
          { streamId: 4, channelId: 4, slot: 2, reason: 'Routine coverage' },
          { streamId: 5, channelId: 5, slot: 1, reason: 'First backup' },
        ],
        records: new Map([[2, record({ streamId: 2, lastSeenAt: 1 })]]),
      }),
    ).toEqual([2, 1, 3, 4, 5]);
  });

  it('prefers a stream nothing is known about', () => {
    const plan = planSoaks({
      ...base,
      candidates: [candidate({ streamId: 1 }), candidate({ streamId: 2, slot: 1 })],
      records: new Map([[1, record({ streamId: 1, lastSeenAt: NOW - 20 * DAY })]]),
    });
    // Stream 2 has never been observed, so its first measurement is worth more
    // than another look at one already on the books.
    expect(plan).toEqual([2, 1]);
  });

  it('takes the oldest record first among streams it has all seen', () => {
    const plan = planSoaks({
      ...base,
      candidates: [
        candidate({ streamId: 1 }),
        candidate({ streamId: 2, slot: 1 }),
        candidate({ streamId: 3, slot: 2 }),
      ],
      records: new Map([
        [1, record({ streamId: 1, lastSeenAt: NOW - 20 * DAY })],
        [2, record({ streamId: 2, lastSeenAt: NOW - 40 * DAY })],
        [3, record({ streamId: 3, lastSeenAt: NOW - 30 * DAY })],
      ]),
    });
    expect(plan).toEqual([2, 3, 1]);
  });

  it('breaks a tie by slot, so slot 0 is measured first', () => {
    const plan = planSoaks({
      ...base,
      candidates: [candidate({ streamId: 9, slot: 2 }), candidate({ streamId: 4, slot: 0 })],
      records: new Map(),
    });
    expect(plan).toEqual([4, 9]);
  });

  it('leaves alone a stream measured recently enough', () => {
    const plan = planSoaks({
      ...base,
      candidates: [candidate({ streamId: 1 })],
      records: new Map([[1, record({ streamId: 1, lastSeenAt: NOW - 1 * DAY })]]),
    });
    expect(plan).toEqual([]);
  });

  it('ignores streams too deep in a channel to ever be served', () => {
    const plan = planSoaks({
      ...base,
      candidates: [
        candidate({ streamId: 1, slot: 0 }),
        candidate({ streamId: 2, slot: 3 }),
        candidate({ streamId: 3, slot: 5 }),
      ],
      records: new Map(),
    });
    expect(plan).toEqual([1]);
  });

  it('measures every stream when the depth limit is off', () => {
    const plan = planSoaks({
      ...base,
      maxPerChannel: 0,
      candidates: [candidate({ streamId: 1, slot: 0 }), candidate({ streamId: 3, slot: 9 })],
      records: new Map(),
    });
    expect(plan).toEqual([1, 3]);
  });

  it("stops at the caller's limit", () => {
    const plan = planSoaks({
      ...base,
      limit: 2,
      candidates: [
        candidate({ streamId: 1, slot: 0 }),
        candidate({ streamId: 2, slot: 1 }),
        candidate({ streamId: 3, slot: 2 }),
      ],
      records: new Map(),
    });
    expect(plan).toHaveLength(2);
  });

  it('plans nothing when there is no room', () => {
    expect(planSoaks({ ...base, limit: 0, candidates: [candidate()], records: new Map() })).toEqual(
      [],
    );
  });

  it("counts each channel's depth separately", () => {
    const plan = planSoaks({
      ...base,
      maxPerChannel: 1,
      candidates: [
        candidate({ streamId: 1, channelId: 100, slot: 0 }),
        candidate({ streamId: 2, channelId: 100, slot: 1 }),
        candidate({ streamId: 3, channelId: 200, slot: 0 }),
      ],
      records: new Map(),
    });
    expect(plan).toEqual([1, 3]);
  });
});

describe('oneRoundBudgetMs', () => {
  it('leaves room for a job that starts after the deadline was set', () => {
    // The regression: the budget was exactly one soak long, so a job that had
    // waited even a millisecond no longer fitted and was skipped. Five of six
    // queued streams were skipped this way on the first real run.
    const budget = oneRoundBudgetMs(180, []);
    const startedAfter = 5_000;
    expect(budget - startedAfter).toBeGreaterThanOrEqual(180_000);
  });

  it('is sized to the longest soak in the round', () => {
    // A row asking for longer than the setting must still fit, or it is
    // skipped forever outside the window.
    expect(oneRoundBudgetMs(90, [60, 300, null])).toBe(300_000 + SOAK_DISPATCH_SLACK_MS);
  });

  it('falls back to the setting when no row asks for a length', () => {
    expect(oneRoundBudgetMs(180, [null, undefined, 0])).toBe(180_000 + SOAK_DISPATCH_SLACK_MS);
  });
});

describe('spreading a pass across providers', () => {
  const lane = (id: number, l: string | null) => ({ id, lane: l });

  it('gives each lane its free slots times the rounds', () => {
    expect(
      laneQuotas(
        new Map([
          ['6:0', 3],
          ['5:0', 5],
          ['7:0', 0],
        ]),
        10,
      ),
    ).toEqual(
      new Map([
        ['6:0', 30],
        ['5:0', 50],
      ]),
    );
  });

  it('gives nothing when no round fits', () => {
    expect(laneQuotas(new Map([['6:0', 3]]), 0).size).toBe(0);
  });

  it('does not let one account crowd out the rest', () => {
    // The regression: a queue in stream-id order whose head is all one
    // account. A single total of 4 took four of account A's streams and left
    // B idle; per-lane quotas take two of each.
    const queue = [
      lane(1, 'A'),
      lane(2, 'A'),
      lane(3, 'A'),
      lane(4, 'A'),
      lane(5, 'B'),
      lane(6, 'B'),
    ];
    const taken = takePerLane(
      queue,
      new Map([
        ['A', 2],
        ['B', 2],
      ]),
    );
    expect(taken.map((c) => c.id)).toEqual([1, 2, 5, 6]);
  });

  it('keeps queue order within a lane', () => {
    const taken = takePerLane([lane(9, 'A'), lane(3, 'A')], new Map([['A', 2]]));
    expect(taken.map((c) => c.id)).toEqual([9, 3]);
  });

  it('skips candidates with no lane or a lane with no quota', () => {
    const taken = takePerLane([lane(1, null), lane(2, 'Z'), lane(3, 'A')], new Map([['A', 1]]));
    expect(taken.map((c) => c.id)).toEqual([3]);
  });

  it('stops walking once every lane is full', () => {
    let seen = 0;
    function* queue() {
      for (let i = 0; i < 1_000_000; i++) {
        seen++;
        yield lane(i, 'A');
      }
    }
    takePerLane(queue(), new Map([['A', 3]]));
    expect(seen).toBe(3);
  });
});

describe('soakLimits', () => {
  it('leaves one connection spare on each account', () => {
    expect(
      soakLimits(
        new Map([
          ['7:0', 5],
          ['6:0', 3],
        ]),
        1,
      ),
    ).toEqual(
      new Map([
        ['7:0', 4],
        ['6:0', 2],
      ]),
    );
  });

  it('never takes a single-connection account to zero', () => {
    expect(soakLimits(new Map([['5:0', 1]]), 1)).toEqual(new Map([['5:0', 1]]));
  });

  it('can be switched off', () => {
    expect(soakLimits(new Map([['7:0', 5]]), 0)).toEqual(new Map([['7:0', 5]]));
  });

  it('leaves out lanes with nothing free', () => {
    expect(soakLimits(new Map([['7:0', 0]]), 1).size).toBe(0);
  });
});

describe('makeKickDetector', () => {
  it('flags a drop that lands just after another soak on the account connects', () => {
    // The Provider B signature: 63% of its drops landed within 1.5s of another
    // soak on the same account opening.
    const d = makeKickDetector(3_000, 3);
    d.opened(7, 1, 0);
    d.opened(7, 2, 60_000);
    expect(d.isSuspect(7, 1, 61_000)).toBe(true);
  });

  it('does not blame a drop on the soak itself connecting', () => {
    const d = makeKickDetector(3_000, 3);
    d.opened(7, 1, 60_000);
    expect(d.isSuspect(7, 1, 61_000)).toBe(false);
  });

  it('does not flag a drop with no connect nearby', () => {
    const d = makeKickDetector(3_000, 3);
    d.opened(7, 2, 10_000);
    expect(d.isSuspect(7, 1, 60_000)).toBe(false);
  });

  it('keeps accounts apart', () => {
    const d = makeKickDetector(3_000, 3);
    d.opened(12, 2, 60_000);
    expect(d.isSuspect(7, 1, 61_000)).toBe(false);
  });

  it('does not count a connect that came after the drop', () => {
    const d = makeKickDetector(3_000, 3);
    d.opened(7, 2, 62_000);
    expect(d.isSuspect(7, 1, 61_000)).toBe(false);
  });

  it('trips an account after enough suspect drops, and only that account', () => {
    const d = makeKickDetector(3_000, 3);
    expect(d.noteSuspect(7)).toBe(false);
    expect(d.noteSuspect(7)).toBe(false);
    expect(d.noteSuspect(7)).toBe(true);
    expect(d.tripped(7)).toBe(true);
    expect(d.tripped(12)).toBe(false);
  });
});
