import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as apply } from '@/app/api/apply/[channelId]/route';
import { type Channel, DispatcharrClient } from '@/lib/dispatcharr';
import { ASSIGNED, DEFAULT_POLICY } from '@/lib/eligibility';
import type { ProbeResult } from '@/lib/probe';
import { reorderChannelKey } from '@/lib/reorder-history';
import { noteStreamOrder, policies, snapshot } from '@/lib/server/state';
import { REORDER_HISTORY_MS, REORDER_HISTORY_PER_CHANNEL, Store } from '@/lib/store';
import { GET, POST } from './[channelId]/route';
import { GET as listRecent } from './route';

vi.mock('@/lib/server/state', async (original) => ({
  ...(await original<typeof import('@/lib/server/state')>()),
  config: (await import('@/lib/config')).loadConfig,
  noteStreamOrder: vi.fn(),
  snapshot: vi.fn(async () => ({ groups: [], streams: [], providers: [] })),
  policies: vi.fn(() => new Map()),
  groupPatterns: vi.fn(() => []),
}));

const upstream = 'http://dispatcharr.invalid';
const url = 'http://podium/api/reorder-history/7';
const context = { params: Promise.resolve({ channelId: '7' }) };

describe('channel reorder history and restore', () => {
  let dir: string;
  let store: Store;
  let live: Channel;

  beforeEach(() => {
    vi.clearAllMocks();
    dir = mkdtempSync(join(tmpdir(), 'podium-reorder-history-'));
    vi.stubEnv('PODIUM_DATA_DIR', dir);
    vi.stubEnv('DISPATCHARR_URL', upstream);
    vi.stubEnv('DISPATCHARR_API_KEY', 'test');
    vi.stubEnv('PODIUM_DRY_RUN', 'false');
    live = {
      id: 7,
      uuid: 'channel-seven',
      name: 'Example',
      tvgId: '',
      groupId: null,
      isRadio: false,
      streams: [1, 2, 3],
    };
    writeFileSync(
      join(dir, 'catalogue.json'),
      JSON.stringify({
        fetchedAt: Date.now(),
        channels: [live],
        groups: [],
        providers: [{ id: 1, name: 'Provider' }],
        streams: [1, 2, 3].map((id) => ({ id, providerId: 1 })),
      }),
    );
    store = new Store(join(dir, 'podium.db'));
    vi.spyOn(DispatcharrClient.prototype, 'login').mockResolvedValue();
    vi.spyOn(DispatcharrClient.prototype, 'epgWindow').mockResolvedValue([]);
    vi.spyOn(DispatcharrClient.prototype, 'channel').mockImplementation(async () => ({ ...live }));
    vi.spyOn(DispatcharrClient.prototype, 'setStreamOrder').mockImplementation(
      async (_id, order) => {
        live.streams = [...order];
      },
    );
  });

  afterEach(() => {
    store.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function historyFixture() {
    store.rememberReorder(
      7,
      reorderChannelKey(upstream, live.uuid),
      'worker',
      [2, 1, 3],
      [1, 2, 3],
    );
    return store.reorderHistory(7)[0]!.id;
  }

  function applyOrder(order: number[], options = {}) {
    return apply(
      new Request('http://podium/api/apply/7', {
        method: 'POST',
        body: JSON.stringify({ order, ...options }),
      }),
      context,
    );
  }

  function restore(id: number) {
    return POST(
      new Request(url, { method: 'POST', body: JSON.stringify({ entryId: id }) }),
      context,
    );
  }

  it('records only successful manual changes to order, not membership changes or no-ops', async () => {
    const write = vi.mocked(DispatcharrClient.prototype.setStreamOrder);
    write.mockRejectedValueOnce(new Error('write failed'));
    expect((await applyOrder([2, 1, 3])).status).toBe(500);
    expect(store.reorderHistory(7)).toEqual([]);

    expect((await applyOrder([2, 1, 3])).status).toBe(200);
    expect((await applyOrder([2, 1, 3])).status).toBe(200);
    expect((await applyOrder([2, 1], { removeUnmatched: true })).status).toBe(200);
    expect((await applyOrder([4, 2, 1], { allowAssign: true })).status).toBe(200);
    expect(store.reorderHistory(7)).toMatchObject([
      { source: 'apply', before: [1, 2, 3], after: [2, 1, 3], restoredAt: null },
    ]);
  });

  it('rejects an expired content preview and records the verified reason for a fresh apply', async () => {
    vi.stubEnv('PODIUM_DEMOTE_CONTENT_FAULTS', 'true');
    live.groupId = 1;
    vi.mocked(policies)
      .mockReturnValueOnce(new Map([[1, { ...DEFAULT_POLICY, mode: ASSIGNED }]]))
      .mockReturnValueOnce(new Map([[1, { ...DEFAULT_POLICY, mode: ASSIGNED }]]))
      .mockReturnValueOnce(new Map([[1, { ...DEFAULT_POLICY, mode: ASSIGNED }]]));
    const catalogue = {
      fetchedAt: Date.now(),
      channels: [live],
      providers: [],
      groups: [],
      streams: [1, 2, 3].map((id) => ({
        id,
        name: `Stream ${id}`,
        url: '',
        providerId: id,
        groupId: null,
        currentViewers: 0,
        streamHash: `hash-${id}`,
      })),
    };
    vi.mocked(snapshot).mockResolvedValueOnce(catalogue).mockResolvedValueOnce(catalogue);
    vi.spyOn(DispatcharrClient.prototype, 'streamStats').mockImplementation(async (id) => ({
      streamHash: `hash-${id}`,
      stats: {},
    }));
    const at = Date.now();
    const expiresAt = at + 60_000;
    const content = { kind: 'freeze', demotedId: 1, preferredId: 2, expiresAt };
    store.put(2, 'hash-2', {
      alive: true,
      black: false,
      width: 1920,
      height: 1080,
      bitrateKbps: 5000,
    } as ProbeResult);
    vi.spyOn(Store.prototype, 'soakResults').mockReturnValue(
      new Map([
        [
          1,
          {
            streamId: 1,
            completedAt: at,
            heldMs: 40_000,
            drops: 0,
            failedDials: 0,
            unreachable: false,
            contentHealth: {
              state: 'confirmed',
              lastObservationId: 'sample',
              lastObservedAt: at,
              freeze: {
                state: 'confirmed',
                observedAt: at,
                expiresAt,
                retryAt: expiresAt,
                seconds: 30,
              },
            },
          },
        ],
      ]),
    );
    expect(
      (
        await applyOrder([2, 1, 3], {
          checkedOrder: [1, 2, 3],
          content: { ...content, expiresAt: at - 1 },
        })
      ).status,
    ).toBe(409);
    expect(DispatcharrClient.prototype.setStreamOrder).not.toHaveBeenCalled();
    expect((await applyOrder([2, 1, 3], { checkedOrder: [1, 2, 3], content })).status).toBe(200);
    expect(store.reorderHistory(7)).toMatchObject([
      { source: 'apply', cause: { kind: 'content', decision: content } },
    ]);
  });

  it('lists locally, previews without writing, then restores and consumes the history entry', async () => {
    const id = historyFixture();
    const list = await GET(new Request(url), context);
    expect(await list.json()).toMatchObject({
      entries: [{ id, before: [2, 1, 3], after: [1, 2, 3] }],
    });
    expect(DispatcharrClient.prototype.channel).not.toHaveBeenCalled();

    const preview = await GET(new Request(`${url}?entry=${id}`), context);
    expect(await preview.json()).toMatchObject({
      current: [1, 2, 3],
      restore: [2, 1, 3],
      dryRun: false,
    });
    expect(DispatcharrClient.prototype.setStreamOrder).not.toHaveBeenCalled();

    const restored = await restore(id);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({
      status: 'restored',
      order: [2, 1, 3],
      historyUpdated: true,
    });
    expect(DispatcharrClient.prototype.channel).toHaveBeenCalledTimes(2);
    expect(DispatcharrClient.prototype.setStreamOrder).toHaveBeenCalledExactlyOnceWith(
      7,
      [2, 1, 3],
    );
    expect(noteStreamOrder).toHaveBeenCalledWith(7, [2, 1, 3], join(dir, 'catalogue.json'));
    expect(store.catalogue().rows.map(({ streamId }) => streamId)).toEqual([2, 1, 3]);
    expect(store.reorderHistory(7)).toMatchObject([{ id, restoredAt: expect.any(Number) }]);

    live.streams = [1, 2, 3];
    expect((await restore(id)).status).toBe(409);
    expect(DispatcharrClient.prototype.setStreamOrder).toHaveBeenCalledTimes(1);
  });

  it('lists recent changes across current channels without contacting Dispatcharr', async () => {
    const second = { ...live, id: 8, uuid: 'channel-eight', name: 'Second channel' };
    const at = Date.now();
    writeFileSync(
      join(dir, 'catalogue.json'),
      JSON.stringify({
        fetchedAt: at,
        channels: [live, second],
        groups: [],
        providers: [],
        streams: [],
      }),
    );
    vi.spyOn(Date, 'now').mockReturnValueOnce(at - REORDER_HISTORY_MS - 1);
    store.rememberReorder(8, reorderChannelKey(upstream, second.uuid), 'worker', [1, 2], [2, 1]);
    const id = historyFixture();
    store.rememberReorder(7, reorderChannelKey(upstream, 'replaced'), 'worker', [1, 2], [2, 1]);
    store.rememberReorder(
      8,
      reorderChannelKey(upstream, second.uuid),
      'apply',
      [1, 2, 3],
      [1, 3, 2],
    );
    const response = listRecent();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      entries: [
        {
          channelId: 8,
          channelName: 'Second channel',
          source: 'apply',
          beforePrimary: 1,
          afterPrimary: 1,
        },
        { id, channelId: 7, channelName: 'Example', beforePrimary: 2, afterPrimary: 1 },
      ],
    });
    expect(DispatcharrClient.prototype.login).not.toHaveBeenCalled();
    expect(DispatcharrClient.prototype.setStreamOrder).not.toHaveBeenCalled();
  });

  it.each([{ edited: [2, 1, 3] }, { edited: [2, 3] }, { edited: [4, 1, 2, 3] }])(
    'refuses an external stream order change after preview ($edited)',
    async ({ edited }) => {
      const id = historyFixture();
      expect((await GET(new Request(`${url}?entry=${id}`), context)).status).toBe(200);
      live.streams = edited;
      expect((await restore(id)).status).toBe(409);
      expect(DispatcharrClient.prototype.setStreamOrder).not.toHaveBeenCalled();
      expect(store.reorderHistory(7)[0]?.restoredAt).toBeNull();
    },
  );

  it('refuses to use an entry for a different channel with the same numeric ID', async () => {
    const id = historyFixture();
    live.uuid = 'replacement-channel';
    expect((await restore(id)).status).toBe(409);
    expect(DispatcharrClient.prototype.setStreamOrder).not.toHaveBeenCalled();
  });

  it('refuses dry-run writes and leaves failed restores available to retry', async () => {
    const id = historyFixture();
    vi.stubEnv('PODIUM_DRY_RUN', 'true');
    expect((await applyOrder([2, 1, 3])).status).toBe(409);
    expect((await restore(id)).status).toBe(409);
    expect(DispatcharrClient.prototype.setStreamOrder).not.toHaveBeenCalled();
    expect(store.reorderHistory(7)).toHaveLength(1);

    vi.stubEnv('PODIUM_DRY_RUN', 'false');
    vi.mocked(DispatcharrClient.prototype.setStreamOrder).mockRejectedValueOnce(
      new Error('write failed'),
    );
    expect((await restore(id)).status).toBe(500);
    expect(store.reorderHistory(7)[0]?.restoredAt).toBeNull();
    expect((await restore(id)).status).toBe(200);
  });

  it('refuses a restore while another database connection holds the channel order lock', async () => {
    const id = historyFixture();
    const lock = store.tryChannelOrderLock(7);
    expect(lock).not.toBeNull();
    try {
      expect((await restore(id)).status).toBe(409);
      expect(DispatcharrClient.prototype.channel).not.toHaveBeenCalled();
    } finally {
      lock?.release();
    }
    expect((await restore(id)).status).toBe(200);
  });

  it('caps history per channel and hides entries past retention', () => {
    const key = reorderChannelKey(upstream, live.uuid);
    for (let n = 0; n <= REORDER_HISTORY_PER_CHANNEL; n++) {
      store.rememberReorder(7, key, 'worker', [1, 2, 3], [2, 1, 3]);
    }
    store.rememberReorder(8, key, 'worker', [1, 2, 3], [2, 1, 3]);
    const entries = store.reorderHistory(7);
    expect(entries).toHaveLength(REORDER_HISTORY_PER_CHANNEL);
    expect(store.reorderHistory(8)).toHaveLength(1);
    expect(store.reorderHistoryEntry(7, entries.at(-1)!.id - 1)).toBeNull();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + REORDER_HISTORY_MS + 1);
    expect(store.reorderHistory(7)).toEqual([]);
    expect(store.reorderHistoryEntry(7, entries[0]!.id)).toBeNull();
  });
});
