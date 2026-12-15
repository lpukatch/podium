import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GroupPolicy } from '@/lib/eligibility';

const mocks = vi.hoisted(() => ({
  guide: vi.fn(),
  policy: vi.fn(),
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
    attentionHolds() {
      return new Map();
    }
    close() {}
  },
}));

import { GET } from './route';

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
});
