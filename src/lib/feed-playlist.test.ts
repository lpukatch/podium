import { createServer, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkStreamConsensus } from './consensus';

type Response = string | Buffer | ((response: ServerResponse) => void);

async function serve(routes: Record<string, Response>) {
  const requests: Array<{ path: string; userAgent?: string }> = [];
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    requests.push({ path, userAgent: req.headers['user-agent'] });
    const route = routes[path];
    if (typeof route === 'function') return route(res);
    res.statusCode = route === undefined ? 404 : 200;
    res.end(route);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP test server');
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

function playlist(lines: string[]) {
  return ['#EXTM3U', '#EXT-X-TARGETDURATION:6', ...lines].join('\n');
}

function transportBytes(fill: number) {
  const data = Buffer.alloc(188 * 3, fill);
  for (let offset = 0; offset < data.length; offset += 188) data[offset] = 0x47;
  return data;
}

describe('feed comparison metadata', () => {
  it('measures dated live edges through a master and redirect without reading segments or audio', async () => {
    const start = new Date(Date.now() - 24_000).toISOString();
    const dated = [
      `#EXT-X-PROGRAM-DATE-TIME:${start}`,
      '#EXTINF:6.0,',
      'prev.ts',
      '#EXTINF:5.5,',
      'latest.ts',
    ];
    const { url, requests } = await serve({
      '/one': (res) => res.writeHead(302, { Location: '/nested/master' }).end(),
      '/nested/master': '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nlive',
      '/nested/live': playlist(dated),
      '/two': playlist(dated.slice(0, 3)),
    });
    const extractPcm = vi.fn(async () => Buffer.alloc(0));
    const report = await checkStreamConsensus(
      [
        { id: 1, url: `${url}/one`, userAgent: 'First Feed' },
        { id: 2, url: `${url}/two` },
      ],
      { playlistMetadata: true, extractPcm, userAgent: 'Feed Check' },
    );

    expect(report.status).toBe('metadata');
    expect(report.consensusCluster).toEqual([]);
    expect(report.leading).toBeUndefined();
    const ages = report.metadata?.liveEdges;
    expect(ages?.map(({ streamId }) => streamId)).toEqual([1, 2]);
    expect(ages?.[0]?.seconds).toBeGreaterThanOrEqual(12.5);
    expect(ages?.[1]?.seconds).toBeGreaterThanOrEqual(18);
    expect(ages?.[0]?.seconds).toBeLessThan(14);
    expect(ages?.[1]?.seconds).toBeLessThan(19.5);
    expect(requests).toHaveLength(4);
    expect(requests).toContainEqual({ path: '/nested/live', userAgent: 'First Feed' });
    expect(requests).toContainEqual({ path: '/two', userAgent: 'Feed Check' });
    expect(extractPcm).not.toHaveBeenCalled();
  });

  it('reports identical complete segments without opening more than one slot on a shared lane', async () => {
    let active = 0;
    let peak = 0;
    const delayed = (body: string | Buffer) => (res: ServerResponse) => {
      active++;
      peak = Math.max(peak, active);
      setTimeout(() => {
        active--;
        res.end(body);
      }, 15);
    };
    const { url, requests } = await serve({
      '/one/index': delayed(playlist(['#EXTINF:6,', 'segment.ts'])),
      '/two/index': delayed(playlist(['#EXTINF:6,', 'segment.ts'])),
      '/one/segment.ts': delayed(transportBytes(1)),
      '/two/segment.ts': delayed(transportBytes(1)),
    });
    const extractPcm = vi.fn(async () => Buffer.alloc(0));
    const streams = ['one', 'two'].map((name, i) => ({
      id: i + 1,
      url: `${url}/${name}/index`,
      providerId: 7,
    }));
    const options = { playlistMetadata: true, extractPcm, limits: new Map([['7:0', 1]]) };
    const report = await checkStreamConsensus(streams, options);
    expect(report).toMatchObject({
      status: 'metadata',
      metadata: { matchingSegments: [[1, 2]] },
      consensusCluster: [],
    });
    expect(extractPcm).not.toHaveBeenCalled();
    expect(peak).toBe(1);
    expect(requests).toHaveLength(4);

    const withBlocked = await checkStreamConsensus(
      [...streams, { id: 3, providerId: 8, url: `${url}/blocked` }],
      options,
    );
    expect(withBlocked.status).toBe('metadata');
    expect(withBlocked.metadata?.matchingSegments).toEqual([[1, 2]]);
    expect(withBlocked.failures.some(({ streamId }) => streamId === 3)).toBe(true);
    expect(requests.some(({ path }) => path === '/blocked')).toBe(false);
    expect(extractPcm).not.toHaveBeenCalled();
  });

  it('falls back to audio for discontinuous timestamps and different bytes', async () => {
    const { url } = await serve({
      '/one': playlist([
        `#EXT-X-PROGRAM-DATE-TIME:${new Date(Date.now() - 24_000).toISOString()}`,
        '#EXTINF:6,',
        'previous.ts',
        '#EXT-X-DISCONTINUITY',
        '#EXTINF:6,',
        'one.ts',
      ]),
      '/two': playlist([
        `#EXT-X-PROGRAM-DATE-TIME:${new Date(Date.now() - 24_000).toISOString()}`,
        '#EXTINF:6,',
        'two.ts',
      ]),
      '/one.ts': transportBytes(1),
      '/two.ts': transportBytes(2),
    });
    const extractPcm = vi.fn(async () => Buffer.alloc(0));
    const report = await checkStreamConsensus(
      [
        { id: 1, url: `${url}/one` },
        { id: 2, url: `${url}/two` },
      ],
      { playlistMetadata: true, extractPcm },
    );
    expect(report.metadata).toBeUndefined();
    expect(extractPcm).toHaveBeenCalledTimes(2);
  });
});
