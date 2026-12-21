import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from './store';
import { toJsRegExp } from './teamarr';
import type { TeamarrRuleRow } from './teamarr-client';
import { queueTeamarrPenalty, reconcileTeamarrPenalties } from './teamarr-penalties';
import { exactNameRule } from './teamarr-penalty-preview';

const target = 'http://teamarr';
const source = 'http://dispatcharr';
const stream = { id: 10, providerId: 1, streamHash: 'hash', name: 'ESPN + [HD]' };
const handWritten = {
  type: 'm3u',
  value: 'Provider B',
  mode: 'score',
  points: 20,
  priority: 40,
  condition: 'no_local_broadcast',
};

describe('Teamarr penalty ownership', () => {
  let directory: string;
  let path: string;
  let store: Store;
  let now: number;
  let live: TeamarrRuleRow[];
  let readsFail: boolean;
  let loseWriteResponse: boolean;
  const client = {
    rules: vi.fn(async () => {
      if (readsFail) throw new Error('offline');
      return live;
    }),
    putRules: vi.fn(async (next: TeamarrRuleRow[]) => {
      live = next;
      if (loseWriteResponse) {
        readsFail = true;
        throw new Error('lost response');
      }
      return next.length;
    }),
  };
  const record = () => store.teamarrPenalties(target)[0]!;
  const stage = () =>
    queueTeamarrPenalty(store, {
      target,
      source,
      stream,
      scope: { kind: 'global', channelIds: [20], programme: null },
      evidence: { observationId: 'obs-1', observedAt: now - 10, kind: 'loop' },
      expiresAt: now + 30_000,
    });
  const catalogue = () => ({
    fetchedAt: Date.now(),
    channels: [{ id: 20, name: 'Game', streams: [10], groupId: null, isRadio: false, tvgId: '' }],
    streams: [{ ...stream, groupId: null, url: '', currentViewers: 0 }],
    groups: [],
    providers: [],
  });
  const restart = () => {
    store.close();
    store = new Store(path);
    readsFail = false;
    loseWriteResponse = false;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    now = Date.now();
    vi.clearAllMocks();
    directory = mkdtempSync(join(tmpdir(), 'podium-penalties-'));
    path = join(directory, 'test.sqlite');
    store = new Store(path);
    live = [handWritten];
    readsFail = false;
    loseWriteResponse = false;
  });

  afterEach(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('deduplicates proposals across processes and leaves queued rules inert without authorization', async () => {
    expect(stage()).toBe(true);
    const { marker } = record();
    restart();
    expect(stage()).toBe(false);
    await reconcileTeamarrPenalties(store, { target, source, catalogue: catalogue(), client });
    expect(record()).toMatchObject({ marker, state: 'queued' });
    expect(client.putRules).not.toHaveBeenCalled();
  });

  it('recovers uncertain adds and removals after restart without touching adjacent user rules', async () => {
    stage();
    const { rule } = record();
    const re = toJsRegExp(rule.value, 'i');
    expect(re.test(stream.name)).toBe(true);
    expect(re.test(`${stream.name}\n`)).toBe(false);
    const reconcile = (allowAdd?: () => boolean) =>
      reconcileTeamarrPenalties(store, {
        target,
        source,
        catalogue: catalogue(),
        client,
        allowAdd,
      });
    loseWriteResponse = true;
    await reconcile(() => true);
    expect(record().state).toBe('adding');
    expect(live).toEqual([handWritten, rule]);
    restart();
    await reconcile();
    expect(record().state).toBe('active');
    expect(client.putRules).toHaveBeenCalledTimes(1);

    const laterUserRule = { ...handWritten, value: 'Edited by operator' };
    live = [laterUserRule, rule, handWritten];
    vi.setSystemTime(now + 30_001);
    loseWriteResponse = true;
    await reconcile();
    expect(record().state).toBe('removing');
    restart();
    await reconcile();
    expect(record().state).toBe('removed');
    expect(live).toEqual([laterUserRule, handWritten]);
    expect(client.putRules).toHaveBeenCalledTimes(2);
    expect(queueTeamarrPenalty(store, { ...record(), expiresAt: Date.now() + 1_000 })).toBe(false);
  });

  it('removes an expired rule even when a pending addition cannot be reauthorized', async () => {
    stage();
    const options = { target, source, client, allowAdd: () => true };
    await reconcileTeamarrPenalties(store, { ...options, catalogue: catalogue() });
    const expired = record();
    expect(expired.state).toBe('active');

    vi.setSystemTime(expired.expiresAt + 1);
    const next = { ...stream, id: 11, streamHash: 'next', name: 'Other stream' };
    expect(
      queueTeamarrPenalty(store, {
        target,
        source,
        stream: next,
        scope: { kind: 'global', channelIds: [21], programme: null },
        evidence: { observationId: 'obs-2', observedAt: Date.now(), kind: 'loop' },
        expiresAt: Date.now() + 30_000,
      }),
    ).toBe(true);
    const snap = catalogue();
    snap.channels.push({ ...snap.channels[0]!, id: 21, streams: [next.id] });
    snap.streams.push({ ...snap.streams[0]!, ...next });
    const readBeforeAdd = vi.fn(async () => null);
    const state = (id: number) =>
      store.teamarrPenalties(target).find((row) => row.stream.id === id)?.state;

    await reconcileTeamarrPenalties(store, { ...options, catalogue: snap, readBeforeAdd });
    expect(live).toEqual([handWritten]);
    expect(state(stream.id)).toBe('removed');
    expect(state(next.id)).toBe('queued');
    expect(readBeforeAdd).not.toHaveBeenCalled();

    await reconcileTeamarrPenalties(store, {
      ...options,
      catalogue: snap,
      readBeforeAdd: client.rules,
    });
    expect(state(next.id)).toBe('active');
  });

  it('never adopts a user penalty or deletes an edited marked rule', async () => {
    stage();
    live.push(exactNameRule(stream.name));
    await reconcileTeamarrPenalties(store, {
      target,
      source,
      catalogue: catalogue(),
      client,
      allowAdd: () => true,
    });
    expect(record().state).toBe('conflict');
    expect(client.putRules).not.toHaveBeenCalled();

    store.saveTeamarrPenalty({ ...record(), state: 'active' });
    const edited = { ...record().rule, points: -55 };
    live.push(edited);
    vi.setSystemTime(now + 30_001);
    await reconcileTeamarrPenalties(store, { target, source, catalogue: null, client });
    expect(record().state).toBe('conflict');
    expect(live).toContainEqual(edited);
    expect(client.putRules).not.toHaveBeenCalled();
  });

  it('won’t write over an intervening edit and re-plans orphan cleanup from live rules', async () => {
    stage();
    await reconcileTeamarrPenalties(store, {
      target,
      source,
      catalogue: catalogue(),
      client,
      allowAdd: () => true,
    });
    expect(record().state).toBe('active');
    const edited = { ...handWritten, points: 30 };
    const next = [edited, record().rule];
    client.rules
      .mockImplementationOnce(async () => live)
      .mockImplementationOnce(async () => {
        live = next;
        return live;
      });
    const orphan = { ...catalogue(), streams: [{ ...catalogue().streams[0]!, streamHash: 'new' }] };
    await reconcileTeamarrPenalties(store, { target, source, catalogue: orphan, client });
    expect(live).toEqual(next);
    expect(record().state).toBe('active');
    const lease = store.tryTeamarrRuleLock(target)!;
    await reconcileTeamarrPenalties(store, { target, source, catalogue: orphan, client });
    expect(live).toEqual(next);
    lease.release();
    await reconcileTeamarrPenalties(store, { target, source, catalogue: orphan, client });
    expect(live).toEqual([edited]);
    expect(record().state).toBe('removed');
  });
});
