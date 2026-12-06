import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DispatcharrClient, DispatcharrError } from '@/lib/dispatcharr';
import { noteStreamOrder, snapshot } from '@/lib/server/state';
import { Store } from '@/lib/store';
import { ResponseTooLargeError } from '@/lib/upstream-body';
import { POST } from './[channelId]/route';

vi.mock('@/lib/server/state', async () => ({
  config: (await import('@/lib/config')).loadConfig,
  noteStreamOrder: vi.fn(),
  snapshot: vi.fn(async () => ({ streams: [], providers: [] })),
}));

describe('unassigning an audio outlier', () => {
  let dir: string;
  let store: Store;
  const channel = {
    id: 1,
    name: 'ESPN',
    tvgId: '',
    isRadio: false,
    groupId: null,
    streams: [2, 3],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    dir = mkdtempSync(join(tmpdir(), 'podium-unassign-'));
    vi.stubEnv('PODIUM_DATA_DIR', dir);
    vi.stubEnv('DISPATCHARR_API_KEY', 'test');
    vi.stubEnv('PODIUM_DRY_RUN', 'false');
    store = new Store(join(dir, 'podium.db'));
    vi.spyOn(DispatcharrClient.prototype, 'login').mockResolvedValue(undefined);
    vi.spyOn(DispatcharrClient.prototype, 'channel').mockResolvedValue(channel);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const unassign = (body: { streamId: number; blockIfAbsent?: boolean }) =>
    POST(
      new Request('http://podium/api/unassign/1', { method: 'POST', body: JSON.stringify(body) }),
      { params: Promise.resolve({ channelId: '1' }) },
    );

  it('blocks an unassigned candidate only when explicitly requested, without changing the lineup', async () => {
    const write = vi.spyOn(DispatcharrClient.prototype, 'setStreamOrder').mockResolvedValue();
    expect((await unassign({ streamId: 4 })).status).toBe(200);
    expect(store.assignBlocks(1).size).toBe(0);

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await unassign({ streamId: 4, blockIfAbsent: true });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'unchanged', order: [2, 3] });
    }
    expect(store.assignBlocks(1)).toEqual(new Set([4]));
    expect(store.assignBlocks(2).size).toBe(0);
    expect(write).not.toHaveBeenCalled();
  });

  it('removes and blocks an assigned outlier only after a successful upstream write', async () => {
    const write = vi
      .spyOn(DispatcharrClient.prototype, 'setStreamOrder')
      .mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValue(undefined);
    expect((await unassign({ streamId: 2, blockIfAbsent: true })).status).toBe(500);
    expect(store.assignBlocks(1).size).toBe(0);

    const response = await unassign({ streamId: 2, blockIfAbsent: true });
    expect(response.status).toBe(200);
    expect(write).toHaveBeenLastCalledWith(1, [3]);
    expect(store.assignBlocks(1)).toEqual(new Set([2]));
  });

  it('reports a successful removal when the catalogue crawl fails after the write', async () => {
    const write = vi.spyOn(DispatcharrClient.prototype, 'setStreamOrder').mockResolvedValue();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(snapshot).mockRejectedValueOnce(new DispatcharrError('upstream response body', 503));
    const rows = [
      { channelId: 1, channelName: 'ESPN', slot: 0, streamId: 2, providerId: 0, providerName: '0' },
    ];
    store.replaceCatalogue(rows, 'run-1');

    const response = await unassign({ streamId: 2 });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'removed',
      previous: [2, 3],
      order: [3],
    });
    expect(write).toHaveBeenCalledExactlyOnceWith(1, [3]);
    expect(store.assignBlocks(1)).toEqual(new Set([2]));
    expect(noteStreamOrder).toHaveBeenCalledExactlyOnceWith(1, [3], join(dir, 'catalogue.json'));
    expect(store.catalogue().rows).toEqual(rows);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/ unassign channel 1: catalogue refresh failed \(HTTP 503\)$/),
    );
    expect(warn.mock.calls[0]?.[0]).not.toContain('upstream response body');
  });

  it.each([
    ['ECONNREFUSED', new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })],
    ['network error', new TypeError('fetch failed', { cause: { code: 'untrusted error text' } })],
    ['timeout', new DOMException('deadline exceeded', 'TimeoutError')],
    ['response too large', new ResponseTooLargeError(1024)],
    ['invalid JSON', new SyntaxError('untrusted error text')],
    ['Dispatcharr error', new DispatcharrError('untrusted error text')],
  ])('reports %s without failing the removal or logging upstream text', async (reason, error) => {
    vi.spyOn(DispatcharrClient.prototype, 'setStreamOrder').mockResolvedValue();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(snapshot).mockRejectedValueOnce(error);

    const response = await unassign({ streamId: 2 });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'removed', order: [3] });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        new RegExp(` unassign channel 1: catalogue refresh failed \\(${reason}\\)$`),
      ),
    );
    expect(warn.mock.calls[0]?.[0]).not.toContain('untrusted error text');
  });
});
