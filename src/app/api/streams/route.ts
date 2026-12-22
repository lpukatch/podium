import { NextResponse } from 'next/server';
import { compileContainsNeedle } from '@/lib/contains-needle';
import { responseErrorText } from '@/lib/error-text';
import { parseAlias } from '@/lib/matcher';
import { catalogueSearchHaystack, leadingWord, matchKey, streamSearchKey } from '@/lib/normalize';
import { formatQualifiedRule } from '@/lib/qualified-rule';
import { withSharedClaimAcknowledgments } from '@/lib/server/shared-claim-acknowledgments';
import { claims, index, matcher, snapshot } from '@/lib/server/state';
import type { SharedStreamClaim } from '@/lib/shared-claims';
import { wholeNumber } from '@/lib/whole-number';

export const dynamic = 'force-dynamic';

/**
 * Search the whole provider stream catalogue.
 *
 * Writing an alias blind against 22,000 stream names is guesswork. This is the
 * "what is actually out there" view: type NBC, see every NBC stream across
 * every provider, and lift the normalised name straight into an alias.
 *
 * Results are grouped by normalised name, because that is the unit an alias
 * actually matches -- twelve providers carrying "NBC 4 WRC" are one decision,
 * not twelve rows to read.
 *
 * `?limit=<n>` sets the maximum number of groups to return. Use decimal
 * digits only, from 0 through `Number.MAX_SAFE_INTEGER`. The route caps
 * valid limits at 200 and uses 60 if the limit is missing or invalid.
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const query = (url.searchParams.get('q') ?? '').trim();
    const requestedLimit = wholeNumber(url.searchParams.get('limit') ?? '');
    const limit = requestedLimit === null ? 60 : Math.min(requestedLimit, 200);
    if (query.length < 2) {
      return NextResponse.json({ query, groups: [], total: 0, truncated: false });
    }

    const snap = await snapshot();
    const idx = await index();
    const m = matcher();
    const providerNames = new Map(snap.providers.map((p) => [p.id, p.name]));
    const groupNames = new Map((snap.groups ?? []).map((g) => [g.id, g.name]));
    const claimedByStream = (await claims(snap)).claimedByStream;

    const needle = streamSearchKey(query);
    // ASCII queries can still match across other scripts (e.g. sportsnetwork
    // finds Sports 新闻 Network). Never drop significant text from the query.
    const asciiQuery = /^[a-z0-9+]+$/.test(needle);
    const loose = query.toLowerCase();
    // Keep literal search results, but don't suggest a rule whose text would
    // be changed by parsing a leading @ qualifier or a trailing ~ tag.
    const containsMatcher = parseAlias(query).text === query ? compileContainsNeedle(loose) : null;

    interface Bucket {
      normalized: string;
      providers: Set<string>;
      samples: string[];
      count: number;
      claimedBy: string | null;
      claimedByChannelIds: Set<number>;
      sharedStreamCount: number;
      sharedStreams: SharedStreamClaim[];
      /** Distinct leading segments this name appears under, and how often. */
      prefixes: Map<string, number>;
      isFast: boolean;
      /** At least one normalized spelling has the query as a proper part of its name. */
      containsFragment: boolean;
      /**
       * Sections of streams whose normalized names match the literal needle.
       * A section is the first word of the stream's leading
       * segment, or of the name itself when the provider did not punctuate one.
       *
       * That is what an `@` qualifier matches, and it is the difference between
       * a usable suggestion and a useless one for names like "NFL WASHINGTON
       * COMMANDERS", which carry a section but no segment for it to live in.
       */
      sections: Map<string, number>;
    }
    const buckets = new Map<string, Bucket>();

    for (const stream of snap.streams) {
      const norm = idx.normalized.get(stream.id) ?? m.normalize(stream.name);
      if (!norm.name) continue;
      const foldedMatch =
        needle.length > 0 && catalogueSearchHaystack(norm, asciiQuery).includes(needle);
      // Raw substrings still find prefixes and punctuation-only queries.
      if (!foldedMatch && !stream.name.toLowerCase().includes(loose)) continue;

      // Group by the configured alias key, regardless of how search matched.
      const key = m.key(norm.name) || norm.name;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          normalized: norm.name,
          providers: new Set(),
          samples: [],
          count: 0,
          claimedBy: null,
          claimedByChannelIds: new Set(),
          sharedStreamCount: 0,
          sharedStreams: [],
          prefixes: new Map(),
          sections: new Map(),
          isFast: false,
          containsFragment: false,
        };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      bucket.isFast = bucket.isFast || Boolean(norm.isFast);
      const provider = providerNames.get(stream.providerId) ?? String(stream.providerId);
      bucket.providers.add(provider);
      if (bucket.samples.length < 3) bucket.samples.push(stream.name);
      const owners = claimedByStream.get(stream.id) ?? [];
      bucket.claimedBy ??= owners[0]?.name ?? null;
      for (const owner of owners) {
        bucket.claimedByChannelIds.add(owner.id);
      }
      if (owners.length > 1) {
        bucket.sharedStreamCount += 1;
        if (bucket.sharedStreams.length < 5) {
          bucket.sharedStreams.push({
            id: stream.id,
            name: stream.name,
            provider,
            providerGroup:
              stream.groupId == null
                ? null
                : (groupNames.get(stream.groupId) ?? String(stream.groupId)),
            owners,
          });
        }
      }
      for (const prefix of norm.prefixes) {
        bucket.prefixes.set(prefix, (bucket.prefixes.get(prefix) ?? 0) + 1);
      }
      // An alias key can group spellings with different literal contains matches,
      // so test each one. A whole-name match can use a plain alias, so only a
      // partial match sets containsFragment.
      const name = norm.name.toLowerCase();
      if (containsMatcher?.test(name)) {
        if (name !== loose) bucket.containsFragment = true;
        const section = leadingWord(norm.prefixes[0] ?? norm.name);
        if (section) bucket.sections.set(section, (bucket.sections.get(section) ?? 0) + 1);
      }
    }

    const all = [...buckets.values()].sort(
      (a, b) => b.count - a.count || a.normalized.localeCompare(b.normalized),
    );
    const visible = all.slice(0, limit);
    const annotated = new Map(
      withSharedClaimAcknowledgments(
        snap,
        visible.flatMap((bucket) => bucket.sharedStreams),
      ).map((stream) => [stream.id, stream]),
    );

    return NextResponse.json({
      query,
      total: all.length,
      truncated: all.length > limit,
      groups: visible.map((b) => ({
        normalized: b.normalized,
        count: b.count,
        providers: [...b.providers].sort(),
        samples: b.samples,
        claimedBy: b.claimedBy,
        claimedByChannelIds: [...b.claimedByChannelIds],
        sharedStreamCount: b.sharedStreamCount,
        sharedStreams: b.sharedStreams.map((stream) => annotated.get(stream.id) ?? stream),
        // Commonest first: the choice being offered is "which of these feeds
        // do I mean", and the long tail of one-off prefixes is noise.
        prefixes: [...b.prefixes]
          .sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0]))
          .slice(0, 8)
          .map(([name, count]) => ({ name, count })),
        containsFragment: b.containsFragment,
        sections: [...b.sections]
          .filter(([name]) => {
            // Check the exact rule the UI will add. The parser can drop the
            // qualifier (e.g. if it has no alias key) or read it as an operator.
            const spec = parseAlias(formatQualifiedRule(name, query));
            return spec.text === query && spec.require.has(matchKey(name));
          })
          .sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0]))
          .slice(0, 8)
          .map(([name, count]) => ({ name, count })),
        isFast: b.isFast,
      })),
    });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}
