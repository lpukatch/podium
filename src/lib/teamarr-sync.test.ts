import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config';
import { type Snapshot, snapshot } from './server/state';
import type { Store, StoredQualitySample } from './store';
import {
  populationBar,
  regression,
  STALE_AFTER_MS,
  type SyncScore,
  syncToTeamarr,
  underpowered,
} from './teamarr-sync';

// The population gate reads the catalogue through `snapshot`. Tests here never
// want a real crawl, and an empty catalogue is exactly the thin population the
// gate exists to defer on.
vi.mock('./server/state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./server/state')>();
  return {
    ...actual,
    policies: () =>
      new Map([
        [
          1,
          {
            mode: 'assigned',
            graceMinutes: 5,
            windowMinutes: 180,
            requireLive: true,
            audioOnly: false,
            measureOnly: false,
          },
        ],
      ]),
    snapshot: vi.fn(async () => ({
      channels: [],
      streams: [],
      providers: [],
      groups: [],
      fetchedAt: Date.now(),
    })),
  };
});

describe('the abort door', () => {
  it('abandons the push before touching anything when the caller says so', async () => {
    // The abort is checked right after the URL guard, before the store is read
    // or anything dials out -- a deposed worker does not so much as build the
    // profile it will not push. Neither argument is reached beyond the URL,
    // so empty stand-ins prove the ordering.
    let dialed = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      dialed += 1;
      throw new Error('should not be reached');
    }) as unknown as typeof fetch;
    try {
      const config = loadConfig({ PODIUM_TEAMARR_URL: 'http://teamarr:9195' });
      const outcome = await syncToTeamarr({} as never, config, {
        shouldAbort: () => true,
      });
      expect(outcome.pushed).toBe(false);
      expect(outcome.reason).toContain('no longer holds the lock');
      expect(dialed).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

const score = (over: Partial<SyncScore> = {}): SyncScore => ({
  channels: 100,
  agreed: 60,
  deadFirst: 5,
  gapKbps: 40_000,
  ...over,
});

describe('regression — what refuses an unattended push', () => {
  it('allows a set that agrees more', () => {
    expect(regression(score(), score({ agreed: 80, deadFirst: 0 }))).toBeNull();
  });

  it('allows a set that changes nothing measurable', () => {
    // A tie still carries fresher numbers, and refusing it would mean an
    // install with a stable catalogue never updates at all.
    expect(regression(score(), score())).toBeNull();
  });

  it('refuses a set that agrees less and gives up more bitrate', () => {
    const worse = regression(score(), score({ agreed: 59, gapKbps: 41_000 }));
    expect(worse).toContain('down from 60');
    expect(worse).toContain('1000 kbps more');
  });

  it('refuses more dead-first channels even when agreement improves', () => {
    // The two tests are deliberately not the same one. A channel led by a dead
    // stream is not a rounding error in a percentage; it is a black screen, and
    // it must be able to veto a set that looks better on the headline.
    const worse = regression(score(), score({ agreed: 95, deadFirst: 6 }));
    expect(worse).toContain('dead or black');
    expect(worse).toContain('up from 5');
  });

  it('allows fewer dead-first channels at identical agreement', () => {
    expect(regression(score(), score({ deadFirst: 0 }))).toBeNull();
  });

  it('does not veto on bitrate alone', () => {
    // gapKbps gates nothing by itself: a set that gives up more bitrate while
    // agreeing at least as often has moved streams the measurements do not
    // rank, which is the operator's call rather than a refusal.
    expect(regression(score(), score({ gapKbps: 999_999 }))).toBeNull();
  });

  it('allows an agreement drop that costs no measured bitrate', () => {
    // The case that made the second test a conjunction. These are the numbers a
    // live install actually produced: four fewer channels agreeing, on channels
    // whose two candidates were the same broadcast from two providers -- three
    // of them picking a stream of equal or *higher* bitrate. The set gave up
    // 220 kbps less overall. Refusing it would have been refusing an
    // improvement, forever, on an install whose catalogue is stable.
    const before = score({ channels: 113, agreed: 81, deadFirst: 0, gapKbps: 19_336 });
    const after = score({ channels: 113, agreed: 77, deadFirst: 0, gapKbps: 19_116 });
    expect(regression(before, after)).toBeNull();
  });

  it('still refuses a real drop, where the lost channels cost bitrate', () => {
    // The converse of the above, so the loosening cannot pass everything: same
    // four-channel drop, but this time the ordering gives up 6 Mbps for it.
    const before = score({ channels: 113, agreed: 81, deadFirst: 0, gapKbps: 19_336 });
    const after = score({ channels: 113, agreed: 77, deadFirst: 0, gapKbps: 25_336 });
    expect(regression(before, after)).toContain('down from 81');
  });

  it('refuses a dead-first rise even where the gap improves', () => {
    // deadFirst is not conjoined with anything -- a black screen is not offset
    // by bitrate recovered somewhere else.
    const worse = regression(score(), score({ agreed: 90, deadFirst: 6, gapKbps: 0 }));
    expect(worse).toContain('dead or black');
  });

  it('refuses a drop in agreement that loses overall quality_score even when bitrate is flat', () => {
    const before = score({
      channels: 100,
      agreed: 80,
      deadFirst: 0,
      gapKbps: 10_000,
      gapScore: 1.5,
    });
    const after = score({
      channels: 100,
      agreed: 75,
      deadFirst: 0,
      gapKbps: 10_000,
      gapScore: 2.25,
    });
    const worse = regression(before, after);
    expect(worse).toContain('down from 80');
    expect(worse).toContain('0.750 quality score');
  });

  it('allows an agreement drop that improves overall quality_score', () => {
    const before = score({
      channels: 100,
      agreed: 80,
      deadFirst: 0,
      gapKbps: 10_000,
      gapScore: 2.0,
    });
    const after = score({
      channels: 100,
      agreed: 78,
      deadFirst: 0,
      gapKbps: 10_500,
      gapScore: 1.8,
    });
    expect(regression(before, after)).toBeNull();
  });
});

describe('the population gate — asked before the pipeline, not after it', () => {
  // A live install ran this gate 169 times in five weeks and pushed 21. Every
  // deferral used to pay for the profile fit, the miner, the rules fetch and
  // the per-channel match read -- minutes of work and an HTTP sweep that makes
  // Teamarr refresh its stats cache -- to compute a channel count whose only
  // role was to say "come back in an hour". The count needs the verdicts and
  // nothing else, so the deferral must happen without any of that running.
  it('defers a scheduled push on a thin population without dialling anything', async () => {
    let dialed = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      dialed += 1;
      throw new Error('should not be reached');
    }) as unknown as typeof fetch;
    try {
      const config = loadConfig({
        PODIUM_TEAMARR_URL: 'http://teamarr:9195',
        PODIUM_TEAMARR_MIN_SAMPLES: '0',
      });
      const store = {
        settings: () => [],
        qualitySampleScopeRows: function* () {},
        qualitySamples: () => {
          throw new Error('deferred sync should not materialize quality samples');
        },
        verdicts: () => new Map(),
        stabilityRecords: () => new Map(),
        peakManagedChannels: () => 50,
        teamarrSyncLog: () => [],
      } as unknown as Store;
      const outcome = await syncToTeamarr(store, config, { scheduled: true });
      expect(outcome.deferred).toBe(true);
      expect(outcome.reason).toContain('only be checked on 0 of the 50');
      expect(dialed).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('materializes samples once after a scheduled push clears both gates', async () => {
    vi.mocked(snapshot).mockResolvedValueOnce({
      channels: [{ id: 1, name: 'Channel', groupId: 1, streams: [1, 2] }],
      streams: [
        { id: 1, name: 'Provider A HD', providerId: 1, groupId: 1 },
        { id: 2, name: 'Provider B HD', providerId: 1, groupId: 1 },
      ],
      providers: [{ id: 1, name: 'Provider' }],
      groups: [{ id: 1, name: 'Managed' }],
      fetchedAt: Date.now(),
    } as Snapshot);

    const result = {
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
    };
    const qualitySamples = vi.fn((): StoredQualitySample[] => [
      {
        providerId: 1,
        providerName: 'Provider',
        tier: '',
        streamName: 'Provider A HD',
        groupId: 1,
        groupName: 'Managed',
        channelGroupId: null,
        channelGroupName: '',
        policyMode: '',
        audioOnly: false,
        sampledAt: Date.now(),
        alive: true,
        black: false,
        bitrateKbps: 6000,
        measured: true,
        height: 1080,
        fps: 50,
        videoCodec: 'h264',
      },
    ]);
    const store = {
      settings: () => [],
      qualitySampleScopeRows: function* () {},
      qualitySamples,
      verdicts: () =>
        new Map(
          [1, 2].map(
            (id) => [id, { probedAt: Date.now(), alive: true, result, audioOnly: false }] as const,
          ),
        ),
      stabilityRecords: () => new Map(),
      peakManagedChannels: () => 1,
      teamarrSyncLog: () => [],
    } as unknown as Store;
    const config = loadConfig({
      PODIUM_TEAMARR_URL: 'http://teamarr:9195',
      PODIUM_TEAMARR_MIN_SAMPLES: '0',
      PODIUM_TEAMARR_MIN_CHANNELS: '1',
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/settings/stream-ordering')) {
        return new Response(JSON.stringify({ rules: [] }), { status: 200 });
      }
      if (url.endsWith('/api/v1/channels/managed')) {
        return new Response(JSON.stringify({ channels: [] }), { status: 200 });
      }
      throw new Error(`unexpected Teamarr request: ${url}`);
    }) as typeof fetch;
    try {
      const outcome = await syncToTeamarr(store, config, { scheduled: true, dryRun: true });

      expect(outcome.reason).toBe('preview only, nothing was written');
      expect(outcome.rules?.generated).toBeGreaterThan(0);
      expect(outcome.before?.channels).toBe(1);
      expect(qualitySamples).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('preserves hand-written rules in teamarrRules() while pruning stale generated rules', async () => {
    const handWrittenM3u = {
      type: 'm3u',
      value: 'Hand Written Provider',
      priority: 99,
      mode: 'score',
      points: 12,
    };
    const staleGeneratedGroup = {
      type: 'group',
      value: 'Stale Podium Group',
      priority: 99,
      mode: 'score',
      points: 5,
    };
    const penalty = {
      type: 'regex',
      value: '(?P<podium_penalty_01234567890123456789012345678901>)(?-i:^Fault(?![\\s\\S]))',
      mode: 'score',
      priority: 99,
      points: -9999,
    };
    const saveTeamarrRules = vi.fn();
    const store = {
      settings: () => [],
      qualitySampleScopeRows: function* () {},
      qualitySamples: () => [],
      verdicts: () => new Map(),
      stabilityRecords: () => new Map(),
      peakManagedChannels: () => 0,
      teamarrSyncLog: () => [],
      teamarrRules: () => ({
        rules: [handWrittenM3u, staleGeneratedGroup],
        uploadedAt: Date.now(),
      }),
      teamarrGeneratedRules: () => [staleGeneratedGroup],
      tryTeamarrRuleLock: () => ({ current: () => true, release: () => {} }),
      saveTeamarrRules,
    } as unknown as Store;
    const config = loadConfig({
      PODIUM_TEAMARR_URL: 'http://teamarr:9195',
      PODIUM_TEAMARR_MIN_SAMPLES: '0',
    });

    const pushed: Array<{ type: string; value: string }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (
        url.endsWith('/api/v1/settings/stream-ordering') &&
        (!init?.method || init.method === 'GET')
      ) {
        return new Response(
          JSON.stringify({
            rules: pushed.length ? pushed : [handWrittenM3u, penalty, staleGeneratedGroup],
          }),
          {
            status: 200,
          },
        );
      }
      if (url.endsWith('/api/v1/settings/stream-ordering') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as {
          rules?: Array<{ type: string; value: string }>;
        };
        pushed.push(...(body.rules ?? []));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/api/v1/channels/managed')) {
        return new Response(JSON.stringify({ channels: [] }), { status: 200 });
      }
      throw new Error(`unexpected Teamarr request: ${url}`);
    }) as typeof fetch;

    try {
      const outcome = await syncToTeamarr(store, config, { force: true });
      expect(outcome.pushed).toBe(true);
      expect(pushed.some((r) => r.type === 'm3u' && r.value === 'Hand Written Provider')).toBe(
        true,
      );
      expect(pushed.some((r) => r.type === 'group' && r.value === 'Stale Podium Group')).toBe(
        false,
      );
      expect(outcome.rules?.total).toBe(pushed.length);
      expect(pushed).toContainEqual(penalty);
      expect(saveTeamarrRules).toHaveBeenCalledTimes(1);
      const [savedMerged, savedGenerated] = saveTeamarrRules.mock.calls[0] as [
        Array<{ value: string }>,
        Array<{ value: string }>,
      ];
      expect(savedMerged.some((r) => r.value === 'Hand Written Provider')).toBe(true);
      expect(savedGenerated.some((r) => r.value === 'Hand Written Provider')).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('populationBar — where a scheduled push is allowed to land', () => {
  // Three installs, one formula, no schedule written down. The rhythm of an
  // event catalogue is the operator's, not this code's: a football weekend, a
  // nightly prime time and a quiet catalogue that never gets big must all be
  // served by the same measured bar, which is why the bar reads a peak and
  // not a clock.
  it('keeps the absolute floor when the fraction is zero', () => {
    // The default, and the behaviour every existing install already has.
    expect(populationBar(20, 140, 0, 0)).toBe(20);
  });

  it('raises the bar towards a weekend-scale peak', () => {
    // The Saturday install: a floor of 20 lets a push land on a Tuesday
    // sliver, while the population that would actually stress the rules --
    // 140 channels -- arrives days later. Half of the peak is only reachable
    // on the busy days, which is the point.
    expect(populationBar(20, 140, 0.5, 0)).toBe(70);
  });

  it('drifts a nightly install towards its own evening', () => {
    // A catalogue that peaks every night does not need a big fraction to
    // change behaviour: the bar is cleared nightly, so the push simply moves
    // from a random thin hour to the strong one.
    expect(populationBar(20, 60, 0.5, 0)).toBe(30);
  });

  it('leaves a small install exactly where it was', () => {
    // An install whose peak is below the floor is capped by the absolute
    // guard's own min(floor, peak); a fraction of a small peak is smaller
    // still, and must not raise the bar past what the install has ever had.
    expect(populationBar(20, 8, 0.5, 0)).toBe(8);
  });

  it('stands down once nothing has pushed in seven days', () => {
    // The starvation escape. If the busy spell came and went without a push --
    // cancelled fixtures, a shrunken catalogue -- the fraction must not hold
    // the rules hostage forever.
    expect(populationBar(20, 140, 0.5, STALE_AFTER_MS)).toBe(20);
    expect(populationBar(20, 140, 0.5, STALE_AFTER_MS - 1)).toBe(70);
  });

  it('lets a first push through on no history at all', () => {
    // A peak of zero is "nothing checked yet", and a fraction of it would be
    // a bar nothing can clear.
    expect(populationBar(20, 0, 0.5, 0)).toBe(0);
  });

  it('rounds the fraction up, so "half" cannot mean one channel short', () => {
    expect(populationBar(1, 41, 0.5, 0)).toBe(21);
  });
});

describe('underpowered — when the guard cannot see enough to be trusted', () => {
  // The live numbers this exists for: one install's orderable population ran
  // between 0 and 236 channels over a week, median 96 in the evening against 24
  // before breakfast, because an event channel's streams do not outlast the
  // fixture. `regression` compares two counts and never says how many there
  // were, so the 2-channel reading and the 236-channel one are indistinguishable
  // once it has spoken.
  it('defers a push it could only check on a handful of channels', () => {
    const thin = underpowered(2, 20, 96);
    expect(thin).toContain('only be checked on 2');
    expect(thin).toContain('96 channels');
  });

  it('allows a push checked on enough channels', () => {
    expect(underpowered(96, 20, 236)).toBeNull();
  });

  it('allows a population exactly at the floor', () => {
    expect(underpowered(20, 20, 200)).toBeNull();
  });

  it('does not block a small install at its own normal size', () => {
    // The failure an absolute floor would cause, and the reason the bar is
    // `min(floor, peak)`. An install that never has twenty orderable channels
    // is not having a quiet hour -- that is its size. Blocking it would defer
    // every attempt, retry hourly forever and never push again.
    expect(underpowered(8, 20, 8)).toBeNull();
  });

  it('still catches a small install at a genuinely thin moment', () => {
    // The converse, so the concession above cannot pass everything: an install
    // whose peak is 8 is still deferred at 1, because 1 < min(20, 8).
    expect(underpowered(1, 20, 8)).toContain('only be checked on 1');
  });

  it('lets a first push through, with no history to judge it against', () => {
    // A peak of zero is the absence of evidence, not evidence of thinness, and
    // the history that would unblock this only exists once a push has happened.
    expect(underpowered(0, 20, 0)).toBeNull();
  });
});
