import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupPolicy } from '@/lib/eligibility';

const mocks = vi.hoisted(() => ({
  guide: vi.fn(),
  policy: vi.fn(),
  updateHold: vi.fn(),
  url: 'https://dispatcharr.example',
}));

vi.mock('@/lib/dispatcharr', () => ({
  DispatcharrClient: class {
    async login() {}
    epgWindow = mocks.guide;
  },
}));
vi.mock('@/lib/server/state', () => ({
  channelCeilings: () => new Map(),
  channelFloors: () => new Map(),
  claims: () => ({
    claimedIds: new Set([11, 12, 13, 14, 15]),
    hitsByChannel: new Map([[1, [[11], [12], [13], [14], [15]]]]),
  }),
  config: () => ({
    dbPath: ':memory:',
    DISPATCHARR_URL: mocks.url,
    PODIUM_EPG_TTL_MS: 0,
    PODIUM_MIN_BITRATE_KBPS: 500,
  }),
  groupPatterns: () => [],
  ordering: () => undefined,
  policies: () => new Map([[10, mocks.policy()]]),
  snapshot: () => ({
    channels: [{ id: 1, groupId: 10, name: 'Sports', tvgId: 'sports', streams: [11, 12, 13, 14] }],
    groups: [{ id: 10, name: 'Sports' }],
    providers: [],
    streams: [11, 12, 13, 14, 15].map((id) => ({
      id,
      name: `Source ${id}`,
      providerId: id < 14 ? 1 : 2,
      streamHash: `stream-${id}`,
    })),
  }),
}));
vi.mock('@/lib/store', () => ({
  Store: class {
    verdicts() {
      return new Map(
        [11, 12, 13, 14, 15].map((id) => [
          id,
          { result: { alive: true, width: 1920, height: 1080, bitrateKbps: 4000 } },
        ]),
      );
    }
    soakResults() {
      return new Map();
    }
    recentHoldingScreens() {
      return new Map();
    }
    attentionHolds() {
      return new Map();
    }
    updateAttentionHold = mocks.updateHold;
    close() {}
  },
}));

import { GET, POST } from './route';

async function inbox() {
  const response = await GET();
  expect(response.status).toBe(200);
  return response.json();
}

describe('Needs attention guide and recommendations', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.policy.mockReturnValue({
      mode: 'after_epg_start',
      graceMinutes: 0,
    } satisfies Partial<GroupPolicy>);
  });

  it('treats an empty initial guide as unavailable and uses the last good guide on refresh failure', async () => {
    mocks.guide.mockResolvedValueOnce([]);
    expect(await inbox()).toEqual({ findings: [], guideUnavailable: true });

    // A populated guide with no matching programme is a real coverage gap.
    mocks.guide.mockResolvedValueOnce([{ tvg_id: 'other' }]);
    const gap = {
      findings: [expect.objectContaining({ kind: 'epg-gap' })],
      guideUnavailable: false,
    };
    expect(await inbox()).toEqual(gap);
    mocks.guide.mockResolvedValueOnce([]);
    expect(await inbox()).toEqual(gap);
    mocks.guide.mockRejectedValueOnce(new Error('guide offline'));
    expect(await inbox()).toEqual(gap);
  });

  it('recommends an unassigned match ahead of a stream already serving as a later backup', async () => {
    mocks.policy.mockReturnValue({ mode: 'always' } satisfies Partial<GroupPolicy>);
    mocks.guide.mockResolvedValue([]);
    expect((await inbox()).findings).toEqual([
      expect.objectContaining({
        kind: 'diversify',
        evidence: expect.stringContaining('Source 15'),
      }),
    ]);
  });

  it('scopes an intentional loop exemption to an assigned stream identity', async () => {
    const exempt = (streamId: number, action = 'exempt-loop') =>
      POST(
        new Request('http://localhost/api/attention', {
          method: 'POST',
          body: JSON.stringify({ channelId: 1, streamId, kind: 'loop', action }),
        }),
      );

    expect((await exempt(15)).status).toBe(404);
    expect(mocks.updateHold).not.toHaveBeenCalled();
    expect((await exempt(11)).status).toBe(200);
    expect(mocks.updateHold).toHaveBeenCalledWith(
      expect.any(String),
      'intentional-loop:[11,"stream-11"]',
      null,
    );
    expect((await exempt(11, 'remove-loop-exemption')).status).toBe(200);
    expect(mocks.updateHold).toHaveBeenLastCalledWith(
      expect.any(String),
      'intentional-loop:[11,"stream-11"]',
      undefined,
    );
  });

  it.each([
    { mode: 'always', requireLive: true, hasLive: false, target: 'next' },
    { mode: 'assigned', requireLive: true, hasLive: true, target: 'next' },
    { mode: 'after_epg_start', requireLive: false, hasLive: true, target: 'next' },
    { mode: 'after_epg_start', requireLive: true, hasLive: true, target: 'live' },
  ] as const)('uses the $target programme for $mode (requireLive: $requireLive)', async (test) => {
    const { mode, requireLive, hasLive, target } = test;
    mocks.policy.mockReturnValue({
      mode,
      requireLive,
      graceMinutes: 0,
    } satisfies Partial<GroupPolicy>);
    const now = Date.now();
    const next = now + 60_000;
    const live = now + 120_000;
    mocks.guide.mockResolvedValue([
      { tvg_id: 'sports', start_time: new Date(next).toISOString(), is_live: false },
      ...(hasLive
        ? [{ tvg_id: 'sports', start_time: new Date(live).toISOString(), is_live: true }]
        : []),
    ]);
    const until = target === 'live' ? live : next;
    const kind = mode === 'after_epg_start' ? 'epg-gap' : 'diversify';
    expect((await inbox()).findings).toEqual([
      expect.objectContaining({ kind, nextEventAt: until }),
    ]);

    const response = await POST(
      new Request('http://localhost/api/attention', {
        method: 'POST',
        body: JSON.stringify({ channelId: 1, kind, action: 'snooze' }),
      }),
    );
    expect(response.status).toBe(200);
    expect(mocks.updateHold).toHaveBeenCalledWith(expect.any(String), kind, until);
  });
});
