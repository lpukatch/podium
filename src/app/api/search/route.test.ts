import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaletteResults } from '@/lib/palette-search';

const mocks = vi.hoisted(() => ({
  snapshot: vi.fn(),
  verdicts: vi.fn(),
  close: vi.fn(),
}));

vi.mock('@/lib/server/state', () => ({
  snapshot: mocks.snapshot,
  matcher: () => ({ rules: new Map([[10, { aliases: ['WRC Washington'] }]]) }),
  config: () => ({ dbPath: ':memory:' }),
  ordering: () => ({}),
}));
vi.mock('@/lib/ordering', () => ({
  resolveOrdering: () => ({ weights: { maxDropsPerHour: 2 } }),
}));
vi.mock('@/lib/store', () => ({
  Store: class {
    verdicts = mocks.verdicts;
    close = mocks.close;
    stabilityRecords() {
      return new Map([[11, { breaks: 3, stalls: 0, watchedMs: 3_600_000 }]]);
    }
  },
}));

import { GET } from './route';

async function search(query: string): Promise<PaletteResults> {
  const url = new URL('http://podium/api/search');
  url.searchParams.set('q', query);
  const response = await GET(new Request(url));
  expect(response.status).toBe(200);
  return response.json();
}

describe('global catalogue search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.snapshot.mockResolvedValue({
      channels: [
        { id: 10, groupId: 1, name: 'Local News', streams: [11, 12] },
        { id: 20, groupId: null, name: 'Public Radio', streams: [13] },
      ],
      streams: [
        { id: 11, groupId: 2, providerId: 100, name: 'WRC HD' },
        { id: 12, groupId: 2, providerId: 101, name: 'WRC FHD' },
        { id: 13, groupId: null, providerId: 100, name: 'Public Radio' },
        { id: 14, groupId: 2, providerId: 101, name: 'WRC Alternate' },
      ],
      groups: [
        { id: 1, name: 'Local Channels' },
        { id: 2, name: 'East Coast' },
      ],
      providers: [
        { id: 100, name: 'Provider A' },
        { id: 101, name: 'Provider B' },
      ],
    });
    mocks.verdicts.mockReturnValue(
      new Map([
        [11, { alive: true, result: { height: 720 } }],
        [12, { alive: false, result: { height: 0 } }],
        [14, { alive: true, result: { height: 1080 } }],
      ]),
    );
  });

  it('finds aliases, providers and assigned or unassigned streams without reading probes', async () => {
    const result = await search('wrc');
    expect(result.channels).toMatchObject([{ id: 10, alias: 'WRC Washington' }]);
    expect(result.streams).toMatchObject([
      { id: 14, channels: [] },
      { id: 12, channels: [{ id: 10 }] },
      { id: 11, channels: [{ id: 10 }] },
    ]);
    expect((await search('"Provider A"')).providers).toEqual([{ id: 100, name: 'Provider A' }]);
    expect(mocks.verdicts).not.toHaveBeenCalled();
  });

  it('applies combined stream filters to the same assigned stream', async () => {
    const result = await search('provider:"Provider B" is:dead group:"Local Channels" backups:1');
    expect(result.channels.map(({ id }) => id)).toEqual([10]);
    expect(result.streams.map(({ id }) => id)).toEqual([12]);
    expect((await search('provider:"Provider A" is:dead')).channels).toEqual([]);
    expect((await search('is:unstable group:"East Coast" resolution:720p')).channels).toMatchObject(
      [{ id: 10 }],
    );
    expect((await search('is:unmeasured backups:0')).channels).toMatchObject([
      { id: 20, groupId: null },
    ]);
    // A provider label is not evidence of the stream's measured resolution.
    expect((await search('resolution:1080p')).streams.map(({ id }) => id)).toEqual([14]);
    expect(mocks.close).toHaveBeenCalledTimes(5);
  });

  it('does not silently ignore unavailable or invalid filters', async () => {
    expect((await search('is:looping')).warning).toContain('not available');
    expect((await search('resolution:garbage')).warning).toContain('Unknown resolution');
    expect(mocks.snapshot).not.toHaveBeenCalled();
  });

  it('bounds the payload even if every stream matches', async () => {
    mocks.snapshot.mockResolvedValue({
      channels: [],
      groups: [],
      providers: [],
      streams: Array.from({ length: 500 }, (_, id) => ({
        id,
        groupId: null,
        providerId: 100,
        name: `WRC ${id}`,
      })),
    });
    const result = await search('wrc');
    expect(result.streams).toHaveLength(12);
    expect(result.truncated).toBe(true);
  });
});
