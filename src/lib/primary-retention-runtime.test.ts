import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from './config';
import { DEFAULT_PRIMARY_RETENTION } from './primary-retention-config';
import * as probes from './probe';
import { RulesSource } from './rules-source';
import { Runner } from './runner';
import * as scheduler from './scheduler';
import type { RankEntry } from './scoring';
import { Store } from './store';

it('logs invalid primary retention when reloading the rules and falls back to off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-primary-rules-'));
  try {
    const path = join(dir, 'rules.json');
    const write = (observations: number) =>
      writeFileSync(
        path,
        JSON.stringify({
          schema: 2,
          channels: [],
          ordering: { primary_retention: { enabled: true, observations } },
        }),
      );
    const log = vi.fn();
    const rules = new RulesSource(path, log);
    write(2);
    expect(rules.get().ordering.primaryRetention?.enabled).toBe(true);
    write(-1);
    expect(rules.get().ordering.primaryRetention).toEqual(DEFAULT_PRIMARY_RETENTION);
    expect(log).toHaveBeenCalledWith(
      '  ignored: ordering.primary_retention: Require a whole number from 1 to 10 observations.',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  { title: 'ranks the best variant with its own measurement', pauseOwner: false, rankedId: 1 },
  { title: 'ranks the active claimant when the probe owner pauses', pauseOwner: true, rankedId: 2 },
])('$title', async ({ pauseOwner, rankedId }) => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-primary-variant-'));
  const rulesPath = join(dir, 'rules.json');
  const store = new Store(join(dir, 'podium.db'));
  try {
    writeFileSync(
      rulesPath,
      JSON.stringify({
        schema: 2,
        channels: [
          { channel_id: 1, aliases: ['ESPN'] },
          ...(pauseOwner ? [{ channel_id: 2, aliases: ['ESPN'] }] : []),
        ],
        ordering: { primary_retention: { enabled: true } },
      }),
    );
    const page = (results: unknown[]) => ({ count: results.length, next: null, results });
    const pages: Record<string, unknown> = {
      '/api/accounts/token/': { access: 'a', refresh: 'r' },
      '/proxy/stats/': {
        live: { channels: [] },
        vod: { vod_connections: [] },
        catchup: { timeshift_sessions: [] },
      },
      '/api/channels/channels/': page([
        { id: 1, name: 'ESPN', streams: [10] },
        ...(pauseOwner ? [{ id: 2, name: 'ESPN backup', streams: [10] }] : []),
      ]),
      '/api/channels/streams/': page([
        {
          id: 10,
          name: 'ESPN',
          url: 'http://provider.example/top',
          m3u_account: 5,
          stream_hash: 'h',
        },
      ]),
      '/api/m3u/accounts/': page([{ id: 5, name: 'Provider', max_streams: 3 }]),
    };
    vi.stubGlobal('fetch', async (url: string) =>
      Response.json(pages[new URL(url).pathname] ?? page([])),
    );
    vi.spyOn(probes, 'probe').mockImplementation(async (url) => ({
      ...probes.DEAD,
      alive: true,
      width: 1920,
      height: 1080,
      bitrateKbps: url.endsWith('/top') ? 8000 : 6000,
      elapsedMs: 1,
      error: '',
    }));
    // The planner normally picks one login per stream. Deliver two results
    // through the real worker callbacks to exercise their variant fold.
    vi.spyOn(scheduler, 'runLanes').mockImplementation(
      async (jobs, { probe, onChannelComplete }) => {
        expect(jobs).toHaveLength(1);
        const best = jobs[0]!;
        expect(best.channelId).toBe(1);
        if (pauseOwner) store.setChannelPause(1, Date.now() + 60_000);
        const last = {
          ...best,
          profileId: best.profileId + 1,
          url: 'http://provider.example/weaker',
        };
        const results: Array<[typeof best, Awaited<ReturnType<typeof probe>>]> = [
          [best, await probe(best)],
          [last, await probe(last)],
        ];
        expect(best.channelId).toBe(1);
        await onChannelComplete(1, results);
        return { lanes: new Map(), channelsTotal: 1, channelsDone: 1, skipped: 0, elapsedMs: 0 };
      },
    );
    const logs: string[] = [];
    const runner = new Runner({
      log: (message) => logs.push(message),
      config: () =>
        loadConfig({
          DISPATCHARR_API_KEY: 'k',
          PODIUM_DATA_DIR: dir,
          PODIUM_MIN_FREE_SLOTS: '0',
          PODIUM_PROBE_VIA_DISPATCHARR: 'false',
        }),
      store,
      rules: new RulesSource(rulesPath),
    });
    const reorder = vi
      .spyOn(
        runner as unknown as {
          reorder: (client: unknown, channel: number, entries: RankEntry[]) => Promise<void>;
        },
        'reorder',
      )
      .mockResolvedValue(undefined);
    await runner.runOnce();
    expect(
      reorder.mock.calls.map((call) => call[1]),
      logs.join('\n'),
    ).toEqual([rankedId]);
    expect(reorder.mock.calls[0]?.[2], logs.join('\n')).toMatchObject([
      {
        streamId: 10,
        result: { bitrateKbps: 8000 },
        measurement: { at: expect.any(Number), fresh: true },
      },
    ]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
