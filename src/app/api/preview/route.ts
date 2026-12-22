import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { intentionalLoopKey } from '@/lib/content-display';
import { assignmentIsRule, channelIsAudioOnly, Eligibility, NEVER } from '@/lib/eligibility';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { type CachedVerdict, lastProbeFields } from '@/lib/last-probe';
import type { ChannelRule, ClaimTerm } from '@/lib/matcher';
import { resolveOrdering } from '@/lib/ordering';
import { groupFilter } from '@/lib/provider-groups';
import { reorderChannelKey } from '@/lib/reorder-history';
import { parseProviders } from '@/lib/rules';
import { withSharedClaimAcknowledgments } from '@/lib/server/shared-claim-acknowledgments';
import {
  claims,
  config,
  groupPatterns,
  index,
  matcher,
  ordering,
  policies,
  snapshot,
} from '@/lib/server/state';
import type { SharedStreamClaim } from '@/lib/shared-claims';
import { SOAK_CONTENT_EXPIRY_MS } from '@/lib/soak-content';
import { Store, type StoredSoakResult } from '@/lib/store';

export const dynamic = 'force-dynamic';

/**
 * Match a candidate rule against the live stream set, and show what Dispatcharr
 * currently has assigned alongside it.
 *
 * The diff is the point: "what would this rule claim" on its own is only half
 * the question, and the useful half is usually "what am I missing".
 */
export async function POST(request: Request) {
  try {
    const parsed = await readJson<{
      channelId: number;
      aliases?: string[];
      contains?: string[];
      exclude?: string[];
      providers?: unknown;
      groupFilter?: unknown;
      aliasGroupFilters?: Record<string, unknown>;
      aliasProviders?: Record<string, number[]>;
      aliasProviderGroupFilters?: Record<string, Record<string, unknown>>;
      containsGroupFilters?: Record<string, unknown>;
    }>(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.message }, { status: parsed.status });
    }
    const body = parsed.value;

    // The editor sends well-formed bodies; these guards are for everything
    // else that can POST here. `channelId` of `undefined` used to sail through
    // and match nothing, and a non-object `aliasProviders` threw mid-handler
    // into the 500 below -- both are answers the request can have up front.
    if (!Number.isInteger(body.channelId)) {
      return NextResponse.json({ error: 'bad channel id' }, { status: 400 });
    }
    const isObject = (value: unknown): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null && !Array.isArray(value);
    for (const field of [
      'aliasGroupFilters',
      'aliasProviders',
      'aliasProviderGroupFilters',
      'containsGroupFilters',
    ] as const) {
      if (body[field] !== undefined && !isObject(body[field])) {
        return NextResponse.json({ error: `${field} must be an object` }, { status: 400 });
      }
    }
    if (
      body.groupFilter !== undefined &&
      body.groupFilter !== null &&
      !isObject(body.groupFilter)
    ) {
      return NextResponse.json({ error: 'groupFilter must be an object or null' }, { status: 400 });
    }
    for (const [alias, ids] of Object.entries(body.aliasProviders ?? {})) {
      if (!Array.isArray(ids)) {
        return NextResponse.json(
          { error: `aliasProviders.${alias} must be an array of stream ids` },
          { status: 400 },
        );
      }
    }

    const snap = await snapshot();
    const m = matcher();
    const idx = await index();

    const existing = m.rules.get(body.channelId);
    const rule: ChannelRule = {
      channelId: body.channelId,
      name: existing?.name ?? '',
      aliases: body.aliases ?? [],
      contains: body.contains ?? [],
      exclude: body.exclude ?? [],
      patterns: existing?.patterns ?? [],
      providers:
        body.providers !== undefined
          ? Array.isArray(body.providers)
            ? new Set(body.providers.map(Number).filter(Number.isFinite))
            : parseProviders(body.providers)
          : (existing?.providers ?? null),
      stepOrder: existing?.stepOrder ?? 0,
      excludeRegions: existing?.excludeRegions ?? null,
      excludeFast: existing?.excludeFast ?? null,
      groupFilter:
        body.groupFilter === undefined
          ? existing?.groupFilter
          : body.groupFilter === null
            ? undefined
            : groupFilter(body.groupFilter),
      aliasGroupFilters:
        body.aliasGroupFilters === undefined
          ? existing?.aliasGroupFilters
          : Object.fromEntries(
              Object.entries(body.aliasGroupFilters).map(([k, v]) => [k, groupFilter(v)]),
            ),
      aliasProviders:
        body.aliasProviders === undefined
          ? existing?.aliasProviders
          : Object.fromEntries(
              Object.entries(body.aliasProviders).map(([alias, ids]) => [
                alias,
                new Set((ids as unknown[]).map(Number).filter(Number.isFinite)),
              ]),
            ),
      aliasProviderGroupFilters:
        body.aliasProviderGroupFilters === undefined
          ? existing?.aliasProviderGroupFilters
          : Object.fromEntries(
              Object.entries(body.aliasProviderGroupFilters).map(([alias, providers]) => [
                alias,
                Object.fromEntries(
                  Object.entries(providers).map(([id, filter]) => [id, groupFilter(filter)]),
                ),
              ]),
            ),
      containsGroupFilters:
        body.containsGroupFilters === undefined
          ? existing?.containsGroupFilters
          : Object.fromEntries(
              Object.entries(body.containsGroupFilters).map(([k, v]) => [k, groupFilter(v)]),
            ),
    };

    const channel = snap.channels.find((c) => c.id === body.channelId);
    const channelGroupName = snap.groups.find((g) => g.id === channel?.groupId)?.name;
    const groupPolicy = new Eligibility(policies(), undefined, groupPatterns()).policyFor(
      channel?.groupId,
      channelGroupName,
    );
    const contentOrdering = Boolean(
      channel &&
        !channel.hidden_from_output &&
        config().PODIUM_DEMOTE_CONTENT_FAULTS &&
        !groupPolicy.measureOnly &&
        groupPolicy.mode !== NEVER &&
        !channelIsAudioOnly(groupPolicy, channel) &&
        (existing || assignmentIsRule(groupPolicy.mode)),
    );
    const terms = new Map<number, ClaimTerm>();
    const hits = m.match(rule, idx, groupPolicy.groupFilter, terms);
    const matchedIds = new Set(hits.map(([id]) => id));
    const assigned = new Set(channel?.streams ?? []);
    // Dispatcharr's array is ordered; position is what a viewer actually gets.
    const currentOrder = new Map((channel?.streams ?? []).map((id, i) => [id, i + 1]));

    // Last probe result per stream, so the editor can show what is known
    // without having to probe again.
    let verdicts = new Map<number, CachedVerdict>();
    let soakResults = new Map<number, StoredSoakResult>();
    let intentional = new Map<string, { until: number | null }>();
    let holdingScreens: Map<number, number> | undefined;
    const streamById = new Map(snap.streams.map((s) => [s.id, s]));
    let key: string | undefined;
    let store: Store | null = null;
    try {
      store = new Store(loadConfig().dbPath);
      const streamIds = [...new Set([...matchedIds, ...assigned])];
      verdicts = store.verdicts(streamIds);
      soakResults = store.soakResults(streamIds, streamById, { includeLegacy: true });
      if (channel) {
        key = reorderChannelKey(config().DISPATCHARR_URL, channel.uuid || `id:${channel.id}`);
        const now = Date.now();
        intentional = store.attentionHolds(now);
        holdingScreens = store
          .recentHoldingScreens(now - SOAK_CONTENT_EXPIRY_MS, body.channelId)
          .get(body.channelId);
      }
    } catch {
      // Cache unavailable is not fatal; the editor just shows nothing known.
    } finally {
      store?.close();
    }
    const providerNames = new Map(snap.providers.map((p) => [p.id, p.name]));
    const groupNames = new Map(snap.groups.map((g) => [g.id, g.name]));
    // The floor this channel is ranked under (a rules-file override wins over
    // the env knob), so `lastLowBitrate` agrees with the check rather than
    // quoting a threshold of its own.
    const { weights } = resolveOrdering(
      ordering(),
      providerNames,
      config().PODIUM_MIN_BITRATE_KBPS,
    );

    const describe = (id: number, step: number | null) => {
      const stream = streamById.get(id);
      if (!stream) return null;
      const norm = m.normalize(stream.name);
      return {
        id,
        raw: stream.name,
        normalized: norm.name,
        prefixes: norm.prefixes,
        quality: norm.quality,
        provider: providerNames.get(stream.providerId) ?? String(stream.providerId),
        providerGroup:
          stream.groupId == null
            ? null
            : (groupNames.get(stream.groupId) ?? String(stream.groupId)),
        step,
        assigned: assigned.has(id),
        matched: matchedIds.has(id),
        currentRank: currentOrder.get(id) ?? null,
        joinPrebufferSeconds: stream.is_stale ? null : (stream.joinPrebufferSeconds ?? null),
        // The channel's radio classification participates, exactly as a pass
        // would resolve it -- see `channelIsAudioOnly`.
        ...lastProbeFields(verdicts.get(id), weights, channelIsAudioOnly(groupPolicy, channel)),
        lastSoak: soakResults.get(id) ?? null,
        audioOnly: channelIsAudioOnly(groupPolicy, channel),
        intentionalLoop: Boolean(key && intentional.has(`${key}:${intentionalLoopKey(stream)}`)),
        contentOrdering: contentOrdering && assigned.has(id),
        holdingScreenAt: holdingScreens?.get(id),
      };
    };

    const matched = hits
      .map(([id, step]) => describe(id, step))
      .filter((stream) => stream !== null)
      .slice(0, 300);
    const sharedStreams: SharedStreamClaim[] = [];
    let savedOwners: Awaited<ReturnType<typeof claims>>['claimedByStream'] | undefined;
    if (matched.length > 0) {
      const { claimedByStream } = await claims(snap);
      savedOwners = claimedByStream;
      for (const stream of matched) {
        const others = claimedByStream.get(stream.id)?.filter(({ id }) => id !== body.channelId);
        if (!others?.length) continue;
        sharedStreams.push({
          id: stream.id,
          name: stream.raw,
          provider: stream.provider,
          providerGroup: stream.providerGroup,
          owners: [
            { id: body.channelId, name: channel?.name || rule.name, term: terms.get(stream.id) },
            ...others,
          ],
        });
      }
    }
    // Suggestions are scoped to what each alias actually reaches, before its
    // own provider/group restrictions. Never offer the whole provider catalogue.
    const unscopedRule: ChannelRule = {
      ...rule,
      providers: null,
      groupFilter: {},
      aliasGroupFilters: {},
      containsGroupFilters: {},
      aliasProviders: {},
      aliasProviderGroupFilters: {},
      exclude: [],
    };
    const groupCounts = new Map<string, number>();
    for (const [streamId] of m.match(unscopedRule, { ...idx, excludedGroups: new Set<number>() })) {
      const stream = streamById.get(streamId);
      if (!stream) continue;
      const name =
        stream.groupId == null
          ? '(ungrouped)'
          : (groupNames.get(stream.groupId) ?? String(stream.groupId));
      groupCounts.set(name, (groupCounts.get(name) ?? 0) + 1);
    }
    const aliasSources = Object.fromEntries(
      rule.aliases.map((alias) => {
        const unscoped: ChannelRule = {
          ...rule,
          aliases: [alias],
          contains: [],
          patterns: [],
          providers: null,
          groupFilter: {},
          aliasGroupFilters: {},
          aliasProviders: {},
          aliasProviderGroupFilters: {},
          exclude: [],
        };
        const providers = new Map<
          number,
          { id: number; name: string; groups: Map<string, number> }
        >();
        for (const [streamId] of m.match(unscoped, { ...idx, excludedGroups: new Set<number>() })) {
          const stream = streamById.get(streamId);
          if (!stream) continue;
          const row = providers.get(stream.providerId) ?? {
            id: stream.providerId,
            name: providerNames.get(stream.providerId) ?? String(stream.providerId),
            groups: new Map<string, number>(),
          };
          const group =
            stream.groupId == null
              ? '(ungrouped)'
              : (groupNames.get(stream.groupId) ?? String(stream.groupId));
          row.groups.set(group, (row.groups.get(group) ?? 0) + 1);
          providers.set(stream.providerId, row);
        }
        return [
          alias,
          [...providers.values()].map((provider) => ({
            id: provider.id,
            name: provider.name,
            groups: [...provider.groups].map(([name, count]) => ({ name, count })),
          })),
        ];
      }),
    );
    // Assigned in Dispatcharr but not claimed by this rule -- either the rule
    // regressed, or somebody assigned it by hand.
    const orphaned = [...assigned]
      .filter((id) => !matchedIds.has(id))
      .map((id) => describe(id, null))
      .filter(Boolean);

    return NextResponse.json({
      total: hits.length,
      matched,
      sharedStreamCount: sharedStreams.length,
      sharedStreams: withSharedClaimAcknowledgments(snap, sharedStreams.slice(0, 20), savedOwners),
      aliasSources,
      groupCounts: Object.fromEntries(groupCounts),
      orphaned,
      assignedCount: assigned.size,
      newlyMatched: hits.filter(([id]) => !assigned.has(id)).length,
      // The order Dispatcharr serves today, so a change can be judged against
      // what viewers currently get rather than against nothing.
      currentOrder: (channel?.streams ?? []).map((id) => describe(id, null)).filter(Boolean),
    });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}
