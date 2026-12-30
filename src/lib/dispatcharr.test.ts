import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DispatcharrClient,
  DispatcharrError,
  PAGE_ATTEMPTS,
  PAGE_CONCURRENCY,
  PAGE_SIZE,
  transformUrl,
} from './dispatcharr';

/**
 * A stub for global fetch that records every call.
 *
 * The client is otherwise almost impossible to exercise: its paging, auth
 * refresh and concurrency limiting are all in the request path, and all three
 * have had real bugs.
 */
interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function stubFetch(handler: (call: Call) => { status?: number; body?: unknown; text?: string }) {
  const calls: Call[] = [];
  const inFlight = { current: 0, peak: 0 };

  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);

    inFlight.current += 1;
    inFlight.peak = Math.max(inFlight.peak, inFlight.current);
    // A tick of real asynchrony, so overlapping requests actually overlap.
    await new Promise((r) => setTimeout(r, 5));
    inFlight.current -= 1;

    const result = handler(call);
    const status = result.status ?? 200;
    return {
      ok: status < 400,
      status,
      json: async () => result.body,
      text: async () => result.text ?? JSON.stringify(result.body ?? ''),
    } as Response;
  });

  globalThis.fetch = fn as unknown as typeof fetch;
  return { calls, inFlight, fn };
}

const pageOf = (count: number, page: number, size = PAGE_SIZE) => {
  const start = (page - 1) * size;
  const results = Array.from({ length: Math.min(size, count - start) }, (_, i) => ({
    id: start + i,
  }));
  return { count, next: start + results.length < count ? 'more' : null, results };
};

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('paging', () => {
  it('returns a bare array response untouched', async () => {
    stubFetch(() => ({ body: [{ id: 1 }, { id: 2 }] }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    expect(await client.paged('/api/x')).toHaveLength(2);
  });

  it('stops after one page when there is no next', async () => {
    const { calls } = stubFetch(() => ({ body: { count: 2, next: null, results: [{}, {}] } }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await client.paged('/api/x');
    expect(calls).toHaveLength(1);
  });

  it('plans the remaining pages from count', async () => {
    const total = PAGE_SIZE * 3 + 7;
    const { calls } = stubFetch((c) => {
      const page = Number(new URL(c.url).searchParams.get('page'));
      return { body: pageOf(total, page) };
    });
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    const rows = await client.paged('/api/x');

    expect(rows).toHaveLength(total);
    // 4 pages, fetched exactly once each -- no walking, no repeats.
    expect(calls).toHaveLength(4);
    expect(calls.map((c) => new URL(c.url).searchParams.get('page')).sort()).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
  });

  it('reassembles pages in order, not completion order', async () => {
    const total = PAGE_SIZE * 3;
    stubFetch((c) => {
      const page = Number(new URL(c.url).searchParams.get('page'));
      return { body: pageOf(total, page) };
    });
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    const rows = (await client.paged<{ id: number }>('/api/x')).map((r) => r.id);
    expect(rows).toEqual(Array.from({ length: total }, (_, i) => i));
  });

  it('never exceeds the concurrency bound', async () => {
    // Unbounded paging measured ~10x slower against Dispatcharr's worker pool;
    // this is the guard against that fix being optimised back out.
    const total = PAGE_SIZE * 20;
    const { inFlight } = stubFetch((c) => {
      const page = Number(new URL(c.url).searchParams.get('page'));
      return { body: pageOf(total, page) };
    });
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await client.paged('/api/x');
    expect(inFlight.peak).toBeLessThanOrEqual(PAGE_CONCURRENCY);
    expect(inFlight.peak).toBeGreaterThan(1);
  });

  it('walks next serially when count is missing', async () => {
    let page = 0;
    const { calls } = stubFetch(() => {
      page += 1;
      return { body: { next: page < 3 ? 'more' : null, results: [{ id: page }] } };
    });
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    expect(await client.paged('/api/x')).toHaveLength(3);
    expect(calls).toHaveLength(3);
  });

  describe('a torn read', () => {
    // Dispatcharr sorts streams by name alone, so two that share a name can
    // trade places between page queries: one lands on both pages, its twin on
    // neither. Here page 2 repeats page 1's last row in place of its own first.
    const total = PAGE_SIZE * 2;
    const torn = (page: number) => {
      const body = pageOf(total, page);
      if (page === 2) body.results[0] = { id: PAGE_SIZE - 1 };
      return body;
    };
    const pageParam = (c: Call) => Number(new URL(c.url).searchParams.get('page'));

    it('returns every row once, appending the one a later read found', async () => {
      let reads = 0;
      stubFetch((c) => {
        if (pageParam(c) === 1) reads += 1;
        return { body: reads === 1 ? torn(pageParam(c)) : pageOf(total, pageParam(c)) };
      });
      const client = new DispatcharrClient('http://d', { apiKey: 'k' });
      const rows = (await client.paged<{ id: number }>('/api/x')).map((r) => r.id);

      expect(reads).toBe(2);
      expect(rows).toEqual([
        ...Array.from({ length: PAGE_SIZE }, (_, i) => i),
        ...Array.from({ length: PAGE_SIZE - 1 }, (_, i) => PAGE_SIZE + 1 + i),
        PAGE_SIZE,
      ]);
    });

    it('settles for what it saw after PAGE_ATTEMPTS reads', async () => {
      const { calls } = stubFetch((c) => ({ body: torn(pageParam(c)) }));
      const client = new DispatcharrClient('http://d', { apiKey: 'k' });
      const rows = (await client.paged<{ id: number }>('/api/x')).map((r) => r.id);

      expect(calls).toHaveLength(PAGE_ATTEMPTS * 2);
      expect(rows).toHaveLength(total - 1);
      expect(new Set(rows).size).toBe(total - 1);
    });
  });

  it('raises with the status and body on an error', async () => {
    stubFetch(() => ({ status: 500, text: 'boom' }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.paged('/api/x')).rejects.toBeInstanceOf(DispatcharrError);
  });

  describe('a listing that shrank mid-read', () => {
    // An M3U refresh deletes streams while the crawl is between pages: page 1
    // advertised more pages than now exist, and DRF answers the ones past the
    // new end with 404 {"detail":"Invalid page."}. Observed failing a whole
    // live run at page=146 of a 143-page listing.
    const pageParam = (c: Call) => Number(new URL(c.url).searchParams.get('page'));

    it('ends the read short and the re-read reconciles against the fresh count', async () => {
      const stale = PAGE_SIZE * 3;
      const fresh = PAGE_SIZE + 10;
      let reads = 0;
      stubFetch((c) => {
        const page = pageParam(c);
        if (page === 1) reads += 1;
        if (reads === 1) {
          // The stale listing still has a third page; it 404s because the
          // refresh removed everything it held.
          if (page === 3) return { status: 404, body: { detail: 'Invalid page.' } };
          return { body: pageOf(stale, page) };
        }
        // The re-read sees the post-refresh count and never asks for page 3.
        return { body: pageOf(fresh, page) };
      });
      const client = new DispatcharrClient('http://d', { apiKey: 'k' });
      const rows = await client.paged<{ id: number }>('/api/x');

      expect(reads).toBe(2);
      // Every row the fresh listing promises, exactly once.
      const seen = new Map<number, number>();
      for (const row of rows) seen.set(row.id, (seen.get(row.id) ?? 0) + 1);
      for (let id = 0; id < fresh; id++) expect(seen.get(id)).toBe(1);
      // The stale first read's rows linger in the merge until the next pass
      // prunes them -- the documented grace, pinned so it cannot change
      // silently.
      expect(rows).toHaveLength(PAGE_SIZE * 2);
    });

    it('still raises when a 404 is not the invalid-page body', async () => {
      stubFetch((c) => {
        const page = pageParam(c);
        if (page === 2) return { status: 404, body: { detail: 'Not found.' } };
        return { body: pageOf(PAGE_SIZE * 2, page) };
      });
      const client = new DispatcharrClient('http://d', { apiKey: 'k' });
      await expect(client.paged('/api/x')).rejects.toBeInstanceOf(DispatcharrError);
    });
  });
});

describe('auth', () => {
  it('sends both API key headers when no JWT is held', async () => {
    const { calls } = stubFetch(() => ({ body: [] }));
    await new DispatcharrClient('http://d', { apiKey: 'secret' }).paged('/api/x');
    expect(calls[0]?.headers['X-API-Key']).toBe('secret');
    expect(calls[0]?.headers.Authorization).toBe('Api-Key secret');
  });

  it('logs in and then sends a bearer token', async () => {
    const { calls } = stubFetch((c) =>
      c.url.includes('/token/') ? { body: { access: 'AT', refresh: 'RT' } } : { body: [] },
    );
    const client = new DispatcharrClient('http://d', { username: 'u', password: 'p' });
    await client.login();
    await client.paged('/api/x');

    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toEqual({ username: 'u', password: 'p' });
    expect(calls[1]?.headers.Authorization).toBe('Bearer AT');
  });

  it('does nothing on login when only an API key is configured', async () => {
    const { calls } = stubFetch(() => ({ body: [] }));
    await new DispatcharrClient('http://d', { apiKey: 'k' }).login();
    expect(calls).toHaveLength(0);
  });

  it('shares one login between concurrent callers', async () => {
    // Otherwise a burst of requests each mints a token and the last one wins.
    const { calls } = stubFetch(() => ({ body: { access: 'AT' } }));
    const client = new DispatcharrClient('http://d', { username: 'u', password: 'p' });
    await Promise.all([client.login(), client.login(), client.login()]);
    expect(calls.filter((c) => c.url.includes('/token/'))).toHaveLength(1);
  });

  it('raises when login is rejected', async () => {
    stubFetch(() => ({ status: 401, text: 'nope' }));
    const client = new DispatcharrClient('http://d', { username: 'u', password: 'p' });
    await expect(client.login()).rejects.toBeInstanceOf(DispatcharrError);
  });

  it('does not echo a non-JSON body from a rejected login', async () => {
    // The message lands in the settings test line, and the token URL is
    // whoever called the test endpoint's to choose: echoing the body would
    // let "test my address" read a response off any service the container
    // can reach. The status is all the reader needs to tell a 401 from a 502.
    stubFetch(() => ({ status: 401, text: 'SECRET-INTERNAL-BODY' }));
    const client = new DispatcharrClient('http://d', { username: 'u', password: 'p' });
    await expect(client.login()).rejects.toThrow('login failed: 401 the response was not JSON');
  });

  it('carries a JSON detail from a rejected login -- Dispatcharr answering in its own terms', async () => {
    stubFetch(() => ({
      status: 400,
      text: '{"detail":"No active account found with the given credentials"}',
    }));
    const client = new DispatcharrClient('http://d', { username: 'u', password: 'p' });
    await expect(client.login()).rejects.toThrow(
      'login failed: 400 No active account found with the given credentials',
    );
  });

  it('does not echo a non-JSON body from a failed listing', async () => {
    stubFetch(() => ({ status: 500, text: 'SECRET-INTERNAL-BODY' }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.paged('/api/x')).rejects.toThrow(
      'GET /api/x?page=1&page_size=500 -> 500: the response was not JSON',
    );
  });

  it('carries a JSON detail from a failed listing', async () => {
    stubFetch(() => ({ status: 503, body: { detail: 'maintenance' } }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.paged('/api/x')).rejects.toThrow(
      'GET /api/x?page=1&page_size=500 -> 503: maintenance',
    );
  });

  it('refreshes once on a 401 and retries the request', async () => {
    let first = true;
    const { calls } = stubFetch((c) => {
      if (c.url.includes('/token/refresh/')) return { body: { access: 'AT2' } };
      if (c.url.includes('/token/')) return { body: { access: 'AT', refresh: 'RT' } };
      if (first) {
        first = false;
        return { status: 401, text: 'expired' };
      }
      return { body: [] };
    });

    const client = new DispatcharrClient('http://d', { username: 'u', password: 'p' });
    await client.login();
    await client.paged('/api/x');

    expect(calls.some((c) => c.url.includes('/token/refresh/'))).toBe(true);
    expect(calls[calls.length - 1]?.headers.Authorization).toBe('Bearer AT2');
  });

  it('gives up rather than looping when the refresh also fails', async () => {
    stubFetch((c) =>
      c.url.includes('/token/') && !c.url.includes('refresh')
        ? { body: { access: 'AT', refresh: 'RT' } }
        : { status: 401, text: 'no' },
    );
    const client = new DispatcharrClient('http://d', { username: 'u', password: 'p' });
    await client.login();
    await expect(client.paged('/api/x')).rejects.toBeInstanceOf(DispatcharrError);
  });
});

describe('transformUrl', () => {
  // The rewrite Dispatcharr itself applies at playback, when a second login
  // reaches the same upstream as the default one the stored URLs carry.
  const url = 'http://crx.watch/live/coffee/684540451/1234.ts';

  it('swaps credentials with a $1 backreference', () => {
    expect(transformUrl(url, 'coffee/684540451', 'ahh/999')).toBe(
      'http://crx.watch/live/ahh/999/1234.ts',
    );
  });

  it('supports named groups and $<name> replacements', () => {
    expect(transformUrl(url, 'live/(?<user>[^/]+)/(?<pass>[^/]+)', 'live/$<pass>/$<user>')).toBe(
      'http://crx.watch/live/684540451/coffee/1234.ts',
    );
  });

  it('supports Python-style named groups (?P<name>) and \\g<name> replacements', () => {
    expect(
      transformUrl(url, 'live/(?P<user>[^/]+)/(?P<pass>[^/]+)', 'live/\\g<pass>/\\g<user>'),
    ).toBe('http://crx.watch/live/684540451/coffee/1234.ts');
  });

  it('reads a Python-style backreference, rather than copying it through', () => {
    // Dispatcharr converts `$1` to `\\1` before handing the pattern to re.sub,
    // so a profile authored either way must land on the same URL. Copied
    // through instead, a working second login probes a URL beginning `\\1` and
    // reads dead on every stream it has.
    const grouped = '^(.*)/live/[^/]+/[^/]+/(.*)$';
    const expected = 'http://crx.watch/live/ahh/999/1234.ts';
    expect(transformUrl(url, grouped, '$1/live/ahh/999/$2')).toBe(expected);
    expect(transformUrl(url, grouped, '\\1/live/ahh/999/\\2')).toBe(expected);
    expect(transformUrl(url, grouped, '\\g<1>/live/ahh/999/\\g<2>')).toBe(expected);
  });

  it('reads the numeric $<n> spelling, rather than copying it through', () => {
    // Dispatcharr converts `$<2>` to `\\g<2>` exactly as it converts `$<user>`
    // to `\\g<user>`, and re.sub reads the result as group 2 -- so a profile
    // authored this way works upstream. JS group names cannot be all digits,
    // so copied through, `$<2>` stays literal text in the URL the probe
    // fetches, where `\\g<2>` of the same profile would have substituted.
    const grouped = '^(.*)/live/[^/]+/[^/]+/(.*)$';
    const expected = 'http://crx.watch/live/ahh/999/1234.ts';
    expect(transformUrl(url, grouped, '$<1>/live/ahh/999/$<2>')).toBe(expected);
    expect(transformUrl(url, grouped, '\\g<1>/live/ahh/999/$<2>')).toBe(expected);
  });

  it('backreferences a Python-style named group with (?P=name)', () => {
    expect(transformUrl('http://a/x-crx-crx/1.ts', '(?P<h>crx)-(?P=h)', 'ok')).toBe(
      'http://a/x-ok/1.ts',
    );
  });

  it('keeps a $ that re.sub would treat as an ordinary character', () => {
    // Dispatcharr converts only `$1` and `$<name>`; `$&`, `` $` ``, `$'` and
    // `$$` reach re.sub with no meaning and are copied through. String.replace
    // would substitute instead, mangling a password that contains one.
    expect(transformUrl(url, 'coffee', 'p$&ss')).toBe(
      'http://crx.watch/live/p$&ss/684540451/1234.ts',
    );
    expect(transformUrl(url, 'coffee', 'p$$ss')).toBe(
      'http://crx.watch/live/p$$ss/684540451/1234.ts',
    );
  });

  it('keeps an escaped backslash whole, so its tail is not read as a group', () => {
    expect(transformUrl(url, 'coffee', 'a\\\\1b')).toBe(
      'http://crx.watch/live/a\\1b/684540451/1234.ts',
    );
  });

  it('refuses an escape re.sub would reject outright', () => {
    // Python raises "bad escape" and Dispatcharr falls back to the stored URL.
    // Null is how this reports that: the login keeps a lane, on the URL it
    // would really play, and the pass logs the pattern as unusable.
    expect(transformUrl(url, 'coffee', 'a\\db')).toBeNull();
  });

  it('replaces every occurrence, like the re.sub Dispatcharr runs', () => {
    expect(transformUrl('a/a/a', 'a', 'b')).toBe('b/b/b');
  });

  it('returns the input unchanged when the pattern does not match', () => {
    // Dispatcharr falls back to the original URL; the variant builder's
    // dedupe is what drops the no-op rewrite.
    expect(transformUrl(url, 'nomatch', 'x')).toBe(url);
  });

  it('returns null for an empty, invalid, or throwing pattern', () => {
    expect(transformUrl(url, '', '$1')).toBeNull();
    expect(transformUrl(url, 'coffee(', 'x')).toBeNull();
  });
});

describe('resource mapping', () => {
  it('prefers the effective_* fields on a channel', async () => {
    stubFetch(() => ({
      body: [
        {
          id: 1,
          name: 'raw',
          effective_name: 'override',
          tvg_id: 'a',
          effective_tvg_id: 'b',
          streams: [9],
          channel_group_id: 5,
          effective_channel_group_id: 6,
          hidden_from_output: true,
        },
      ],
    }));
    const [ch] = await new DispatcharrClient('http://d', { apiKey: 'k' }).channels();
    expect(ch).toMatchObject({
      name: 'override',
      tvgId: 'b',
      groupId: 6,
      streams: [9],
      hidden_from_output: true,
    });
  });

  it('drops streams with no url and preserves is_stale when present', async () => {
    stubFetch(() => ({
      body: [
        {
          id: 1,
          name: 'ok',
          url: 'http://a',
          m3u_account: 2,
          stream_hash: 'h',
          is_stale: true,
        },
        { id: 2, name: 'no url' },
        { id: 3, name: 'fresh', url: 'http://b', m3u_account: 2, stream_hash: 'h2' },
      ],
    }));
    const streams = await new DispatcharrClient('http://d', { apiKey: 'k' }).streams();
    expect(streams).toHaveLength(2);
    expect(streams[0]).toMatchObject({ id: 1, providerId: 2, streamHash: 'h', is_stale: true });
    expect(streams[1]?.is_stale).toBeUndefined();
  });

  it('maps either stream-profile relation shape', async () => {
    stubFetch(() => ({
      body: [
        { id: 1, url: 'http://a', stream_profile: { id: 4 } },
        { id: 2, url: 'http://b', stream_profile_id: '5' },
        { id: 3, url: 'http://c', stream_profile: 'not-an-id' },
      ],
    }));
    const streams = await new DispatcharrClient('http://d', { apiKey: 'k' }).streams();
    expect(streams.map((stream) => stream.streamProfileId)).toEqual([4, 5, null]);
  });

  it('reads join prebuffer without treating stale, missing or malformed stats as measurements', async () => {
    const values = [
      { join_prebuffer_seconds: 0 },
      JSON.stringify(JSON.stringify({ join_prebuffer_seconds: 3.25 })),
      { join_prebuffer_seconds: 9 },
      { join_prebuffer_seconds: -1 },
      { join_prebuffer_seconds: '4' },
      '{broken',
      undefined,
    ];
    stubFetch(() => ({
      body: values.map((stream_stats, index) => ({
        id: index + 1,
        url: 'http://a',
        stream_hash: `hash-${index}`,
        is_stale: index === 2,
        stream_stats,
      })),
    }));
    const streams = await new DispatcharrClient('http://d', { apiKey: 'k' }).streams();
    expect(streams.map((stream) => stream.joinPrebufferSeconds)).toEqual([
      0,
      3.25,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('resolves active profile user agents and ignores unusable relations', async () => {
    stubFetch((call) => {
      const path = new URL(call.url).pathname;
      if (path === '/api/core/streamprofiles/') {
        return {
          body: [
            { id: 1, user_agent: 10 },
            { id: 2, user_agent: { id: 11 } },
            { id: 3, user_agent: 12, is_active: false },
            { id: 4, user_agent: 99 },
          ],
        };
      }
      return {
        body: [
          { id: 10, user_agent: '  Vendor Player/1.0  ' },
          { id: 11, user_agent: 'Disabled', is_active: false },
          { id: 12, user_agent: 'Ignored' },
        ],
      };
    });
    const agents = await new DispatcharrClient('http://d', {
      apiKey: 'k',
    }).streamProfileUserAgents();
    expect([...agents]).toEqual([[1, 'Vendor Player/1.0']]);
  });

  it('caps an unlimited provider rather than trusting 0', async () => {
    // 0/null means "unlimited" in Dispatcharr; an unbounded lane just moves the
    // bottleneck onto the network.
    stubFetch(() => ({
      body: [
        { id: 1, name: 'A', max_streams: 3, server_group: 12 },
        { id: 2, name: 'B', max_streams: 0, server_group: { id: 12 } },
        { id: 3, name: 'C' },
      ],
    }));
    const providers = await new DispatcharrClient('http://d', { apiKey: 'k' }).providers();
    expect(providers.map((p) => p.maxStreams)).toEqual([3, 4, 4]);
    expect(providers.map((p) => p.serverGroupId)).toEqual([12, 12, undefined]);
  });

  it('maps the profiles an account carries -- its extra logins', async () => {
    stubFetch(() => ({
      body: [
        {
          id: 6,
          name: 'A',
          max_streams: 3,
          profiles: [
            {
              id: 6,
              name: 'Default',
              is_default: true,
              is_active: true,
              max_streams: 3,
              current_viewers: 1,
              search_pattern: '^(.*)$',
              replace_pattern: '$1',
            },
            {
              id: 9,
              name: 'Second login',
              is_default: false,
              is_active: true,
              max_streams: 2,
              search_pattern: 'coffee/684540451',
              replace_pattern: 'coffee2/xyz',
            },
            { id: 10, name: 'Disabled', is_default: false, is_active: false, max_streams: 0 },
          ],
        },
        { id: 7, name: 'B', max_streams: 5 },
      ],
    }));
    const providers = await new DispatcharrClient('http://d', { apiKey: 'k' }).providers();

    const a = providers[0]!;
    const b = providers[1]!;
    // Inactive profiles are kept with their flag: whether a login is usable is
    // a question for the variant builder, not the mapping.
    expect(a.profiles.map((p) => [p.id, p.isActive])).toEqual([
      [6, true],
      [9, true],
      [10, false],
    ]);
    expect(a.profiles[0]).toMatchObject({
      isDefault: true,
      maxStreams: 3,
      currentViewers: 1,
      searchPattern: '^(.*)$',
      replacePattern: '$1',
    });
    expect(a.profiles[1]).toMatchObject({ maxStreams: 2, currentViewers: 0 });
    // A profile cap of 0 means "use the account's cap" -- preserved as null.
    expect(a.profiles[2]!.maxStreams).toBeNull();
    // An account with no profiles (or an older Dispatcharr) gets [], not a crash.
    expect(b.profiles).toEqual([]);
  });

  it('reads active channel ids in every shape the proxy returns', async () => {
    const { calls } = stubFetch(({ url }) =>
      url.endsWith('/proxy/stats/')
        ? { status: 404 }
        : { body: { channels: [7, { channel_id: 8 }, { id: 9 }, { channel: 10 }] } },
    );
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    expect(await client.activeChannelIds()).toEqual([7, 8, 9, 10]);
    expect(await client.activeChannelIds()).toEqual([7, 8, 9, 10]);
    expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
      '/proxy/stats/',
      '/proxy/ts/status',
      '/proxy/ts/status',
    ]);
  });

  it('resolves active channel UUIDs using uuidMap', async () => {
    stubFetch(({ url }) =>
      url.endsWith('/proxy/stats/')
        ? { status: 404 }
        : {
            body: {
              channels: [
                {
                  channel_id: 'f08f5325-8fc2-4668-b765-37f90877828a',
                  state: 'playing',
                  stream_id: 94950,
                },
              ],
              count: 1,
            },
          },
    );
    const uuidMap = new Map([['f08f5325-8fc2-4668-b765-37f90877828a', 46802]]);
    const ids = await new DispatcharrClient('http://d', { apiKey: 'k' }).activeChannelIds(uuidMap);
    expect(ids).toEqual([46802]);
  });

  it('names the login each live session is playing through', async () => {
    // Dispatcharr picks a profile per session and reports it as
    // `m3u_profile_id`. It is what lets a viewer be charged to the lane they
    // are really occupying rather than guessed onto the default one.
    stubFetch(({ url }) =>
      url.endsWith('/proxy/stats/')
        ? { status: 404 }
        : {
            body: {
              channels: [
                { channel_id: 8, m3u_profile_id: 9 },
                { channel_id: 10, m3u_profile_id: '5' },
                { channel_id: 11 },
                12,
              ],
              count: 4,
            },
          },
    );
    const sessions = await new DispatcharrClient('http://d', { apiKey: 'k' }).activeSessions();
    // The pairing is what this is about; sessions also carry the stability
    // fields, which are null on a payload that names none of them.
    expect(sessions.map((s) => [s.channelId, s.profileId])).toEqual([
      [8, 9],
      [10, 5],
      // No login named: unattributed, not assumed onto a lane.
      [11, null],
      [12, null],
    ]);
  });

  it('retains playback that cannot be matched to a catalogue channel', async () => {
    stubFetch(() => ({
      body: {
        live: {
          channels: [{ channel_id: 'f08f5325-8fc2-4668-b765-37f90877828a', m3u_profile_id: 5 }],
          count: 1,
        },
        vod: { vod_connections: [], total_connections: 0 },
        catchup: { timeshift_sessions: [], total_connections: 0 },
      },
    }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    expect(await client.activeSessions()).toMatchObject([{ channelId: null, profileId: 5 }]);
    expect(await client.activeChannelIds()).toEqual([]);
  });

  it('counts live HLS once per channel and catch-up/VOD once per connection', async () => {
    const { calls } = stubFetch(() => ({
      body: {
        live: {
          channels: [
            {
              channel_id: 8,
              m3u_profile_id: 5,
              clients: [{ output_format: 'hls' }, { output_format: 'mpegts' }],
            },
            { channel_id: 9, clients: [{ user_agent: 'Podium-Probe/1' }] },
          ],
          count: 2,
        },
        vod: {
          vod_connections: [
            {
              connection_count: 2,
              connections: [{ m3u_profile_id: '6' }, { m3u_profile_id: null }],
            },
          ],
          total_connections: 2,
        },
        catchup: {
          timeshift_sessions: [{ channel_id: 17, connections: [{ m3u_profile_id: 7 }] }],
          total_connections: 1,
        },
      },
    }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    const sessions = await client.activeSessions(undefined, { ignoreUserAgent: 'Podium-Probe/1' });
    expect(sessions.map((s) => [s.channelId, s.profileId, s.kind])).toEqual([
      [8, 5, undefined],
      [null, 6, 'VOD'],
      [null, null, 'VOD'],
      [17, 7, 'catch-up'],
    ]);
    expect(calls.map(({ url }) => new URL(url).pathname)).toEqual(['/proxy/stats/']);
  });

  it('fails closed when combined stats claim a connection they did not include', async () => {
    stubFetch(() => ({
      body: {
        live: { channels: [] },
        vod: { vod_connections: [], total_connections: 1 },
        catchup: { timeshift_sessions: [], total_connections: 0 },
      },
    }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.activeSessions()).rejects.toThrow('Incomplete VOD playback stats');
  });

  it('does not fall back to live-only stats on authorization failure', async () => {
    const { calls } = stubFetch(() => ({ status: 403 }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.activeSessions()).rejects.toThrow('playback stats -> 403');
    expect(calls.map(({ url }) => new URL(url).pathname)).toEqual(['/proxy/stats/']);
  });

  it('treats an unreadable EPG grid as empty rather than fatal', async () => {
    stubFetch(() => ({ status: 503, text: 'down' }));
    expect(await new DispatcharrClient('http://d', { apiKey: 'k' }).epgWindow()).toEqual([]);
  });

  it('reads the grid, which carries what is coming as well as what is on', async () => {
    // The whole reason for the switch: `current-programs` describes only the
    // instant it was called, so a cached copy goes blind the moment a
    // programme ends. These rows stay answerable for the length of the window.
    const { calls } = stubFetch(() => ({
      body: {
        data: [
          {
            id: 42,
            start_time: '2026-08-17T18:00:00Z',
            end_time: '2026-08-17T21:00:00Z',
            title: 'First Pitch',
            is_live: true,
            description: 'prose nothing here reads',
            sub_title: 'nor this',
          },
        ],
      },
    }));
    const rows = await new DispatcharrClient('http://d', { apiKey: 'k' }).epgWindow();
    expect(calls[0]?.url).toContain('/api/epg/grid/');
    expect(calls[0]?.method).toBe('GET');
    // Trimmed to what the gate reads; the prose is the bulk of the payload.
    expect(rows).toEqual([
      {
        tvg_id: undefined,
        start_time: '2026-08-17T18:00:00Z',
        end_time: '2026-08-17T21:00:00Z',
        title: 'First Pitch',
        is_live: true,
      },
    ]);
  });

  it('drops the programmes Dispatcharr generates for channels with no EPG', async () => {
    // Shapes copied from Dispatcharr's grid view. Left in, these open the gate
    // on every channel that has no real schedule -- the exact failure
    // after_epg_start exists to prevent. The custom one is why the marker is
    // the id and not `is_live`: a pattern in the channel name can set it true.
    stubFetch(() => ({
      body: {
        data: [
          { id: 7, start_time: 'a', end_time: 'b', title: 'real', is_live: true },
          {
            id: 'dummy-standard-31-0',
            start_time: 'a',
            end_time: 'b',
            title: 'Some Channel',
            is_live: false,
          },
          {
            id: 'dummy-custom-31-12',
            start_time: 'a',
            end_time: 'b',
            title: 'Main Event',
            is_live: true,
          },
        ],
      },
    }));
    const rows = await new DispatcharrClient('http://d', { apiKey: 'k' }).epgWindow();
    expect(rows.map((r) => r.title)).toEqual(['real']);
  });

  it('falls back to current-programs when the grid is not there', async () => {
    // An older Dispatcharr keeps the gate it had rather than losing it.
    const { calls } = stubFetch((call) =>
      call.url.includes('/api/epg/grid/')
        ? { status: 404, text: 'no such endpoint' }
        : { body: [{ id: 9, start_time: 'a', end_time: 'b', title: 'legacy', is_live: true }] },
    );
    const rows = await new DispatcharrClient('http://d', { apiKey: 'k' }).epgWindow();
    expect(calls.map((c) => c.url.split('/api')[1])).toEqual([
      '/epg/grid/',
      '/epg/current-programs/',
    ]);
    expect(rows.map((r) => r.title)).toEqual(['legacy']);
  });
});

describe('writes', () => {
  it('reads a legacy double-encoded stream_stats object', async () => {
    const stats = { height: 1080 };
    stubFetch(() => ({
      body: { stream_hash: 'original', stream_stats: JSON.stringify(JSON.stringify(stats)) },
    }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.streamStats(9)).resolves.toEqual({ streamHash: 'original', stats });
  });

  it('sends the stream order as a PATCH on the channel', async () => {
    const { calls } = stubFetch(() => ({ body: {} }));
    await new DispatcharrClient('http://d', { apiKey: 'k' }).setStreamOrder(5, [3, 1, 2]);
    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.url).toContain('/api/channels/channels/5/');
    expect(calls[0]?.body).toEqual({ streams: [3, 1, 2] });
  });

  it('sends stream_stats as an object, never a JSON string', async () => {
    // Dispatcharr accepts a string with a 200 and stores it double-encoded,
    // which then reads back as a string and breaks every parser.
    const { calls } = stubFetch(() => ({ body: {} }));
    await new DispatcharrClient('http://d', { apiKey: 'k' }).setStreamStats(9, { height: 1080 });
    const stats = (calls[0]?.body as { stream_stats?: unknown } | undefined)?.stream_stats;
    expect(typeof stats).toBe('object');
    expect(stats).toEqual({ height: 1080 });
  });

  it('advances stream_stats_updated_at so Dispatcharr fetches the write back', async () => {
    // The channel table refreshes stats through a delta endpoint keyed on this
    // timestamp; omitting it leaves the write invisible in the UI.
    const { calls } = stubFetch(() => ({ body: {} }));
    await new DispatcharrClient('http://d', { apiKey: 'k' }).setStreamStats(9, { height: 1080 });
    const at = (calls[0]?.body as { stream_stats_updated_at?: string } | undefined)
      ?.stream_stats_updated_at;
    expect(typeof at).toBe('string');
    const parsed = new Date(at as string).getTime();
    expect(Number.isNaN(parsed)).toBe(false);
    expect(parsed).toBeGreaterThan(Date.now() - 60_000);
  });

  it('raises when a write is rejected', async () => {
    stubFetch(() => ({ status: 400, text: 'bad' }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.setStreamOrder(1, [1])).rejects.toBeInstanceOf(DispatcharrError);
    await expect(client.setStreamStats(1, {})).rejects.toBeInstanceOf(DispatcharrError);
  });

  it('does not echo a non-JSON body from a rejected order write', async () => {
    // The apply, reorder-history and unassign routes send this message back to
    // their caller through `responseErrorText`, which strips addresses and
    // paths but not body text: echoing the body would hand whoever can reach
    // those routes the same slice of an arbitrary service the settings test
    // line was closed against. The status is all the reader needs.
    stubFetch(() => ({ status: 400, text: 'SECRET-INTERNAL-BODY' }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.setStreamOrder(1, [1])).rejects.toThrow(
      'PATCH channel 1 -> 400: the response was not JSON',
    );
  });

  it('carries a JSON detail from a rejected order write', async () => {
    stubFetch(() => ({ status: 503, body: { detail: 'maintenance' } }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.setStreamOrder(1, [1])).rejects.toThrow(
      'PATCH channel 1 -> 503: maintenance',
    );
  });

  it('reduces a field-keyed DRF rejection to its status', async () => {
    // A bad stream id comes back as {"streams": ["Invalid hyperlink..."]} --
    // DRF validation errors are field-keyed, not a top-level `detail`. The
    // deliberate trade: that body is still bytes from a settings-chosen host,
    // so nothing but the status is echoed.
    stubFetch(() => ({
      status: 400,
      body: { streams: ['Invalid hyperlink - Object does not exist.'] },
    }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.setStreamOrder(1, [1])).rejects.toThrow(
      'PATCH channel 1 -> 400: no JSON detail in the response',
    );
  });
});

describe('channel', () => {
  it('fetches one channel live and folds the effective fields', async () => {
    const { calls } = stubFetch(() => ({
      body: {
        id: 5,
        uuid: 'ch-5-uuid',
        effective_name: 'ESPN',
        effective_tvg_id: 'espn.id',
        streams: [10, 20],
      },
    }));
    const channel = await new DispatcharrClient('http://d', { apiKey: 'k' }).channel(5);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toContain('/api/channels/channels/5/');
    expect(channel).toEqual({
      id: 5,
      uuid: 'ch-5-uuid',
      name: 'ESPN',
      tvgId: 'espn.id',
      streams: [10, 20],
      groupId: null,
      // Absent on a Dispatcharr too old to report it: not radio.
      isRadio: false,
    });
  });

  it('reads the radio classification, with the override winning over the channel', async () => {
    // `effective_is_radio` folds the operator's channel override; `is_radio`
    // is the bare channel value. Both false and both true are real answers,
    // not defaults -- only absence means "this Dispatcharr does not say".
    const bodies = [
      { id: 1, effective_is_radio: true },
      { id: 2, effective_is_radio: false, is_radio: true },
      { id: 3, is_radio: true },
      { id: 4, is_radio: false },
    ];
    let n = 0;
    const { calls } = stubFetch(() => ({ body: bodies[n++] }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    const read = [];
    for (const id of [1, 2, 3, 4]) read.push(await client.channel(id));
    expect(calls).toHaveLength(4);
    expect(read.map((channel) => channel?.isRadio)).toEqual([true, false, true, false]);
  });

  it('returns null when the channel no longer exists', async () => {
    stubFetch(() => ({ status: 404 }));
    const channel = await new DispatcharrClient('http://d', { apiKey: 'k' }).channel(99);
    expect(channel).toBeNull();
  });

  it('raises on any other error', async () => {
    stubFetch(() => ({ status: 500, text: 'boom' }));
    await expect(
      new DispatcharrClient('http://d', { apiKey: 'k' }).channel(1),
    ).rejects.toBeInstanceOf(DispatcharrError);
  });

  it('does not echo a non-JSON body from a rejected channel read', async () => {
    // 400 keeps this off the GET retry backoff, which would sleep ~2s.
    stubFetch(() => ({ status: 400, text: 'SECRET-INTERNAL-BODY' }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.channel(1)).rejects.toThrow(
      'GET /api/channels/channels/1/ -> 400: the response was not JSON',
    );
  });

  it('carries a JSON detail from a rejected channel read', async () => {
    stubFetch(() => ({ status: 400, body: { detail: 'maintenance' } }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.channel(1)).rejects.toThrow(
      'GET /api/channels/channels/1/ -> 400: maintenance',
    );
  });

  describe('streamUrlsVisible', () => {
    it('returns visible when page 1 contains a non-empty stream url', async () => {
      stubFetch(() => ({
        body: {
          count: 2,
          next: null,
          results: [
            { id: 1, url: '' },
            { id: 2, url: 'http://s/1' },
          ],
        },
      }));
      await expect(
        new DispatcharrClient('http://d', { apiKey: 'k' }).streamUrlsVisible(),
      ).resolves.toBe('visible');
    });

    it('returns redacted when every stream url on page 1 is empty, null, or omitted', async () => {
      stubFetch(() => ({
        body: {
          count: 2,
          next: null,
          results: [
            { id: 1, url: null },
            { id: 2, url: '   ' },
          ],
        },
      }));
      await expect(
        new DispatcharrClient('http://d', { apiKey: 'k' }).streamUrlsVisible(),
      ).resolves.toBe('redacted');
    });

    it('handles bare-array and empty responses', async () => {
      stubFetch(() => ({ body: [] }));
      await expect(
        new DispatcharrClient('http://d', { apiKey: 'k' }).streamUrlsVisible(),
      ).resolves.toBe('empty');

      stubFetch(() => ({ body: [{ id: 1, url: 'http://s/1' }] }));
      await expect(
        new DispatcharrClient('http://d', { apiKey: 'k' }).streamUrlsVisible(),
      ).resolves.toBe('visible');
    });
  });

  it('preserves long provider URLs up to 8192 characters without truncation', async () => {
    const base =
      'https://service-stitcher.clusters.pluto.tv/v2/stitch/hls/channel/abc/master.m3u8?jwt=';
    const longUrl = base + 'a'.repeat(8192 - base.length);
    expect(longUrl.length).toBe(8192);
    stubFetch(() => ({
      body: {
        count: 1,
        next: null,
        results: [
          {
            id: 42,
            name: 'Pluto Channel',
            url: longUrl,
            m3u_account: 7,
            stream_hash: 'h42',
          },
        ],
      },
    }));
    const streams = await new DispatcharrClient('http://d', { apiKey: 'k' }).streams();
    expect(streams).toHaveLength(1);
    expect(streams[0]!.url).toBe(longUrl);
    expect(streams[0]!.url.length).toBe(8192);
  });
});

describe('connect integration writes', () => {
  // Their rejection messages land in the worker log today and ride the same
  // client-wide rule as every other message: the body of a rejected response
  // is bytes from a settings-chosen host, so nothing but a JSON detail (or the
  // status alone) is echoed.
  it('does not echo a non-JSON body from a rejected create', async () => {
    stubFetch(() => ({ status: 400, text: 'SECRET-INTERNAL-BODY' }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.createConnectIntegration('n', 'http://w', {})).rejects.toThrow(
      'POST /api/connect/integrations/ -> 400: the response was not JSON',
    );
  });

  it('does not echo a non-JSON body from a rejected update', async () => {
    // The update reads the existing integration first; only the PATCH fails.
    stubFetch((call) =>
      call.method === 'GET'
        ? { body: { id: 7, config: { url: 'http://w' } } }
        : { status: 400, text: 'SECRET-INTERNAL-BODY' },
    );
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.updateConnectIntegration(7, { enabled: false })).rejects.toThrow(
      'PATCH /api/connect/integrations/7/ -> 400: the response was not JSON',
    );
  });

  it('does not echo a non-JSON body from a rejected subscription set', async () => {
    stubFetch(() => ({ status: 400, text: 'SECRET-INTERNAL-BODY' }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.setConnectSubscriptions(7, ['channel_stopped'])).rejects.toThrow(
      'PUT /api/connect/integrations/7/subscriptions/set/ -> 400: the response was not JSON',
    );
  });

  it('carries a JSON detail from a rejected subscription set', async () => {
    stubFetch(() => ({ status: 503, body: { detail: 'maintenance' } }));
    const client = new DispatcharrClient('http://d', { apiKey: 'k' });
    await expect(client.setConnectSubscriptions(7, ['channel_stopped'])).rejects.toThrow(
      'PUT /api/connect/integrations/7/subscriptions/set/ -> 503: maintenance',
    );
  });
});
