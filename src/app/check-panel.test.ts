import { describe, expect, it } from 'vitest';
import type { ComparisonResult } from '@/lib/consensus';
import {
  comparisonPairs,
  describeLag,
  describeSimilarity,
  orderToApply,
  pairwisePairs,
  pendingChange,
  recheckStateFor,
  reconcileSoaks,
} from './check-panel';

/**
 * A channel whose rule claims three of its five streams, with the ranking
 * already correct -- the state a channel lands in after an alias is fixed and
 * the worker has reordered it, which is exactly when the drop is wanted.
 *
 * `workerOrder` here is what the check returns on a default install, where the
 * global remove-unmatched setting is off: the ranked streams with the two
 * unclaimed ones appended.
 */
const settled = {
  identical: true,
  dropOrder: [1, 2, 3],
  kept: [1, 2, 3, 4, 5],
  workerOrder: [1, 2, 3, 4, 5],
  unclaimed: [{ id: 4 }, { id: 5 }] as { id: number }[],
};

describe('which order an apply sends', () => {
  it('sends the ranked list alone when the drop is ticked', () => {
    // The bug: written as `workerOrder ?? (drop ? proposed : kept)` this
    // returned all five, and `removeUnmatched: true` could not remove a stream
    // the order it was given still contained.
    expect(orderToApply(settled, true)).toEqual([1, 2, 3]);
  });

  it('sends what the worker would write when the drop is not ticked', () => {
    expect(orderToApply(settled, false)).toEqual([1, 2, 3, 4, 5]);
  });

  it('falls back to kept when the check predates workerOrder', () => {
    expect(orderToApply({ ...settled, workerOrder: undefined }, false)).toEqual([1, 2, 3, 4, 5]);
  });

  it('still drops when the global setting already pruned workerOrder', () => {
    // Nothing to remove, but the answer must not depend on which install it is.
    const pruned = { ...settled, workerOrder: [1, 2, 3] };
    expect(orderToApply(pruned, true)).toEqual([1, 2, 3]);
  });

  it('sends the composed drop order, not the raw ranking', () => {
    // The bug: the drop sent `proposed` -- every stream the rule claims,
    // including the dead ones and the ones the cap and the block list keep off
    // -- and the apply was told not to re-compose it. A tick labelled "remove"
    // assigned six streams. `dropOrder` is the composed answer, so a claimed
    // stream that is not fit to be added stays off.
    const withCandidates = {
      ...settled,
      dropOrder: [1, 2, 3, 6],
      kept: [1, 2, 3, 6, 4, 5],
      workerOrder: [1, 2, 3, 6, 4, 5],
    };
    expect(orderToApply(withCandidates, true)).toEqual([1, 2, 3, 6]);
    expect(orderToApply(withCandidates, false)).toEqual([1, 2, 3, 6, 4, 5]);
  });
});

describe('whether an apply would change anything', () => {
  it('counts a ticked drop as a change even when the ranking matches', () => {
    // Otherwise the panel says "nothing to change" and hides the apply button,
    // so the tick has no way to take effect at all.
    expect(pendingChange(settled, true)).toEqual({ dropPending: true, nothingToChange: false });
  });

  it('says nothing to change when the ranking matches and the drop is not ticked', () => {
    expect(pendingChange(settled, false)).toEqual({ dropPending: false, nothingToChange: true });
  });

  it('does not invent a drop when there is nothing unclaimed', () => {
    const clean = { ...settled, unclaimed: [] };
    expect(pendingChange(clean, true)).toEqual({ dropPending: false, nothingToChange: true });
  });

  it('is always a change when the order differs, tick or not', () => {
    const differs = { ...settled, identical: false };
    expect(pendingChange(differs, false).nothingToChange).toBe(false);
    expect(pendingChange(differs, true).nothingToChange).toBe(false);
  });
});

describe('reconciling the soak queue with what the panel shows', () => {
  const queued = (error = '') => ({ phase: 'queued' as const, error });

  it('marks a row measured once it leaves the queue', () => {
    // The gap this closes: nothing was watching for a soak to *finish*, so a
    // row said "queued" forever even after it had been measured.
    const next = reconcileSoaks({ 7: queued() }, new Set());
    expect(next[7]?.phase).toBe('done');
  });

  it('leaves a row alone while it is still waiting', () => {
    const prev = { 7: queued() };
    expect(reconcileSoaks(prev, new Set([7]))).toBe(prev);
  });

  it('picks up rows queued by something else', () => {
    // A group or channel button, or another tab. The panel reports the queue,
    // not only its own clicks.
    const next = reconcileSoaks({}, new Set([4, 9]));
    expect(next[4]?.phase).toBe('queued');
    expect(next[9]?.phase).toBe('queued');
  });

  it('does not call a mid-request row done', () => {
    // `queueing` has not reached the table yet, so its absence from the queue
    // says nothing -- reading it as finished would flash "soaked" on a stream
    // that had not been.
    const next = reconcileSoaks({ 7: { phase: 'queueing', error: '' } }, new Set());
    expect(next[7]?.phase).toBe('queueing');
  });

  it('leaves an errored row showing its error', () => {
    const next = reconcileSoaks({ 7: { phase: 'error', error: 'nope' } }, new Set());
    expect(next[7]).toEqual({ phase: 'error', error: 'nope' });
  });

  it('does not re-queue a row it has already reported as done', () => {
    const prev = { 7: { phase: 'done' as const, error: '' } };
    expect(reconcileSoaks(prev, new Set())).toBe(prev);
  });

  it('returns the same object when nothing moved, so no render is wasted', () => {
    const prev = { 7: { phase: 'done' as const, error: '' }, 8: queued() };
    expect(reconcileSoaks(prev, new Set([8]))).toBe(prev);
  });
});

describe('pairwise audio similarities', () => {
  it('reads mirrored keys once and sorts strongest first', () => {
    // The report carries every pair twice (`a:b` and `b:a`); the panel shows
    // six pairs for four feeds, not twelve.
    expect(pairwisePairs({ '5:9': 0.4, '9:5': 0.4, '2:3': 0.9 })).toEqual([
      { a: 2, b: 3, similarity: 0.9, key: '2:3' },
      { a: 5, b: 9, similarity: 0.4, key: '5:9' },
    ]);
  });

  it('keeps the canonical low:high key whatever way round the report wrote it', () => {
    expect(pairwisePairs({ '9:5': 0.4 })).toEqual([{ a: 5, b: 9, similarity: 0.4, key: '5:9' }]);
  });
});

describe('feed comparisons', () => {
  const label = (id: number) => `Feed ${id}`;
  const result = (
    matched: boolean,
    offsetSeconds = 0,
    extra: Partial<ComparisonResult> = {},
  ): ComparisonResult => ({
    similarity: matched ? 0.99 : 0.2,
    offsetSeconds,
    matched,
    overlapSeconds: 40,
    slices: { total: 8, agreeing: matched ? 8 : 0 },
    runnerUp: 0.3,
    ...extra,
  });

  it('lists every compared pair once, matching pairs first', () => {
    expect(
      comparisonPairs({ '2:3': result(false), '1:2': result(true, 12) }, { '1:2': 12 }),
    ).toEqual([
      { a: 1, b: 2, result: result(true, 12), lag: 12 },
      { a: 2, b: 3, result: result(false) },
    ]);
  });

  it('reads a lag for the operator, or says why there is none', () => {
    // The key is "low:high" and the lag is signed the same way: positive
    // means the first feed is ahead.
    expect(describeLag({ a: 1, b: 2, result: result(true, 12), lag: 12 }, label)).toBe(
      'Feed 1 12.0 s ahead',
    );
    expect(describeLag({ a: 1, b: 2, result: result(true, -3.5), lag: -3.5 }, label)).toBe(
      'Feed 2 3.5 s ahead',
    );
    expect(describeLag({ a: 1, b: 2, result: result(true), lag: 0.2 }, label)).toBe('in step');
    expect(describeLag({ a: 1, b: 2, result: result(true) }, label)).toBe('same audio');
    expect(
      describeLag({ a: 1, b: 2, result: result(true, -1, { uncertain: 'repetitive' }) }, label),
    ).toBe('same audio, lag uncertain: it repeats');
    expect(describeLag({ a: 1, b: 2, result: result(false) }, label)).toBe('different audio');
    expect(
      describeLag(
        {
          a: 1,
          b: 2,
          result: result(false, 0, { reason: 'overlap', overlapSeconds: 0, similarity: 0 }),
        },
        label,
      ),
    ).toBe('too little audio in common to compare');
  });

  it('prints a dash, not a zero, for a pair that was not scored', () => {
    // An unscored pair carries a similarity of zero by construction; beside
    // real scores in the same column, `0.00` would read as "compared and
    // found different".
    expect(describeSimilarity(result(true, 12))).toBe('0.99');
    expect(describeSimilarity(result(false))).toBe('0.20');
    expect(describeSimilarity(result(false, 0, { reason: 'overlap', similarity: 0 }))).toBe('—');
  });
});

describe('recheckStateFor', () => {
  it('reads this channel out of the queue, and only this channel', () => {
    const body = { all: null, groups: { '5': 1000 }, channels: { '5': 2000, '6': 3000 } };
    expect(recheckStateFor(body, 5)).toEqual({ queuedAt: 2000, allAt: null });
    expect(recheckStateFor(body, 7)).toEqual({ queuedAt: null, allAt: null });
  });

  it('reports a whole-catalogue request, which covers every channel', () => {
    expect(recheckStateFor({ all: 4000, channels: {} }, 5)).toEqual({
      queuedAt: null,
      allAt: 4000,
    });
  });

  it('reads an older server without channel marks as nothing queued', () => {
    expect(recheckStateFor({ all: null }, 5)).toEqual({ queuedAt: null, allAt: null });
  });
});
