/**
 * The pass's rule check, at the one seam a unit test on `checkRules` cannot
 * reach: the builder that turns live channels into `ChannelInput`s.
 *
 * `checkTeamarrRules` is private; it is reached directly rather than faking a
 * whole pass -- the same choice `measure-only.test.ts` makes for the write
 * path. What is pinned here is what the builder attaches, because a field it
 * forgets silently changes what the check measures.
 */

import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from './config';
import type { Channel, Stream } from './dispatcharr';
import type { ProbeResult } from './probe';
import { RulesSource } from './rules-source';
import { Runner } from './runner';
import { DEFAULT_STRATEGY, type RankStrategy } from './scoring';
import { Store } from './store';

describe('the pass builder', () => {
  let dir: string;
  let store: Store;
  let runner: Runner;

  const result = (over: Partial<ProbeResult> = {}): ProbeResult => ({
    alive: true,
    width: 1920,
    height: 1080,
    fps: 50,
    bitrateKbps: 6000,
    videoCodec: 'h264',
    audioCodec: 'aac',
    pixelFormat: 'yuv420p',
    audioChannels: 2,
    channelLayout: 'stereo',
    audioBitrateKbps: 128,
    audioSampleRate: 48_000,
    bitrateMeasured: true,
    black: false,
    blackSeconds: 0,
    elapsedMs: 1000,
    error: '',
    ...over,
  });

  const stream = (id: number, providerId: number): Stream => ({
    id,
    name: `EPL0${id}: Home vs Away`,
    url: `u${id}`,
    providerId,
    streamHash: 'h',
    currentViewers: 0,
    groupId: 100,
  });

  const channel: Channel = {
    id: 1,
    name: 'EPL01',
    tvgId: 'epl.id',
    streams: [1, 2],
    groupId: 100,
    isRadio: false,
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-rule-check-'));
    const rulesPath = join(dir, 'rules.json');
    const tmp = `${rulesPath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ schema: 2, channels: [] }), 'utf8');
    renameSync(tmp, rulesPath);
    store = new Store(join(dir, 'podium.db'));
    runner = new Runner({
      config: () => loadConfig({ DISPATCHARR_API_KEY: 'k', PODIUM_DRY_RUN: 'false' }),
      store,
      rules: new RulesSource(rulesPath),
    });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** checkTeamarrRules is private; reach it rather than faking a whole pass. */
  function recordCheck(strategy: RankStrategy) {
    store.put(1, 'h', result({ bitrateKbps: 16_000 }));
    store.put(2, 'h', result({ bitrateKbps: 3000 }));
    store.saveTeamarrRules([
      {
        type: 'stats_metric',
        value: 'ffmpeg_output_bitrate|>=|10000',
        priority: 99,
        mode: 'score',
        points: 20,
      },
    ]);
    (
      runner as unknown as {
        checkTeamarrRules: (...args: unknown[]) => void;
      }
    ).checkTeamarrRules.call(
      runner,
      'run-1',
      [channel],
      new Map([
        [1, stream(1, 7)],
        [2, stream(2, 3)],
      ]),
      new Map([[100, 'General']]),
      new Map([
        [3, 'Preferred'],
        [7, 'Second tier'],
      ]),
      strategy,
      // The pass's stability read; this check ranks without ledger evidence.
      new Map(),
      {
        audioOnly: () => false,
        managed: () => true,
        minResolution: () => undefined,
        maxResolution: () => undefined,
        preferredAudioLanguage: () => undefined,
      },
    );
    return store.ruleChecks();
  }

  it('attaches the owning provider, so a provider-mode check ranks the tier a pass writes', () => {
    // In provider mode the preferred provider's thinner feed leads. A builder
    // that dropped the id would leave every entry on the unknown-provider
    // fallback, quality would decide instead, and the check would call the
    // quality order a pass would never write an agreement.
    const strategy: RankStrategy = {
      ...DEFAULT_STRATEGY,
      mode: 'provider',
      providerRank: new Map([
        [3, 0],
        [7, 1],
      ]),
    };
    const { history, latest } = recordCheck(strategy);

    expect(history[0]?.disagreed).toBe(1);
    expect(history[0]?.agreed).toBe(0);
    expect(latest[0]?.teamarrStream).toBe(1);
    expect(latest[0]?.podiumStream).toBe(2);
  });
});
