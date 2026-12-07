import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  snapshot: vi.fn(),
  index: vi.fn(),
  matcher: vi.fn(),
  claims: vi.fn(),
  policies: () => new Map(),
  groupPatterns: () => [],
}));
vi.mock('@/lib/server/state', () => state);

import { GET } from './route';

describe('stream search', () => {
  beforeEach(() => {
    state.snapshot.mockResolvedValue({
      providers: [
        { id: 1, name: 'Provider C' },
        { id: 2, name: 'Provider D' },
      ],
      channels: [
        { id: 71795, groupId: 4273 },
        { id: 12, groupId: 4273 },
      ],
      groups: [{ id: 4273, name: 'TV' }],
      streams: [
        { id: 1, providerId: 1, name: 'NBC HD' },
        { id: 2, providerId: 2, name: 'NBC SD' },
        { id: 3, providerId: 1, name: '体育 || Sports Network' },
      ],
    });
    state.index.mockResolvedValue({
      normalized: new Map([
        [1, { name: 'NBC', prefixes: [] }],
        [2, { name: 'NBC', prefixes: [] }],
        [3, { name: 'Sports Network', prefixes: ['体育'] }],
      ]),
    });
  });

  async function search(
    rules: Array<[number, { name: string; streams: number[] }]>,
    query = 'NBC',
  ) {
    const claimedByStream = new Map<number, Array<{ id: number; name: string }>>();
    for (const [id, rule] of rules) {
      for (const streamId of rule.streams) {
        const owners = claimedByStream.get(streamId) ?? [];
        owners.push({ id, name: rule.name });
        claimedByStream.set(streamId, owners);
      }
    }
    state.claims.mockResolvedValue({
      claimedByStream,
      claimedIds: new Set(),
      hitsByChannel: new Map(),
    });
    state.matcher.mockReturnValue({
      rules: new Map(rules),
      match: (rule: { streams: number[] }) => new Map(rule.streams.map((id) => [id, true])),
      key: (name: string) => name.toLowerCase(),
    });
    const response = await GET(
      new Request(`http://localhost/api/streams?q=${encodeURIComponent(query)}`),
    );
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  }

  it.each(['体育', '||'])('finds only literal matches when searching for %s', async (query) => {
    const body = await search([], query);
    expect(body.total).toBe(1);
    expect(body.groups).toMatchObject([{ normalized: 'Sports Network' }]);
  });

  it('returns no groups when a query with an empty folded key has no literal match', async () => {
    const body = await search([], '新闻');
    expect(body).toMatchObject({ total: 0, groups: [], truncated: false });
  });

  it('returns a stable channel ID even when the rule has a display name', async () => {
    const body = await search([[71795, { name: 'NBC channel', streams: [1, 2] }]]);
    expect(body.groups[0]).toMatchObject({
      count: 2,
      claimedBy: 'NBC channel',
      claimedByChannelIds: [71795],
    });
  });

  it('retains every owner, including when another rule claims the same stream first', async () => {
    const body = await search([
      [12, { name: 'Other NBC', streams: [1] }],
      [71795, { name: '', streams: [1, 2] }],
    ]);
    expect(body.groups[0].claimedBy).toBe('Other NBC');
    expect(body.groups[0].claimedByChannelIds).toEqual([12, 71795]);
  });

  it('returns no owners for unclaimed results', async () => {
    const body = await search([]);
    expect(body.groups[0].claimedBy).toBeNull();
    expect(body.groups[0].claimedByChannelIds).toEqual([]);
    expect(body.groups[0].isFast).toBe(false);
  });

  it('marks a result as isFast if any stream carries a FAST prefix', async () => {
    state.index.mockResolvedValue({
      normalized: new Map([
        [1, { name: 'NBC', prefixes: ['Amazon US'], isFast: true }],
        [2, { name: 'NBC', prefixes: [] }],
        [3, { name: 'Sports Network', prefixes: ['体育'] }],
      ]),
    });
    const body = await search([]);
    expect(body.groups[0].isFast).toBe(true);
  });
});
