/**
 * The rule check, against the rule set it was designed from.
 *
 * The fixture is a real Teamarr export -- the point being that the simulation
 * has to survive the shapes people actually write, including the two rule types
 * it cannot evaluate at all.
 */

import { describe, expect, it } from 'vitest';
import { ASSIGNED, DEFAULT_POLICY, Eligibility } from './eligibility';
import type { ProbeResult } from './probe';
import { reorderChannelKey } from './reorder-history';
import { DEFAULT_STRATEGY, type RankStrategy } from './scoring';
import type { Snapshot } from './server/state';
import type { StabilityRecord } from './stability';
import { MAX_MISSES_PER_CHECK, Store } from './store';
import {
  checkRules,
  compileRules,
  factsFor,
  type RuleInput,
  scoreStream,
  toJsRegExp,
} from './teamarr';
import { noMatches } from './teamarr-match';
import { previewTeamarrPenalties } from './teamarr-penalty-preview';

const LIVE_RULES: RuleInput[] = [
  { type: 'stream_type', value: 'team', priority: 99, mode: 'score', points: -50 },
  { type: 'm3u', value: 'Provider A', priority: 99, mode: 'score', points: 20 },
  {
    type: 'stats_metric',
    value: 'ffmpeg_output_bitrate|>=|10000',
    priority: 99,
    mode: 'score',
    points: 20,
  },
  {
    type: 'stats_metric',
    value: 'ffmpeg_output_bitrate|>=|15000',
    priority: 99,
    mode: 'score',
    points: 20,
  },
  { type: 'epg_match', value: '', priority: 99, mode: 'score', points: 10 },
  { type: 'm3u', value: 'Provider B2', priority: 99, mode: 'score', points: 10 },
  { type: 'regex', value: '^NFL Game Pass.*', priority: 99, mode: 'score', points: 10 },
  { type: 'group', value: 'Sports | DAZN US', priority: 99, mode: 'score', points: 10 },
];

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

const facts = (
  id: number,
  over: {
    name?: string;
    providerName?: string;
    groupName?: string;
    match?: { matchMethod: string | null; matchType: string | null };
  } = {},
  probe: Partial<ProbeResult> = {},
) =>
  factsFor(
    {
      id,
      name: over.name ?? `Stream ${id}`,
      providerName: over.providerName ?? 'Provider C',
      groupName: over.groupName ?? 'Sports | EPL',
      match: over.match,
    },
    result(probe),
    DEFAULT_STRATEGY,
  );

describe('temporary Teamarr penalty simulation', () => {
  const name = 'ESPN [HD]+ (East)?';
  const source = 'http://dispatcharr';
  const fault = { state: 'confirmed' as const, observedAt: 400, expiresAt: 800, retryAt: 600 };
  const snap = {
    fetchedAt: 500,
    groups: [{ id: 1, name: 'Events' }],
    channels: [{ id: 42, name: 'Fixture', tvgId: '', groupId: 1, streams: [1, 2], isRadio: false }],
    providers: [
      { id: 1, name: 'Provider B', maxStreams: 1, accountType: 'STD', profiles: [] },
      { id: 2, name: 'Provider C', maxStreams: 1, accountType: 'STD', profiles: [] },
    ],
    streams: [name, 'Backup'].map((name, i) => ({
      id: i + 1,
      name,
      providerId: i + 1,
      streamHash: `hash${i}`,
      url: '',
      groupId: 1,
      currentViewers: 0,
    })),
  } satisfies Snapshot;
  const channel = {
    channelId: 42,
    channelName: 'Fixture',
    managed: true,
    streams: [
      { facts: facts(1, { name, providerName: 'Provider B' }), stepOrder: 0 },
      { facts: facts(2, { name: 'Backup' }), stepOrder: 1 },
    ],
  };
  const rules = [{ type: 'm3u', value: 'Provider B', mode: 'score', points: 20 }];
  const store = {
    attentionHolds: (): ReturnType<Store['attentionHolds']> => new Map(),
    soakResults: (): ReturnType<Store['soakResults']> =>
      new Map([
        [
          1,
          {
            streamId: 1,
            completedAt: 400,
            heldMs: 60,
            drops: 0,
            failedDials: 0,
            unreachable: false,
            contentHealth: {
              state: 'confirmed',
              lastObservedAt: 400,
              lastObservationId: 'obs',
              loop: fault,
              freeze: fault,
            },
          },
        ],
      ]),
  };
  const inputs = {
    snap,
    source,
    store,
    rules,
    channels: [channel],
    guide: [],
    match: null,
    now: 500,
    eligibility: new Eligibility(new Map([[1, { ...DEFAULT_POLICY, mode: ASSIGNED }]])),
  };

  it('adds one exact-name score rule and compares complete rankings without changing the baseline', () => {
    const before = checkRules([channel], rules, DEFAULT_STRATEGY).channels[0]?.teamarr;
    const preview = previewTeamarrPenalties(inputs);
    const candidate = preview.candidates[0]!;
    expect(candidate.faults).toEqual(['loop', 'freeze']);
    expect(candidate.rule).toMatchObject({ type: 'regex', mode: 'score', points: -9999 });
    const pattern = toJsRegExp(candidate.rule!.value, 'i');
    expect(pattern.test(name)).toBe(true);
    for (const other of [name.toLowerCase(), `${name}\n`, `${name} 2`, `US ${name}`]) {
      expect(pattern.test(other)).toBe(false);
    }
    expect(preview.ranking[0]).toMatchObject({
      before: [
        { id: 1, points: 20 },
        { id: 2, points: 0 },
      ],
      after: [
        { id: 2, points: 0 },
        { id: 1, points: -9979 },
      ],
    });
    expect(checkRules([channel], rules, DEFAULT_STRATEGY).channels[0]?.teamarr).toEqual(before);
  });

  it('blocks duplicate names across providers even when the other stream is unassigned', () => {
    const preview = previewTeamarrPenalties({
      ...inputs,
      snap: {
        ...snap,
        streams: [...snap.streams, { ...snap.streams[1]!, id: 3, name: name.toLowerCase() }],
      },
    });
    expect(preview.candidates[0]).toMatchObject({
      rule: null,
      duplicates: [{ id: 3, provider: 'Provider C' }],
    });
    expect(preview.ranking).toEqual([]);
  });

  it('blocks a shared stream on an exempt channel or an event outside its confirmed context', () => {
    const preview = previewTeamarrPenalties({
      ...inputs,
      snap: {
        ...snap,
        channels: [...snap.channels, { ...snap.channels[0]!, id: 43, tvgId: 'live' }],
      },
      guide: [
        {
          tvg_id: 'live',
          start_time: new Date(100).toISOString(),
          end_time: new Date(900).toISOString(),
          is_live: true,
          title: 'Another fixture',
        },
      ],
      store: {
        ...store,
        attentionHolds: () =>
          new Map([[`${reorderChannelKey(source, 'id:42')}:loop`, { until: 900 }]]),
      },
    });
    expect(preview.candidates[0]).toMatchObject({
      rule: null,
      channels: [
        { id: 42, issues: [expect.stringContaining('exempt')] },
        { id: 43, programme: 'Another fixture', issues: [expect.stringContaining('context')] },
      ],
    });
  });

  it('allows multiple Teamarr channels in the same confirmed current event', () => {
    const scoped = {
      ...inputs,
      store: {
        ...store,
        soakResults: () => {
          const soaks = store.soakResults();
          soaks.get(1)!.diagnostics = { contentContext: JSON.stringify(['live', 100]) };
          return soaks;
        },
      },
      snap: {
        ...snap,
        channels: [
          { ...snap.channels[0]!, tvgId: 'live' },
          { ...snap.channels[0]!, id: 43, tvgId: 'live' },
          { ...snap.channels[0]!, id: 44 },
        ],
      },
      eligibility: new Eligibility(new Map()),
      guide: [
        {
          tvg_id: 'live',
          start_time: new Date(100).toISOString(),
          end_time: new Date(900).toISOString(),
          is_live: true,
          title: 'Current fixture',
        },
      ],
      match: { ...noMatches(), managedChannelIds: new Set([42, 43]), known: true },
    };
    const preview = previewTeamarrPenalties(scoped);
    expect(preview.managementEstimated).toBe(false);
    expect(preview.candidates[0]).toMatchObject({
      rule: { points: -9999 },
      automationIssues: [expect.stringContaining('shared across channels')],
      assignments: [
        { id: 42, owner: 'teamarr', blocks: [expect.stringContaining('Event-scoped')] },
        {
          id: 43,
          owner: 'teamarr',
          blocks: [expect.stringContaining('Event-scoped'), expect.any(String)],
        },
        { id: 44, owner: 'outside-teamarr', usesStream: true, blocks: [] },
      ],
      channels: [
        { id: 42, issues: [] },
        { id: 43, issues: [] },
      ],
    });
    expect(previewTeamarrPenalties({ ...scoped, guide: null }).candidates[0]?.rule).toBeNull();
  });

  it('reports unassigned evidence and verified non-Teamarr ownership without proposing a rule', () => {
    const match = { ...noMatches(), managedChannelIds: new Set<number>(), known: true };
    const unassigned = previewTeamarrPenalties({
      ...inputs,
      snap: { ...snap, channels: [] },
      match,
    });
    expect(unassigned.candidates[0]).toMatchObject({
      rule: null,
      automationIssues: [expect.stringContaining('unassigned')],
      assignments: [],
    });
    const outside = previewTeamarrPenalties({ ...inputs, match });
    expect(outside.candidates[0]).toMatchObject({
      rule: null,
      automationIssues: [expect.stringContaining('owned by Teamarr')],
      assignments: [{ id: 42, owner: 'outside-teamarr' }],
    });
  });

  it('shows upcoming events and reports a faulted replacement and an estimated tie', () => {
    const nextLiveAt = 700;
    const preview = previewTeamarrPenalties({
      ...inputs,
      snap: { ...snap, channels: [{ ...snap.channels[0]!, tvgId: 'future' }] },
      guide: [{ tvg_id: 'future', start_time: new Date(nextLiveAt).toISOString(), is_live: true }],
      rules: [],
      store: {
        ...store,
        soakResults: () => {
          const soaks = store.soakResults();
          soaks.set(2, { ...soaks.get(1)!, streamId: 2 });
          return soaks;
        },
      },
    });
    expect(preview.candidates[0]?.assignments[0]).toMatchObject({
      nextLiveAt,
      blocks: [
        expect.stringContaining('before the current evidence expires'),
        expect.stringContaining('not a measured, playable alternative'),
      ],
    });
    const tied = previewTeamarrPenalties({
      ...inputs,
      rules: [{ type: 'm3u', value: 'Provider C', mode: 'score', points: -9999 }],
    });
    expect(tied.candidates[0]?.assignments[0]?.blocks).toContain(
      'The estimated first slot is tied.',
    );
  });
});

describe('toJsRegExp', () => {
  it('reads the inline flag JavaScript has no syntax for', () => {
    // Podium's own exported rules carry `(?i)`, so failing here would mean the
    // check could not evaluate the rules Podium itself wrote.
    expect(toJsRegExp('(?i)hevc').test('Sports HEVC')).toBe(true);
    expect(toJsRegExp('hevc').test('Sports HEVC')).toBe(false);
  });

  it('evaluates a Podium tier rule against the names it was built for', () => {
    const rule = toJsRegExp('(?i).*(?<![A-Za-z0-9])(?:FHD|1080P|1080I)\\d*(?![A-Za-z]).*');
    expect(rule.test('USA: ESPN fhd')).toBe(true);
    expect(rule.test('Sports Alpha 1080p60')).toBe(true);
    expect(rule.test('Sports Alpha HDR')).toBe(false);
  });

  it('translates the Python named-group spelling', () => {
    expect(toJsRegExp('(?P<tier>4K)').test('Movie 4K')).toBe(true);
  });
});

describe('compileRules', () => {
  it('evaluates what it can and declares what it cannot', () => {
    const { compiled, skipped } = compileRules(LIVE_RULES);
    expect(compiled).toHaveLength(6);
    // Teamarr's own state, and nobody read it this run. Guessing would move a
    // channel's verdict without saying it did, which is worse than reporting
    // the report as partial.
    expect(skipped.map((rule) => rule.type).sort()).toEqual(['epg_match', 'stream_type']);
  });

  it('evaluates the Teamarr-side rules once the match state has been read', () => {
    // The whole point of reading it: a rule set carrying these two stops
    // dragging the push's comparison toward a regression nobody can check.
    const { compiled, skipped } = compileRules(LIVE_RULES, { matchKnown: true });
    expect(compiled).toHaveLength(8);
    expect(skipped).toHaveLength(0);
  });

  it('does not fire a numeric rule on a null stat, only on a measured zero', () => {
    // `Number(null)` is 0: without this guard a `drops_per_hour|<=|1` rule
    // scores every stream nobody has watched, reading the ledger's silence
    // as a measured zero. A null key is an absence, like an absent one.
    const { compiled } = compileRules([
      { type: 'stats_metric', value: 'drops_per_hour|<=|1', mode: 'score', points: 5 },
    ]);

    const measured = factsFor(
      { id: 1, name: 'Stream 1', providerName: 'Provider C', groupName: 'Sports | EPL' },
      result(),
      DEFAULT_STRATEGY,
      {
        streamId: 1,
        legs: 2,
        breaks: 0,
        stalls: 0,
        watchedMs: 2 * 3_600_000,
        stalledMs: 0,
        lastSeenAt: 0,
      },
    );
    expect(measured.stats.drops_per_hour).toBe(0);
    expect(scoreStream(measured, compiled).points).toBe(5);

    const unmeasured = facts(2);
    expect(unmeasured.stats.drops_per_hour).toBeNull();
    expect(scoreStream(unmeasured, compiled).points).toBe(0);
  });

  it('scores epg_match on the one field Teamarr compares', () => {
    const { compiled } = compileRules(
      [{ type: 'epg_match', value: '', mode: 'score', points: 10 }],
      { matchKnown: true },
    );
    const points = (match: { matchMethod: string | null; matchType: string | null } | undefined) =>
      scoreStream(facts(1, { match }), compiled).points;

    expect(points({ matchMethod: 'epg', matchType: 'event' })).toBe(10);
    // Every name-matching method is not an EPG match, and neither is a stream
    // Teamarr does not hold on this channel at all.
    expect(points({ matchMethod: 'fuzzy', matchType: 'event' })).toBe(0);
    expect(points(undefined)).toBe(0);
  });

  it('keeps an event rule off an EPG-matched stream, the way Teamarr does', () => {
    // Teamarr's `_match_stream_type` returns false outright for an EPG match,
    // because those streams also carry a match_type -- without the gate an
    // `event` rule listed above the EPG rule captures them first. A simulation
    // missing that would report Teamarr's own fixed bug back at the operator.
    const { compiled } = compileRules(
      [{ type: 'stream_type', value: 'event', mode: 'score', points: 5 }],
      { matchKnown: true },
    );
    const points = (match: { matchMethod: string | null; matchType: string | null }) =>
      scoreStream(facts(1, { match }), compiled).points;

    expect(points({ matchMethod: 'cache', matchType: 'event' })).toBe(5);
    expect(points({ matchMethod: 'epg', matchType: 'event' })).toBe(0);
    expect(points({ matchMethod: 'cache', matchType: 'team' })).toBe(0);
  });

  it("declines the team filter rather than guessing at Teamarr's team cache", () => {
    // `team|nyy,bos` resolves those keys through aliases and per-league
    // spellings that exist nowhere on this side.
    const { compiled, skipped } = compileRules(
      [{ type: 'stream_type', value: 'team|nyy,bos', mode: 'score', points: 5 }],
      { matchKnown: true },
    );
    expect(compiled).toHaveLength(0);
    expect(skipped[0]?.reason).toContain('team cache');
  });

  it('takes a bare team rule even though the filtered form is refused', () => {
    const { compiled } = compileRules(
      [{ type: 'stream_type', value: 'team|', mode: 'score', points: 5 }],
      { matchKnown: true },
    );
    expect(
      scoreStream(facts(1, { match: { matchMethod: 'alias', matchType: 'team' } }), compiled)
        .points,
    ).toBe(5);
  });

  it('refuses a priority-mode rule rather than adding its points', () => {
    // Priority sorts into bands; summing it would produce a number Teamarr
    // never computes.
    const { compiled, skipped } = compileRules([
      { type: 'm3u', value: 'Provider A', mode: 'priority', points: 20 },
    ]);
    expect(compiled).toHaveLength(0);
    expect(skipped[0]?.reason).toContain('bands');
  });

  it('reports a regex it cannot compile instead of dropping it', () => {
    const { skipped } = compileRules([
      { type: 'regex', value: '(unclosed', mode: 'score', points: 5 },
    ]);
    expect(skipped[0]?.reason).toContain('regex');
  });
});

describe('checkRules', () => {
  const channel = (
    streams: Array<{
      facts: ReturnType<typeof facts>;
      stepOrder: number;
      providerId?: number;
      stability?: StabilityRecord;
    }>,
    over: { channelId?: number; channelName?: string; managed?: boolean } = {},
  ) => ({
    channelId: over.channelId ?? 1,
    channelName: over.channelName ?? 'EPL01',
    // Managed by default: an unmanaged channel is skipped outright now, so a
    // fixture that forgot to say would silently assert nothing.
    managed: over.managed ?? true,
    streams,
  });

  it('finds the channel where the rules pick the worse stream', () => {
    // Provider A carries +20 by name and 2Mbps in fact; Provider C carries no
    // rule and 12Mbps. The rules put the worse stream first, which is the
    // finding this whole endpoint exists to surface.
    const check = checkRules(
      [
        channel([
          { facts: facts(1, { providerName: 'Provider A' }, { bitrateKbps: 2000 }), stepOrder: 0 },
          {
            facts: facts(2, { providerName: 'Provider C' }, { bitrateKbps: 12_000 }),
            stepOrder: 1,
          },
        ]),
      ],
      LIVE_RULES,
      DEFAULT_STRATEGY,
    );

    expect(check.summary.disagreed).toBe(1);
    expect(check.channels[0]!.teamarr.streamId).toBe(1);
    expect(check.channels[0]!.podium.streamId).toBe(2);
    expect(check.channels[0]!.gapKbps).toBe(10_000);
    // The blame: why the rules chose it.
    expect(check.channels[0]!.teamarr.matched.map((rule) => rule.value)).toContain('Provider A');
  });

  it("ranks Podium's side under the channel's resolution floor", () => {
    // The comparison is only meaningful if Podium's column is what a pass would
    // actually write. A floored channel that ignored the floor here would
    // report a disagreement with itself on every channel that has one.
    const streams = [
      { facts: facts(1, {}, { width: 1280, height: 720, bitrateKbps: 12_000 }), stepOrder: 0 },
      { facts: facts(2, {}, { width: 1920, height: 1080, bitrateKbps: 3000 }), stepOrder: 1 },
    ];

    // Without a floor the generous 720p feed is genuinely the better stream --
    // the control, so the assertion below is about the floor and nothing else.
    expect(checkRules([channel(streams)], [], DEFAULT_STRATEGY).channels[0]?.podium.streamId).toBe(
      1,
    );

    const floored = checkRules(
      [{ ...channel(streams), minResolution: '1080p' as const }],
      [],
      DEFAULT_STRATEGY,
    );
    expect(floored.channels[0]?.podium.streamId).toBe(2);
  });

  it("ranks Podium's side under the channel's resolution ceiling", () => {
    // Same promise as the floor above, from the other end: a capped channel's
    // column must not lead with the 4K feed a pass would have sunk.
    const streams = [
      { facts: facts(1, {}, { width: 3840, height: 2160, bitrateKbps: 20_000 }), stepOrder: 0 },
      { facts: facts(2, {}, { width: 1920, height: 1080, bitrateKbps: 3000 }), stepOrder: 1 },
    ];

    expect(checkRules([channel(streams)], [], DEFAULT_STRATEGY).channels[0]?.podium.streamId).toBe(
      1,
    );

    const capped = checkRules(
      [{ ...channel(streams), maxResolution: '1080p' as const }],
      [],
      DEFAULT_STRATEGY,
    );
    expect(capped.channels[0]?.podium.streamId).toBe(2);
  });

  it("ranks Podium's side under the ledger's drop-rate view", () => {
    // A pass hands `rank` the stability ledger, and `rank` sinks a stream it
    // shows flapping below every fit one. The measured column is only what a
    // pass would write if that record travels with the stream into the check.
    const strategy: RankStrategy = {
      ...DEFAULT_STRATEGY,
      weights: { ...DEFAULT_STRATEGY.weights, maxDropsPerHour: 1 },
    };
    const flapping: StabilityRecord = {
      streamId: 1,
      legs: 4,
      breaks: 3,
      stalls: 0,
      // Three minutes of watching, three failovers: 60 drops an hour, against
      // the 1 the policy allows, on a stream the rules score highest.
      watchedMs: 180_000,
      stalledMs: 0,
      lastSeenAt: 900,
    };
    const streams = [
      {
        facts: facts(1, { providerName: 'Provider A' }, { bitrateKbps: 16_000 }),
        stepOrder: 0,
        stability: flapping,
      },
      { facts: facts(2, { providerName: 'Provider C' }, { bitrateKbps: 3000 }), stepOrder: 1 },
    ];

    // Without the record the rules' pick stands -- the control, so what the
    // assertions below catch is the ledger and nothing else.
    expect(
      checkRules(
        [channel(streams.map((stream) => ({ ...stream, stability: undefined })))],
        LIVE_RULES,
        strategy,
      ).channels[0]?.podium.streamId,
    ).toBe(1);

    const check = checkRules([channel(streams)], LIVE_RULES, strategy);
    expect(check.channels[0]?.podium.streamId).toBe(2);
    expect(check.summary.disagreed).toBe(1);
    // The flapping stream is still watchable: a disagreement, not a dead lead.
    expect(check.summary.deadFirst).toBe(0);
  });

  it("ranks Podium's side under the provider order", () => {
    // In provider mode a pass orders equally-stable streams by provider tier
    // before it ever reaches quality. The check must see those same tiers:
    // an entry left on the unknown-provider fallback ties on tier with
    // everything else, quality decides instead, and the measured column
    // reports an order no pass in this mode would write.
    const strategy: RankStrategy = {
      ...DEFAULT_STRATEGY,
      mode: 'provider',
      providerRank: new Map([
        [1, 0],
        [2, 1],
      ]),
    };
    const streams = [
      {
        // The rules' and quality's pick: 16Mbps from the second-tier provider.
        facts: facts(1, { providerName: 'Provider A' }, { bitrateKbps: 16_000 }),
        stepOrder: 0,
        providerId: 2,
      },
      {
        // 3Mbps from the preferred provider: what a pass writes first.
        facts: facts(2, { providerName: 'Provider C' }, { bitrateKbps: 3000 }),
        stepOrder: 1,
        providerId: 1,
      },
    ];

    // With no provider ids every tier is absent, the comparison is inert and
    // quality decides -- the control, so the assertions below catch the tiers
    // and nothing else.
    expect(
      checkRules(
        [channel(streams.map((stream) => ({ ...stream, providerId: undefined })))],
        LIVE_RULES,
        strategy,
      ).channels[0]?.podium.streamId,
    ).toBe(1);

    const check = checkRules([channel(streams)], LIVE_RULES, strategy);
    expect(check.channels[0]?.podium.streamId).toBe(2);
    expect(check.summary.disagreed).toBe(1);
    // Negative: the tier the pass prefers carries less bitrate than the pick
    // it displaces. The check reports the delta, not a judgement.
    expect(check.channels[0]?.gapKbps).toBe(-13_000);
    // Both watchable: a disagreement, not a dead lead.
    expect(check.summary.deadFirst).toBe(0);
  });

  it('agrees when the rules and the measurements point the same way', () => {
    const check = checkRules(
      [
        channel([
          {
            facts: facts(1, { providerName: 'Provider A' }, { bitrateKbps: 16_000 }),
            stepOrder: 0,
          },
          { facts: facts(2, { providerName: 'Provider C' }, { bitrateKbps: 3000 }), stepOrder: 1 },
        ]),
      ],
      LIVE_RULES,
      DEFAULT_STRATEGY,
    );
    expect(check.summary.agreed).toBe(1);
    expect(check.summary.gapKbps).toBe(0);
    // Both bitrate rungs, because Teamarr sums rather than picking one.
    expect(check.channels[0]!.teamarr.points).toBe(60);
  });

  it('counts a channel whose rules put a dead stream first', () => {
    // The worst outcome available, and invisible from inside Teamarr: every
    // rule fires on a stream that does not play.
    const check = checkRules(
      [
        channel([
          {
            facts: facts(1, { providerName: 'Provider A' }, { alive: false, bitrateKbps: 0 }),
            stepOrder: 0,
          },
          { facts: facts(2, { providerName: 'Provider C' }, { bitrateKbps: 4000 }), stepOrder: 1 },
        ]),
      ],
      LIVE_RULES,
      DEFAULT_STRATEGY,
    );
    expect(check.summary.deadFirst).toBe(1);
  });

  it('calls a tie ambiguous rather than agreement', () => {
    // Nothing in the rules decides this channel, so whatever Teamarr does next
    // decides it. A tie that happens to fall the right way is not a rule set
    // that works.
    const check = checkRules(
      [
        channel([
          { facts: facts(1, {}, { bitrateKbps: 9000 }), stepOrder: 0 },
          { facts: facts(2, {}, { bitrateKbps: 3000 }), stepOrder: 1 },
        ]),
      ],
      LIVE_RULES,
      DEFAULT_STRATEGY,
    );
    expect(check.channels[0]!.ambiguous).toBe(true);
    expect(check.channels[0]!.agree).toBe(true);
  });

  it('says the report is approximate when it could not read every rule', () => {
    expect(
      checkRules(
        [
          channel([
            { facts: facts(1, {}, { bitrateKbps: 9000 }), stepOrder: 0 },
            { facts: facts(2, {}, { bitrateKbps: 3000 }), stepOrder: 1 },
          ]),
        ],
        LIVE_RULES,
        DEFAULT_STRATEGY,
      ).summary.approximate,
    ).toBe(true);

    const evaluable = LIVE_RULES.filter(
      (rule) => rule.type !== 'epg_match' && rule.type !== 'stream_type',
    );
    expect(
      checkRules(
        [
          channel([
            { facts: facts(1, {}, { bitrateKbps: 9000 }), stepOrder: 0 },
            { facts: facts(2, {}, { bitrateKbps: 3000 }), stepOrder: 1 },
          ]),
        ],
        evaluable,
        DEFAULT_STRATEGY,
      ).summary.approximate,
    ).toBe(false);
  });

  it('ignores a channel with nothing to order', () => {
    const check = checkRules(
      [channel([{ facts: facts(1), stepOrder: 0 }])],
      LIVE_RULES,
      DEFAULT_STRATEGY,
    );
    expect(check.channels).toHaveLength(0);
  });

  it('reads the bitrate under the key Teamarr reads', () => {
    // The rules say `ffmpeg_output_bitrate`, which is Dispatcharr's key rather
    // than Podium's own `video_bitrate`. Reading the wrong one would score
    // every stream as though it had never been measured.
    const { compiled } = compileRules([
      { type: 'stats_metric', value: 'ffmpeg_output_bitrate|>=|10000', mode: 'score', points: 20 },
    ]);
    expect(compiled[0]!.test(facts(1, {}, { bitrateKbps: 12_000 }))).toBe(true);
    expect(compiled[0]!.test(facts(1, {}, { bitrateKbps: 9000 }))).toBe(false);
  });
});

describe('scope and blame', () => {
  const pair = (over: { managed?: boolean } = {}) => ({
    channelId: 1,
    channelName: 'MLB | CIN/ARI',
    managed: over.managed,
    streams: [
      {
        facts: facts(1, { providerName: 'Provider A' }, { bitrateKbps: 192 }),
        stepOrder: 0,
      },
      { facts: facts(2, { providerName: 'Provider C' }, { bitrateKbps: 7000 }), stepOrder: 1 },
    ],
  });

  it('judges only the channels Teamarr actually orders', () => {
    // Its stream-priority rules apply to the channels it manages, so a
    // disagreement anywhere else is a verdict on a population those rules are
    // never evaluated on. It is not a small contamination: on a live install
    // 522 channels carried enough verdicts to check, 110 were managed, and two
    // thirds of the reported disagreements were channels Teamarr never touches.
    const check = checkRules(
      [pair({ managed: true }), { ...pair(), channelId: 2, channelName: 'NHK World TV' }],
      LIVE_RULES,
      DEFAULT_STRATEGY,
    );
    expect(check.summary.channels).toBe(1);
    expect(check.summary.disagreed).toBe(1);
    expect(check.summary.managedChannels).toBe(1);
    expect(check.summary.managedAgreed).toBe(0);
    expect(check.channels.map((row) => row.channelName)).toEqual(['MLB | CIN/ARI']);
  });

  it('treats a channel that never said as unmanaged', () => {
    // `managed` is optional on the input and absent means "nobody told us".
    // Defaulting that to "check it" is how the wider population got in.
    const check = checkRules([pair()], LIVE_RULES, DEFAULT_STRATEGY);
    expect(check.summary.channels).toBe(0);
    expect(check.channels).toEqual([]);
  });

  it('only calls a dead pick dead when something else was watchable', () => {
    // A channel where everything is dead also leads with a dead stream, and
    // counting it says "your rules are broken" about a provider outage.
    const allDead = checkRules(
      [
        {
          channelId: 3,
          channelName: 'Dead everywhere',
          managed: true,
          streams: [
            { facts: facts(1, {}, { alive: false, bitrateKbps: 0 }), stepOrder: 0 },
            { facts: facts(2, {}, { alive: false, bitrateKbps: 0 }), stepOrder: 1 },
          ],
        },
      ],
      LIVE_RULES,
      DEFAULT_STRATEGY,
    );
    expect(allDead.summary.deadFirst).toBe(0);

    const avoidable = checkRules(
      [
        {
          channelId: 4,
          channelName: 'NHK World TV',
          managed: true,
          streams: [
            {
              facts: facts(1, { providerName: 'Provider A' }, { alive: false, bitrateKbps: 0 }),
              stepOrder: 0,
            },
            { facts: facts(2, {}, { bitrateKbps: 8000 }), stepOrder: 1 },
          ],
        },
      ],
      LIVE_RULES,
      DEFAULT_STRATEGY,
    );
    expect(avoidable.summary.deadFirst).toBe(1);
    expect(avoidable.summary.managedDeadFirst).toBe(1);
  });
});

describe('what a pass keeps', () => {
  it('survives the fixture the check was about', () => {
    // The whole reason checks are stored. A fixture's streams exist for one
    // afternoon and pruneOutside sweeps their verdicts with them, so a check
    // run on Monday cannot see Saturday at all -- but a check run on Saturday
    // and written down can still be read on Monday.
    const store = new Store(':memory:');
    store.saveTeamarrRules(LIVE_RULES);

    store.recordRuleCheck({
      checkedAt: 1_700_000_000_000,
      runId: 'run-1',
      channels: 12,
      agreed: 9,
      disagreed: 3,
      ambiguous: 1,
      deadFirst: 1,
      gapKbps: 14_000,
      managedChannels: 5,
      managedAgreed: 2,
      managedDeadFirst: 1,
      managedGapKbps: 12_000,
      approximate: true,
      rulesEvaluated: 6,
      rulesSkipped: 2,
      misses: [
        {
          channelId: 47,
          channelName: 'EPL01',
          managed: true,
          teamarrStream: 1,
          teamarrName: 'EPL01: Hull 12:30 Man Utd 22/08',
          teamarrProvider: 'Provider A',
          teamarrPoints: 20,
          teamarrBitrate: 2000,
          teamarrAlive: true,
          teamarrBlack: false,
          teamarrMatched: [{ type: 'm3u', value: 'Provider A', points: 20 }],
          podiumStream: 2,
          podiumName: 'EPL01: Hull v Man Utd FHD',
          podiumProvider: 'Provider C',
          podiumBitrate: 12_000,
          gapKbps: 10_000,
        },
      ],
    });

    // Everything the miss described is gone from the catalogue by now.
    store.pruneOutside(new Set([999]));
    store.prune(-1);

    const { history, latest } = store.ruleChecks();
    expect(history[0]?.disagreed).toBe(3);
    expect(history[0]?.approximate).toBe(true);
    // The blame line too: the rule set is editable, so re-deriving why a past
    // miss happened would explain it with a rule that was not in force.
    expect(latest[0]?.teamarrMatched).toEqual([{ type: 'm3u', value: 'Provider A', points: 20 }]);
    expect(latest[0]?.podiumName).toBe('EPL01: Hull v Man Utd FHD');
    store.close();
  });

  it('collapses passes that keep finding the same thing', () => {
    // A pass runs the check every couple of minutes and almost always finds
    // exactly what the last one did. Storing each is what put 137,571 miss rows
    // on a live install inside six days.
    const store = new Store(':memory:');
    const check = (checkedAt: number, runId: string, gapKbps = 10_000) => ({
      checkedAt,
      runId,
      channels: 12,
      agreed: 11,
      disagreed: 1,
      ambiguous: 0,
      deadFirst: 0,
      gapKbps,
      managedChannels: 5,
      managedAgreed: 4,
      managedDeadFirst: 0,
      managedGapKbps: gapKbps,
      approximate: false,
      rulesEvaluated: 6,
      rulesSkipped: 0,
      misses: [
        {
          channelId: 47,
          channelName: 'EPL01',
          managed: true,
          teamarrStream: 1,
          teamarrName: 'EPL01: Hull v Man Utd',
          teamarrProvider: 'Provider A',
          teamarrPoints: 20,
          teamarrBitrate: 2000,
          teamarrAlive: true,
          teamarrBlack: false,
          teamarrMatched: [{ type: 'm3u', value: 'Provider A', points: 20 }],
          podiumStream: 2,
          podiumName: 'EPL01: Hull v Man Utd FHD',
          podiumProvider: 'Provider C',
          podiumBitrate: 12_000,
          gapKbps,
        },
      ],
    });

    store.recordRuleCheck(check(1_700_000_000_000, 'run-1'));
    store.recordRuleCheck(check(1_700_000_060_000, 'run-2'));
    store.recordRuleCheck(check(1_700_000_120_000, 'run-3'));

    let { history, latest } = store.ruleChecks();
    expect(history).toHaveLength(1);
    expect(history[0]?.repeated).toBe(2);
    // The row still says when it was last confirmed, not only when it was found.
    expect(history[0]?.checkedAt).toBe(1_700_000_000_000);
    expect(history[0]?.lastCheckedAt).toBe(1_700_000_120_000);
    // One copy of the miss, not three.
    expect(latest).toHaveLength(1);

    // A different result is a new finding, and starts its own row.
    store.recordRuleCheck(check(1_700_000_180_000, 'run-4', 9000));
    ({ history, latest } = store.ruleChecks());
    expect(history).toHaveLength(2);
    expect(history[0]?.repeated).toBe(0);
    expect(history[0]?.gapKbps).toBe(9000);
    expect(latest[0]?.gapKbps).toBe(9000);
    store.close();
  });

  it('caps how many misses one check can write', () => {
    const store = new Store(':memory:');
    const misses = Array.from({ length: MAX_MISSES_PER_CHECK + 50 }, (_, i) => ({
      channelId: i,
      channelName: `Channel ${i}`,
      managed: true,
      teamarrStream: i * 2,
      teamarrName: 'a',
      teamarrProvider: 'Provider A',
      teamarrPoints: 20,
      teamarrBitrate: 2000,
      teamarrAlive: true,
      teamarrBlack: false,
      teamarrMatched: [],
      podiumStream: i * 2 + 1,
      podiumName: 'b',
      podiumProvider: 'Provider C',
      podiumBitrate: 12_000,
      // Descending, as checkRules returns them: widest gap first.
      gapKbps: 100_000 - i,
    }));
    store.recordRuleCheck({
      checkedAt: 1_700_000_000_000,
      runId: 'run-1',
      channels: misses.length,
      agreed: 0,
      disagreed: misses.length,
      ambiguous: 0,
      deadFirst: 0,
      gapKbps: 1,
      managedChannels: misses.length,
      managedAgreed: 0,
      managedDeadFirst: 0,
      managedGapKbps: 1,
      approximate: false,
      rulesEvaluated: 6,
      rulesSkipped: 0,
      misses,
    });
    const { history, latest } = store.ruleChecks();
    expect(latest).toHaveLength(MAX_MISSES_PER_CHECK);
    // The widest gaps are the ones kept, and the true count is still on the
    // summary rather than inferred from how many rows survived.
    expect(latest[0]?.gapKbps).toBe(100_000);
    expect(history[0]?.disagreed).toBe(misses.length);
    store.close();
  });

  it('reads back the rule set every later pass is measured against', () => {
    const store = new Store(':memory:');
    expect(store.teamarrRules()).toBeNull();
    expect(store.teamarrGeneratedRules()).toEqual([]);
    store.saveTeamarrRules(LIVE_RULES, [LIVE_RULES[0]]);
    expect(store.teamarrRules()?.rules).toHaveLength(LIVE_RULES.length);
    expect(store.teamarrGeneratedRules()).toHaveLength(1);

    // Replaced, not appended: there is one Teamarr and one current answer to
    // what it is running.
    store.saveTeamarrRules([LIVE_RULES[0]]);
    expect(store.teamarrRules()?.rules).toHaveLength(1);
    expect(store.teamarrGeneratedRules()).toEqual([]);
    store.close();
  });
});

const CHECK_DAY = 86_400_000;

/** A check carrying one miss, so both tables get a row of their own to sweep. */
const recordCheck = (store: Store, checkedAt: number, managedChannels: number): void =>
  store.recordRuleCheck({
    checkedAt,
    runId: `run-${checkedAt}`,
    channels: managedChannels,
    agreed: 0,
    disagreed: 1,
    ambiguous: 0,
    deadFirst: 0,
    gapKbps: 11,
    managedChannels,
    managedAgreed: 0,
    managedDeadFirst: 0,
    managedGapKbps: 11,
    approximate: true,
    rulesEvaluated: 42,
    rulesSkipped: 2,
    misses: [
      {
        channelId: 47,
        channelName: 'EPL01',
        managed: true,
        teamarrStream: 1,
        teamarrName: 'EPL01 SD',
        teamarrProvider: 'Provider A',
        teamarrPoints: 20,
        teamarrBitrate: 2000,
        teamarrAlive: true,
        teamarrBlack: false,
        teamarrMatched: [{ type: 'm3u', value: 'Provider A', points: 20 }],
        podiumStream: 2,
        podiumName: 'EPL01 FHD',
        podiumProvider: 'Provider C',
        podiumBitrate: 12_000,
        gapKbps: 11,
      },
    ],
  });

describe('what the guard can look back on', () => {
  it('reports the busiest population in the window, not the latest', () => {
    // What tells a thin evening apart from a small install. The push fires at
    // whatever hour the last one did, so the reading it gets is not
    // representative of anything -- only the peak says how big this install
    // actually gets.
    const store = new Store(':memory:');
    const now = Date.now();
    recordCheck(store, now - 2 * CHECK_DAY, 96);
    recordCheck(store, now - CHECK_DAY, 24);
    recordCheck(store, now - 60_000, 2);

    expect(store.peakManagedChannels(now - 7 * CHECK_DAY)).toBe(96);
    store.close();
  });

  it('forgets a peak that has fallen out of the window', () => {
    // A catalogue that has genuinely shrunk should stop being judged against
    // the size it used to be, or it would defer forever waiting for channels
    // the provider no longer carries.
    const store = new Store(':memory:');
    const now = Date.now();
    recordCheck(store, now - 30 * CHECK_DAY, 236);
    recordCheck(store, now - 60_000, 8);

    expect(store.peakManagedChannels(now - 7 * CHECK_DAY)).toBe(8);
    store.close();
  });

  it('reports no peak before anything has been checked', () => {
    const store = new Store(':memory:');
    expect(store.peakManagedChannels(Date.now() - 7 * CHECK_DAY)).toBe(0);
    store.close();
  });
});

describe('how long a check is worth keeping', () => {
  it('sweeps the misses long before the summary they hang off', () => {
    // The two retentions are deliberately different: on a live install the
    // misses were 90% of the database, and they answer a question nobody asks
    // about a channel that stopped existing months ago. The summary row is
    // seventeen integers and carries the season's shape.
    const store = new Store(':memory:');
    recordCheck(store, Date.now() - 30 * CHECK_DAY, 96);

    store.startRun('sweep');

    const { history, latest } = store.ruleChecks();
    expect(history).toHaveLength(1);
    expect(history[0]?.managedChannels).toBe(96);
    expect(latest).toEqual([]);
    store.close();
  });

  it('keeps the misses of a check still inside the miss window', () => {
    const store = new Store(':memory:');
    recordCheck(store, Date.now() - 3 * CHECK_DAY, 96);

    store.startRun('sweep');

    const { history, latest } = store.ruleChecks();
    expect(history).toHaveLength(1);
    expect(latest).toHaveLength(1);
    expect(latest[0]?.podiumName).toBe('EPL01 FHD');
    store.close();
  });
});
