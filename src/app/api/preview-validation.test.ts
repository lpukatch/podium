/**
 * The editor's front door, at the boundary: what a malformed body gets.
 *
 * `undefined` used to sail through as a channelId and match nothing, and a
 * non-object `aliasProviders` threw mid-handler into a 500. Both are answers
 * the request can be given up front.
 */

import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Matcher } from '@/lib/matcher';

const state = vi.hoisted(() => ({
  snapshot: vi.fn(),
  index: vi.fn(),
  matcher: vi.fn(),
  claims: vi.fn(),
  ordering: () => ({ mode: 'quality', providerPreference: [], weights: {} }),
  config: () => ({ PODIUM_MIN_BITRATE_KBPS: 500 }),
  policies: () => new Map(),
  groupPatterns: () => [],
}));
vi.mock('@/lib/server/state', () => state);

import { POST } from '@/app/api/preview/route';

const call = (body: unknown): Promise<Response> =>
  POST(
    new Request('http://podium:3456/api/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

describe('preview body validation', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-preview-'));
    process.env.PODIUM_DATA_DIR = dir;
    state.snapshot.mockResolvedValue({ providers: [], channels: [], groups: [], streams: [] });
    state.index.mockResolvedValue({ normalized: new Map() });
    state.claims.mockResolvedValue({ claimedByStream: new Map() });
    state.matcher.mockReturnValue({
      rules: new Map(),
      normalize: (name: string) => ({ name, prefixes: [], quality: null }),
      match: () => [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.PODIUM_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a body that is not JSON', async () => {
    const response = await POST(
      new Request('http://podium:3456/api/preview', {
        method: 'POST',
        body: 'not json',
      }),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('not JSON');
  });

  it('refuses a missing or non-integer channelId', async () => {
    for (const channelId of [undefined, ' twelve ', 1.5]) {
      const response = await call({ channelId });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('channel id');
    }
  });

  it('refuses object fields that are not objects', async () => {
    const response = await call({ channelId: 12, aliasProviders: 42 });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('aliasProviders must be an object');
  });

  it('refuses aliasProviders whose values are not arrays', async () => {
    const response = await call({ channelId: 12, aliasProviders: { Local: '1,2,3' } });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('must be an array');
  });

  it('still answers a well-formed body', async () => {
    const response = await call({
      channelId: 12,
      aliases: ['Local'],
      aliasProviders: { Local: [1, '2', 'oops'] },
      groupFilter: { excludeGroups: ['Radio'] },
    });
    expect(response.status).toBe(200);
    // Coerced and filtered rather than trusted: the body came from a browser
    // form, and 'oops' has no business surviving into a match.
    const body = await response.json();
    expect(body.total).toBe(0);
  });

  it('compares the draft against other saved claims without counting its own saved rule', async () => {
    const streams = [
      { id: 1, name: 'US: Local News', providerId: 1, groupId: 7 },
      { id: 2, name: 'US: Local News', providerId: 2, groupId: 7 },
    ];
    const matcher = new Matcher(new Map());
    state.matcher.mockReturnValue(matcher);
    state.index.mockResolvedValue(matcher.buildIndex(streams, new Map([[7, 'Local']])));
    state.snapshot.mockResolvedValue({
      providers: [{ id: 1, name: 'Provider A' }],
      channels: [{ id: 12, name: 'Current', streams: [] }],
      groups: [{ id: 7, name: 'Local' }],
      streams,
    });
    const other = { id: 13, name: 'Other', term: { kind: 'regex', text: '/Local News/' } };
    state.claims.mockResolvedValue({
      claimedByStream: new Map([
        [1, [{ id: 12, name: 'Current' }, other]],
        [2, [other]],
      ]),
    });

    const response = await call({
      channelId: 12,
      aliases: ['@US Local News'],
      aliasProviders: { '@US Local News': [1] },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      total: 1,
      sharedStreamCount: 1,
      sharedStreams: [
        {
          id: 1,
          name: 'US: Local News',
          provider: 'Provider A',
          providerGroup: 'Local',
          owners: [
            { id: 12, name: 'Current', term: { kind: 'alias', text: '@US Local News' } },
            other,
          ],
        },
      ],
    });
  });
});
