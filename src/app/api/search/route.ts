import { NextResponse } from 'next/server';
import { streamSearchKey } from '@/lib/normalize';
import { resolveOrdering } from '@/lib/ordering';
import {
  PALETTE_QUERY_LIMIT,
  type PaletteChannel,
  type PaletteResults,
  parsePaletteQuery,
} from '@/lib/palette-search';
import { tierOfHeight } from '@/lib/quality';
import { config, matcher, ordering, type Snapshot, snapshot } from '@/lib/server/state';
import { tooUnstable } from '@/lib/stability';
import { Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

const LIMIT = 12;
const empty: PaletteResults = { channels: [], providers: [], streams: [], truncated: false };

const byName = (a: { name: string; id: number }, b: { name: string; id: number }) =>
  a.name.localeCompare(b.name) || a.id - b.id;

// Stream names don't change when the snapshot replays a new channel order.
// Build the text keys once per crawl rather than normalizing on each keystroke.
const streamIndex = new WeakMap<Snapshot['streams'], ReturnType<typeof indexStreams>>();

function indexStreams(streams: Snapshot['streams']) {
  return streams
    .map(({ id, name, providerId, groupId }) => ({
      id,
      name,
      providerId,
      groupId,
      text: name.toLowerCase(),
      key: streamSearchKey(name),
    }))
    .sort(byName);
}

function readEvidence(ids: number[], providerNames: Map<number, string>, readStability: boolean) {
  const cfg = config();
  const store = new Store(cfg.dbPath);
  try {
    return {
      verdicts: store.verdicts(ids),
      stability: readStability ? store.stabilityRecords() : null,
      maxDrops: readStability
        ? resolveOrdering(ordering(), providerNames, cfg.PODIUM_MIN_BITRATE_KBPS).weights
            .maxDropsPerHour
        : 0,
    };
  } finally {
    store.close();
  }
}

export async function GET(request: Request) {
  const query = (new URL(request.url).searchParams.get('q') ?? '')
    .slice(0, PALETTE_QUERY_LIMIT)
    .trim();
  if (!query) return NextResponse.json(empty);
  const parsed = parsePaletteQuery(query);
  if (parsed.error !== undefined) return NextResponse.json({ ...empty, warning: parsed.error });
  const { terms, providers, groups, states, tiers, backups } = parsed;
  // A single character can be useful for an explicit filter, but is very
  // rarely useful as an unrestricted catalogue search.
  if (query.length < 2) return NextResponse.json(empty);
  try {
    const snap = await snapshot();
    const rules = matcher().rules;
    const providerNames = new Map(snap.providers.map((p) => [p.id, p.name]));
    const groupNames = new Map(snap.groups.map((g) => [g.id, g.name]));
    const groupName = (id: number | null) =>
      id === null ? '' : (groupNames.get(id) ?? String(id));
    const matchesGroup = (name: string) => groups.every((g) => name.toLowerCase().includes(g));
    const matchesProvider = (id: number, name: string) =>
      providers.every((p) => String(id) === p || name.toLowerCase().includes(p));
    const needles = terms.map((text) => ({ text, key: streamSearchKey(text) }));
    const matchesText = (text: string, key: string) =>
      needles.every(
        (needle) => text.includes(needle.text) || (needle.key && key.includes(needle.key)),
      );
    const matchesName = (name: string) => matchesText(name.toLowerCase(), streamSearchKey(name));

    let indexed = streamIndex.get(snap.streams);
    if (!indexed) {
      indexed = indexStreams(snap.streams);
      streamIndex.set(snap.streams, indexed);
    }
    const streamFilters = providers.length > 0 || states.length > 0 || tiers.length > 0;
    const candidates = providers.length
      ? indexed.filter((stream) =>
          matchesProvider(stream.providerId, providerNames.get(stream.providerId) ?? ''),
        )
      : indexed;
    let evidence: ReturnType<typeof readEvidence> | undefined;
    if (states.length || tiers.length) {
      try {
        evidence = readEvidence(
          candidates.map((s) => s.id),
          providerNames,
          states.includes('unstable'),
        );
      } catch {
        return NextResponse.json({ ...empty, warning: 'Cached measurements are unavailable.' });
      }
    }
    if (states.includes('unstable') && !evidence?.maxDrops) {
      return NextResponse.json({ ...empty, warning: 'The ranking drop-rate limit is disabled.' });
    }
    const eligible = new Set<number>();
    const streamGroups = new Set<number>();
    for (const stream of candidates) {
      const verdict = evidence?.verdicts.get(stream.id);
      if (
        !states.every((status) => {
          if (status === 'dead') return verdict?.alive === false;
          if (status === 'unmeasured') return verdict === undefined;
          return tooUnstable(evidence?.stability?.get(stream.id), evidence?.maxDrops ?? 0);
        })
      )
        continue;
      if (
        tiers.length &&
        (!verdict?.alive || !tiers.every((tier) => tierOfHeight(verdict.result.height) === tier))
      )
        continue;
      eligible.add(stream.id);
      if (groups.length && matchesGroup(groupName(stream.groupId))) streamGroups.add(stream.id);
    }

    const channels: PaletteChannel[] = [];
    const carriers = new Map<number, PaletteChannel[]>();
    for (const channel of [...snap.channels].sort(byName)) {
      const group = groupName(channel.groupId);
      const inGroup = matchesGroup(group);
      const assignments = new Set(channel.streams);
      const backupCount = Math.max(0, assignments.size - 1);
      if (!backups.every((count) => count === backupCount)) continue;
      const row = {
        id: channel.id,
        name: channel.name,
        groupId: channel.groupId,
        group,
        backups: backupCount,
      };
      let hasMatchingStream = false;
      for (const id of assignments) {
        if (!eligible.has(id) || (!inGroup && !streamGroups.has(id))) continue;
        hasMatchingStream = true;
        const rows = carriers.get(id);
        if (rows) rows.push(row);
        else carriers.set(id, [row]);
      }
      if ((streamFilters || !inGroup) && !hasMatchingStream) continue;
      if (matchesName(row.name)) channels.push(row);
      else {
        const alias = rules.get(row.id)?.aliases.find(matchesName);
        if (alias) channels.push({ ...row, alias });
      }
    }

    const streams: PaletteResults['streams'] = [];
    let streamCount = 0;
    for (const stream of candidates) {
      if (!eligible.has(stream.id) || !matchesText(stream.text, stream.key)) continue;
      const owners = carriers.get(stream.id) ?? [];
      if (backups.length && !owners.length) continue;
      if (groups.length && !owners.length && !streamGroups.has(stream.id)) continue;
      streamCount += 1;
      if (streams.length === LIMIT) continue;
      streams.push({
        id: stream.id,
        name: stream.name,
        provider: providerNames.get(stream.providerId) ?? String(stream.providerId),
        group: groupName(stream.groupId),
        channels: owners.slice(0, LIMIT),
        channelCount: owners.length,
      });
    }
    const matchingProviders =
      streamFilters || groups.length || backups.length
        ? []
        : snap.providers.filter((provider) => matchesName(provider.name)).sort(byName);
    return NextResponse.json({
      channels: channels.slice(0, LIMIT),
      providers: matchingProviders.slice(0, LIMIT).map(({ id, name }) => ({ id, name })),
      streams,
      truncated: channels.length > LIMIT || matchingProviders.length > LIMIT || streamCount > LIMIT,
    } satisfies PaletteResults);
  } catch {
    return NextResponse.json({ error: 'Could not search the catalogue.' }, { status: 503 });
  }
}
