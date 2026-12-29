import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_POLICY } from './eligibility';
import type { ProbeResult } from './probe';
import { checkInputs } from './rule-check-inputs';
import type { Snapshot } from './server/state';
import { Store } from './store';
import { confirmedContentKinds } from './teamarr-penalty-preview';

vi.mock('./server/state', () => ({
  policies: () => new Map([[2, { ...DEFAULT_POLICY, audioOnly: true }]]),
  groupPatterns: () => [],
  ordering: () => undefined,
  channelFloors: () => new Map(),
  channelCeilings: () => new Map(),
}));

it('only previews current confirmed evidence and rejects clock skew', () => {
  const health = {
    state: 'confirmed' as const,
    lastObservedAt: 10,
    lastObservationId: 'obs',
    loop: { state: 'confirmed' as const, observedAt: 10, retryAt: 15, expiresAt: 20 },
  };
  expect(confirmedContentKinds(health, 9)).toEqual([]);
  expect(confirmedContentKinds(health, 10)).toEqual(['loop']);
  expect(confirmedContentKinds(health, 20)).toEqual([]);
  for (const state of ['suspected', 'recovering'] as const) {
    expect(
      confirmedContentKinds({ ...health, state, loop: { ...health.loop, state } }, 12),
    ).toEqual([]);
  }
});

describe('checkInputs audio classification', () => {
  it.each([
    [true, 1, true],
    [false, 2, true],
    [false, 1, false],
    [undefined, 1, false],
  ])('resolves isRadio=%s group=%s to audioOnly=%s', (isRadio, groupId, expected) => {
    const store = new Store(':memory:');
    try {
      for (const id of [1, 2]) {
        store.put(id, 'h', { alive: true, bitrateKbps: 128, audioCodec: 'aac' } as ProbeResult);
      }
      const snap = {
        channels: [{ id: 1, name: 'Channel', groupId, isRadio, streams: [1, 2] }],
        streams: [1, 2].map((id) => ({ id, name: `Stream ${id}`, providerId: 1, groupId })),
        providers: [{ id: 1, name: 'Provider' }],
        groups: [
          { id: 1, name: 'General' },
          { id: 2, name: 'Audio' },
        ],
        fetchedAt: Date.now(),
      } as Snapshot;
      expect(checkInputs(snap, store).channels[0]?.audioOnly).toBe(expected);
    } finally {
      store.close();
    }
  });
});

describe('checkInputs provider threading', () => {
  it('carries the owning provider beside the facts, so rank sees the tier a pass sees', () => {
    // In provider mode `checkRules` ranks on this field. A builder that
    // dropped it would leave every entry on the unknown-provider fallback and
    // the check would measure an order no pass in that mode writes.
    const store = new Store(':memory:');
    try {
      for (const id of [1, 2]) {
        store.put(id, 'h', { alive: true, bitrateKbps: 128, audioCodec: 'aac' } as ProbeResult);
      }
      // Ids crossed against providers: a fixture where stream id and provider
      // id move together cannot tell a copied id from the real one.
      const snap = {
        channels: [{ id: 1, name: 'Channel', groupId: 1, isRadio: false, streams: [1, 2] }],
        streams: [
          { id: 1, name: 'Stream 1', providerId: 7, groupId: 1 },
          { id: 2, name: 'Stream 2', providerId: 3, groupId: 1 },
        ],
        providers: [
          { id: 3, name: 'Preferred' },
          { id: 7, name: 'Second tier' },
        ],
        groups: [{ id: 1, name: 'General' }],
        fetchedAt: Date.now(),
      } as Snapshot;
      const byStream = new Map(
        (checkInputs(snap, store).channels[0]?.streams ?? []).map((s) => [
          s.facts.streamId,
          s.providerId,
        ]),
      );
      expect(byStream.get(1)).toBe(7);
      expect(byStream.get(2)).toBe(3);
    } finally {
      store.close();
    }
  });
});

describe('checkInputs stability threading', () => {
  it('carries the ledger record beside the facts, so rank sees what a pass sees', () => {
    // `factsFor` folds the record into `stats.quality_score`, but `checkRules`
    // builds Podium's pick from the tuple itself: if the record stops at the
    // stats, the row reports a score its own ordering was computed without.
    const store = new Store(':memory:');
    try {
      const now = Date.now();
      for (const id of [1, 2]) {
        store.put(id, 'h', { alive: true, bitrateKbps: 128, audioCodec: 'aac' } as ProbeResult);
      }
      store.recordLegs(
        [1, 2].map((streamId) => ({
          channelKey: 'k',
          channelId: 1,
          streamId,
          startedAt: now - 600_000,
          endedAt: now - 300_000,
          watchedMs: 300_000,
          stalledMs: 0,
          stalls: 0,
          ended: 'failover',
        })),
      );
      const snap = {
        channels: [{ id: 1, name: 'Channel', groupId: 1, isRadio: false, streams: [1, 2] }],
        streams: [1, 2].map((id) => ({ id, name: `Stream ${id}`, providerId: 1, groupId: 1 })),
        providers: [{ id: 1, name: 'Provider' }],
        groups: [{ id: 1, name: 'General' }],
        fetchedAt: now,
      } as Snapshot;
      const streams = checkInputs(snap, store).channels[0]?.streams ?? [];
      expect(streams).toHaveLength(2);
      for (const stream of streams) {
        expect(stream.stability?.legs).toBeGreaterThan(0);
        expect(stream.stability?.breaks).toBeGreaterThan(0);
      }
    } finally {
      store.close();
    }
  });
});
