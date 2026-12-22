import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Matcher } from '@/lib/matcher';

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
    caseSensitive = false,
    limit?: string,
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
    state.matcher.mockReturnValue(new Matcher(new Map(), undefined, caseSensitive));
    const url = new URL('http://localhost/api/streams');
    url.searchParams.set('q', query);
    if (limit !== undefined) url.searchParams.set('limit', limit);
    const response = await GET(new Request(url));
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body;
  }

  it.each([
    [undefined, 60],
    ['not-a-number', 60],
    ['', 60],
    [' ', 60],
    ['-1', 60],
    ['1.5', 60],
    ['Infinity', 60],
    ['1e3', 60],
    ['0x10', 60],
    ['+5', 60],
    ['-0', 60],
    [' 5 ', 60],
    ['9007199254740992', 60],
    ['0', 0],
    ['2', 2],
    ['201', 200],
  ])('uses the correct group count and truncation for limit %j', async (limit, expectedCount) => {
    const total = 201;
    const streams = Array.from({ length: total }, (_, id) => ({
      id,
      providerId: 1,
      name: `News ${id}`,
    }));
    state.snapshot.mockResolvedValue({ providers: [], streams });
    state.index.mockResolvedValue({ normalized: new Map() });

    const body = await search([], 'news', false, limit);

    expect(body.total).toBe(total);
    expect(body.groups).toHaveLength(expectedCount);
    expect(body.truncated).toBe(true);
  });

  it.each(['体育', '||'])('finds only literal matches when searching for %s', async (query) => {
    const body = await search([], query);
    expect(body.total).toBe(1);
    expect(body.groups).toMatchObject([{ normalized: 'Sports Network' }]);
  });

  it.each(['新闻', '##'])('returns no groups when %s has no literal match', async (query) => {
    const body = await search([], query);
    expect(body).toMatchObject({ total: 0, groups: [], truncated: false });
  });

  it.each(['NHK 東京', 'nhk東京'])('retains the non-Latin part of %s', async (query) => {
    state.snapshot.mockResolvedValue({
      providers: [],
      streams: [
        { id: 1, providerId: 1, name: 'NHK 東京 HD' },
        { id: 2, providerId: 2, name: 'NHK 大阪 HD' },
        { id: 3, providerId: 1, name: 'NHK World' },
      ],
    });
    state.index.mockResolvedValue({
      normalized: new Map([
        [1, { name: 'NHK 東京', prefixes: [] }],
        [2, { name: 'NHK 大阪', prefixes: [] }],
        [3, { name: 'NHK World', prefixes: [] }],
      ]),
    });

    const body = await search([], query);
    expect(body.total).toBe(1);
    expect(body.groups).toMatchObject([
      { normalized: 'NHK 東京', count: 1, samples: ['NHK 東京 HD'] },
    ]);
  });

  it.each([
    ['ıstanbul', 'ISTANBUL'],
    ['łódź', 'LODZ'],
    ['łódź', 'ŁÓ-DŹ'],
    ['lodz', 'ŁÓDŹ'],
    ['sportsnetwork', 'Sports 新闻 Network'],
  ])('matches %s against %s with forgiving catalogue search', async (query, name) => {
    state.snapshot.mockResolvedValue({
      providers: [],
      streams: [{ id: 1, providerId: 1, name: `${name} HD` }],
    });
    state.index.mockResolvedValue({
      normalized: new Map([[1, { name, prefixes: [] }]]),
    });

    const body = await search([], query);
    expect(body.total).toBe(1);
    expect(body.groups).toMatchObject([{ normalized: name }]);
  });

  it('does not drop an unsupported Latin letter from a query', async () => {
    state.snapshot.mockResolvedValue({
      providers: [],
      streams: [{ id: 1, providerId: 1, name: '2 News HD' }],
    });
    state.index.mockResolvedValue({
      normalized: new Map([[1, { name: '2 News', prefixes: [] }]]),
    });

    expect(await search([], 'ø2')).toMatchObject({ total: 0, groups: [] });
  });

  it('searches both forms of indexed names and picks up renamed streams after a refresh', async () => {
    const catalogue = (name: string) => {
      state.snapshot.mockResolvedValue({
        providers: [],
        streams: [{ id: 1, providerId: 1, name: `${name} HD` }],
      });
      state.index.mockResolvedValue({ normalized: new Map([[1, { name, prefixes: [] }]]) });
    };
    catalogue('Sports 新闻 Network');
    expect(await search([], 'sportsnetwork')).toMatchObject({ total: 1 });
    expect(await search([], 'sports新闻network')).toMatchObject({ total: 1 });

    catalogue('Sports 東京 Network');
    expect(await search([], 'sports新闻network')).toMatchObject({ total: 0 });
    expect(await search([], 'sports東京network')).toMatchObject({ total: 1 });
  });

  it('searches without case or punctuation sensitivity but groups by the configured alias key', async () => {
    state.snapshot.mockResolvedValue({
      providers: [],
      streams: [
        { id: 1, providerId: 1, name: 'NBC-News HD' },
        { id: 2, providerId: 2, name: 'NBC News HD' },
      ],
    });
    state.index.mockResolvedValue({
      normalized: new Map([
        [1, { name: 'NBC-News', prefixes: [] }],
        [2, { name: 'NBC News', prefixes: [] }],
      ]),
    });

    const body = await search([], 'nbcnews', true);
    expect(body.total).toBe(2);
    expect(body.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ normalized: 'NBC-News', count: 1 }),
        expect.objectContaining({ normalized: 'NBC News', count: 1 }),
      ]),
    );
  });

  it('groups matching streams with empty folded keys by their normalized names', async () => {
    state.snapshot.mockResolvedValue({
      providers: [],
      streams: [
        { id: 1, providerId: 1, name: '新闻频道' },
        { id: 2, providerId: 2, name: '新闻频道 HD' },
        { id: 3, providerId: 1, name: '新闻直播' },
        { id: 4, providerId: 1, name: '新闻' },
      ],
    });
    state.index.mockResolvedValue({
      normalized: new Map([
        [1, { name: '新闻频道', prefixes: [] }],
        [2, { name: '新闻频道', prefixes: [] }],
        [3, { name: '新闻直播', prefixes: [] }],
        [4, { name: '', prefixes: ['新闻'] }],
      ]),
    });

    const body = await search([], '新闻');
    expect(body.total).toBe(2);
    expect(body.groups).toMatchObject([
      { normalized: '新闻频道', count: 2, samples: ['新闻频道', '新闻频道 HD'] },
      { normalized: '新闻直播', count: 1, samples: ['新闻直播'] },
    ]);
  });

  it.each([false, true])(
    'offers contains only for matching sections of a mixed alias group (reversed: %s)',
    async (reversed) => {
      const streams = [
        { id: 1, providerId: 1, name: 'US: WRC-NBC News-Washington HD' },
        { id: 2, providerId: 2, name: 'CA: WRC-NBC-News-Washington HD' },
      ];
      if (reversed) streams.reverse();
      state.snapshot.mockResolvedValue({ providers: [], streams });
      state.index.mockResolvedValue({ normalized: new Map() });

      const body = await search([], 'nbc News');
      expect(body.total).toBe(1);
      expect(body.groups).toMatchObject([
        {
          normalized: reversed ? 'WRC-NBC-News-Washington' : 'WRC-NBC News-Washington',
          count: 2,
          sections: [{ name: 'US', count: 1 }],
          containsFragment: true,
        },
      ]);
    },
  );

  it.each([
    ['NBC News Washington', true],
    ['WRC NBC News Washington', true],
    ['WRC NBC News', true],
    ['WRC-NBC News-Washington', true],
    ['NBC News', false],
    ['MSNBC News Washington', false],
    ['NBC Local News Washington', false],
  ])('reports whether "%s" has a literal "NBC News" fragment', async (name, containsFragment) => {
    // The raw sample lets search find names even when normalization removed the query.
    state.snapshot.mockResolvedValue({
      providers: [],
      streams: [{ id: 1, providerId: 1, name: `NBC News: ${name}` }],
    });
    state.index.mockResolvedValue({ normalized: new Map([[1, { name, prefixes: ['NBC News'] }]]) });

    expect(await search([], 'nbc News')).toMatchObject({
      groups: [{ normalized: name, containsFragment }],
    });
  });

  it.each([
    ['@Home News', '@Home News Network', false],
    ['Music ~Live', 'Music ~Live Radio', false],
    ['@Home', '@Home News Network', true],
    ['~Live Radio', 'Music ~Live Radio', true],
  ])('only offers contains for %s when it stays literal as a rule', async (query, name, usable) => {
    state.snapshot.mockResolvedValue({
      providers: [],
      streams: [{ id: 1, providerId: 1, name: `US: ${name} HD` }],
    });
    state.index.mockResolvedValue({ normalized: new Map() });

    expect(await search([], query)).toMatchObject({
      groups: [
        { normalized: name, containsFragment: usable, sections: usable ? [{ name: 'US' }] : [] },
      ],
    });
  });

  it('does not offer a section that the rule parser would silently drop', async () => {
    state.snapshot.mockResolvedValue({
      providers: [],
      streams: [
        { id: 1, providerId: 1, name: '体育 || NBC News Washington HD' },
        { id: 2, providerId: 1, name: 'US: NBC News Washington HD' },
        { id: 3, providerId: 1, name: '体育 || NBC News Boston HD' },
      ],
    });
    state.index.mockResolvedValue({ normalized: new Map() });

    expect(await search([], 'NBC News')).toMatchObject({
      groups: [
        {
          normalized: 'NBC News Washington',
          count: 2,
          containsFragment: true,
          sections: [{ name: 'US', count: 1 }],
        },
        { normalized: 'NBC News Boston', count: 1, containsFragment: true, sections: [] },
      ],
    });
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
    expect(body.groups[0].sharedStreamCount).toBe(1);
    expect(body.groups[0].sharedStreams).toEqual([
      {
        id: 1,
        name: 'NBC HD',
        provider: 'Provider C',
        providerGroup: null,
        owners: [
          { id: 12, name: 'Other NBC' },
          { id: 71795, name: '' },
        ],
      },
    ]);
  });

  it('does not report an overlap when two owners claim different streams in one name bucket', async () => {
    const body = await search([
      [12, { name: 'First channel', streams: [1] }],
      [71795, { name: 'Second channel', streams: [2] }],
    ]);
    expect(body.groups[0].claimedByChannelIds).toEqual([12, 71795]);
    expect(body.groups[0].sharedStreamCount).toBe(0);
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
