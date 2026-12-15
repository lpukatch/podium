import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelReliabilityReport } from '@/lib/channel-reliability';
import { AFTER_EPG_START, DEFAULT_POLICY } from '@/lib/eligibility';
import { GET } from './route';

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  guide: vi.fn(),
  url: 'https://dispatcharr.example',
  ttl: 60_000,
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
    channels: [{ id: 7, groupId: 10, tvgId: 'sports', streams: [] }],
    groups: [{ id: 10, name: 'Sports' }],
    providers: [],
    streams: [],
  }),
  channelCeilings: () => new Map(),
  channelFloors: () => new Map(),
  config: () => ({
    dbPath: ':memory:',
    DISPATCHARR_URL: mocks.url,
    hasCredentials: true,
    PODIUM_EPG_TTL_MS: mocks.ttl,
    PODIUM_MAX_AGE_MS: 3_600_000,
    PODIUM_SOAK_MAX_AGE_MS: 86_400_000,
  }),
  groupPatterns: () => [],
  matcher: () => ({ rules: new Map() }),
  ordering: () => undefined,
  policies: () => new Map([[10, { ...DEFAULT_POLICY, mode: AFTER_EPG_START }]]),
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
