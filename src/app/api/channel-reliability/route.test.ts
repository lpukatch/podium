import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelReliabilityReport } from '@/lib/channel-reliability';
import { AFTER_EPG_START, ASSIGNED, DEFAULT_POLICY } from '@/lib/eligibility';
import type { ProbeResult } from '@/lib/probe';
import { Store } from '@/lib/store';
import { GET } from './route';

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  guide: vi.fn(),
  url: 'https://dispatcharr.example',
  ttl: 60_000,
  dbPath: ':memory:',
  identityFixture: false,
}));

vi.mock('@/lib/dispatcharr', () => ({
  DispatcharrClient: class {
    login = mocks.login;
    epgWindow = mocks.guide;
  },
}));

vi.mock('@/lib/server/state', () => ({
  cachedCatalogue: () => ({
    fetchedAt: Date.now(),
    channels: mocks.identityFixture
      ? [
          { id: 7, groupId: 10, streams: [11] },
          { id: 8, groupId: 10, streams: [12] },
        ]
      : [{ id: 7, groupId: 10, tvgId: 'sports', streams: [] }],
    groups: [{ id: 10, name: 'Sports' }],
    providers: [],
    streams: mocks.identityFixture
      ? [
          { id: 11, streamHash: 'replacement', providerId: 1 },
          { id: 12, streamHash: 'unchanged', providerId: 1 },
        ]
      : [],
  }),
  channelCeilings: () => new Map(),
  channelFloors: () => new Map(),
  config: () => ({
    dbPath: mocks.dbPath,
    DISPATCHARR_URL: mocks.url,
    hasCredentials: true,
    PODIUM_EPG_TTL_MS: mocks.ttl,
    PODIUM_MAX_AGE_MS: 3_600_000,
    PODIUM_SOAK_MAX_AGE_MS: 86_400_000,
  }),
  groupPatterns: () => [],
  matcher: () => ({ rules: new Map() }),
  ordering: () => undefined,
  policies: () =>
    new Map([
      [10, { ...DEFAULT_POLICY, mode: mocks.identityFixture ? ASSIGNED : AFTER_EPG_START }],
    ]),
}));

async function channelState() {
  const response = await GET();
  expect(response.status).toBe(200);
  const report = (await response.json()) as ChannelReliabilityReport;
  return report.channels[0]?.state;
}

describe('reliability programme guide', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.ttl = 60_000;
  });

  it('distinguishes an unreadable guide from a channel missing in a readable guide', async () => {
    mocks.url = 'https://first-guide.example';
    mocks.guide.mockResolvedValueOnce([]);
    expect(await channelState()).toBe('schedule-unavailable');

    mocks.guide.mockResolvedValueOnce([{ tvg_id: 'news' }]);
    expect(await channelState()).toBe('missing-epg');
  });

  it('shares an in-flight request and reuses the fresh guide without logging in again', async () => {
    mocks.url = 'https://cached-guide.example';
    mocks.guide.mockResolvedValue([{ tvg_id: 'news' }]);

    expect(await Promise.all([channelState(), channelState()])).toEqual([
      'missing-epg',
      'missing-epg',
    ]);
    expect(await channelState()).toBe('missing-epg');
    expect(mocks.login).toHaveBeenCalledTimes(1);
    expect(mocks.guide).toHaveBeenCalledTimes(1);
  });

  it('falls back to the last good guide only for the same Dispatcharr server', async () => {
    mocks.url = 'https://last-good.example';
    mocks.ttl = 0;
    mocks.guide.mockResolvedValueOnce([{ tvg_id: 'news' }]);
    expect(await channelState()).toBe('missing-epg');

    mocks.guide.mockRejectedValueOnce(new Error('Guide offline'));
    expect(await channelState()).toBe('missing-epg');

    mocks.url = 'https://different-server.example';
    mocks.guide.mockResolvedValueOnce([]);
    expect(await channelState()).toBe('schedule-unavailable');
  });
});

it('counts probe and soak results only for the current stream identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-reliability-'));
  mocks.dbPath = join(dir, 'podium.db');
  mocks.identityFixture = true;
  try {
    const store = new Store(mocks.dbPath);
    try {
      const result = {
        alive: true,
        black: false,
        width: 1920,
        height: 1080,
        bitrateKbps: 5000,
      } as ProbeResult;
      const soak = {
        heldMs: 40_000,
        drops: 0,
        failedDials: 0,
        unreachable: false,
        stopped: false,
        legs: [],
      };
      store.put(11, 'previous', result);
      store.finishSoak(11, soak, undefined, 'previous');
      store.put(12, 'unchanged', result);
      store.finishSoak(12, soak, undefined, 'unchanged');
    } finally {
      store.close();
    }

    const response = await GET();
    expect(response.status).toBe(200);
    const report: ChannelReliabilityReport = await response.json();
    expect(report.channels).toMatchObject([
      { id: 7, state: 'awaiting', measuredPrimary: false, metrics: ['unmeasured'] },
      {
        id: 8,
        state: 'degraded',
        measuredPrimary: true,
        metrics: ['healthy-primary', 'single-feed', 'fresh-primary', 'long-check'],
      },
    ]);
  } finally {
    mocks.dbPath = ':memory:';
    mocks.identityFixture = false;
    rmSync(dir, { recursive: true, force: true });
  }
});
