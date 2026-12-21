import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Store } from '@/lib/store';
import { DELETE, POST } from './[channelId]/route';

let dir: string;
let store: Store;
const now = 1_800_000_000_000;
const url = 'http://podium/api/channel-pause/7';
const context = (channelId = '7') => ({ params: Promise.resolve({ channelId }) });
const pause = (minutes: unknown, channelId?: string) =>
  POST(new Request(url, { method: 'POST', body: JSON.stringify({ minutes }) }), context(channelId));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'podium-channel-pause-'));
  vi.stubEnv('PODIUM_DATA_DIR', dir);
  vi.spyOn(Date, 'now').mockReturnValue(now);
  store = new Store(join(dir, 'podium.db'));
});

afterEach(() => {
  store.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('persists the pause for the worker, expires at the deadline, and can be cleared early', async () => {
  const until = now + 30 * 60_000;
  expect(await (await pause(30)).json()).toEqual({
    channelId: 7,
    paused: true,
    pausedUntil: until,
  });
  expect(store.channelPauses(until - 1)).toEqual(new Map([[7, until]]));
  expect(store.channelPauses(until)).toEqual(new Map());

  await pause(60, '8');
  const response = await DELETE(new Request(url, { method: 'DELETE' }), context());
  expect(await response.json()).toEqual({ channelId: 7, paused: false, pausedUntil: null });
  expect(store.channelPauses()).toEqual(new Map([[8, now + 60 * 60_000]]));
});

it('pauses indefinitely by default and can resume manually', async () => {
  const response = await POST(new Request(url, { method: 'POST' }), context());
  expect(await response.json()).toEqual({ channelId: 7, paused: true, pausedUntil: null });
  const later = now + 365 * 24 * 60 * 60_000;
  expect(store.channelPauses(later)).toEqual(new Map([[7, null]]));
  expect(store.isChannelPaused(7, later)).toBe(true);

  await DELETE(new Request(url, { method: 'DELETE' }), context());
  expect(store.isChannelPaused(7, later)).toBe(false);
});

it('accepts timers that span multiple days', async () => {
  const minutes = 30 * 24 * 60;
  const until = now + minutes * 60_000;
  expect(await (await pause(minutes)).json()).toEqual({
    channelId: 7,
    paused: true,
    pausedUntil: until,
  });
  expect(store.isChannelPaused(7, until - 1)).toBe(true);
  expect(store.isChannelPaused(7, until)).toBe(false);
});

it('does not report success while a channel write is in progress', async () => {
  const lock = store.tryChannelOrderLock(7)!;
  try {
    expect((await pause(undefined)).status).toBe(409);
    expect((await pause(30)).status).toBe(409);
    expect(store.isChannelPaused(7)).toBe(false);
  } finally {
    lock.release();
  }
  expect((await pause(30)).status).toBe(200);
});

it('rejects invalid durations and channel IDs', async () => {
  for (const minutes of [0, -1, 1.5, 30 * 24 * 60 + 1, '30', null]) {
    expect((await pause(minutes)).status).toBe(400);
  }
  expect((await pause(30, '1e2')).status).toBe(400);
  expect(store.channelPauses().size).toBe(0);
});
