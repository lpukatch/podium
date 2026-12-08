import { NextResponse } from 'next/server';
import { responseErrorText } from '@/lib/error-text';
import { leadingWord, streamSearchKey } from '@/lib/normalize';
import { claims, index, matcher, snapshot } from '@/lib/server/state';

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
 */
export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const query = (url.searchParams.get('q') ?? '').trim();
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 60), 200);
    if (query.length < 2) {
      return NextResponse.json({ query, groups: [], total: 0, truncated: false });
    }

    const snap = await snapshot();
    const idx = await index();
    const m = matcher();
    const providerNames = new Map(snap.providers.map((p) => [p.id, p.name]));
    const claimedByStream = (await claims(snap)).claimedByStream;

    const unicodeNeedle = streamSearchKey(query);
    // Latin letters that survive folding (like ı and ł) still use the alias
    // key so searches can find names spelled with ASCII letters.
    const needsUnicodeKey = /(?!\p{Script=Latin})[^a-z0-9+]/u.test(unicodeNeedle);
    const needle = needsUnicodeKey ? unicodeNeedle : m.key(query);
    const loose = query.toLowerCase();

    interface Bucket {
      normalized: string;
      providers: Set<string>;
      samples: string[];
      count: number;
      claimedBy: string | null;
      claimedByChannelIds: Set<number>;
      /** Distinct leading segments this name appears under, and how often. */
      prefixes: Map<string, number>;
      isFast: boolean;
      /**
       * The section each stream sits in -- the first word of its leading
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
      const foldedKey = m.key(norm.name);
      // Keep the alias key for grouping. When the query needs the Unicode key,
      // matching on the alias key would silently drop part of the query.
      const foldedMatch =
        needle.length > 0 &&
        (needsUnicodeKey ? streamSearchKey(norm.name) : foldedKey).includes(needle);
      // Raw substrings still find prefixes and punctuation-only queries.
      if (!foldedMatch && !stream.name.toLowerCase().includes(loose)) continue;

      // Keep distinct names separate even when folding removes every character.
      const key = foldedKey || norm.name;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          normalized: norm.name,
          providers: new Set(),
          samples: [],
          count: 0,
          claimedBy: null,
          claimedByChannelIds: new Set(),
          prefixes: new Map(),
          sections: new Map(),
          isFast: false,
        };
        buckets.set(key, bucket);
      }
      bucket.count += 1;
      bucket.isFast = bucket.isFast || Boolean(norm.isFast);
      bucket.providers.add(providerNames.get(stream.providerId) ?? String(stream.providerId));
      if (bucket.samples.length < 3) bucket.samples.push(stream.name);
      const owners = claimedByStream.get(stream.id) ?? [];
      bucket.claimedBy ??= owners[0]?.name ?? null;
      for (const owner of owners) {
        bucket.claimedByChannelIds.add(owner.id);
      }
      for (const prefix of norm.prefixes) {
        bucket.prefixes.set(prefix, (bucket.prefixes.get(prefix) ?? 0) + 1);
      }
      const section = leadingWord(norm.prefixes[0] ?? norm.name);
      if (section) bucket.sections.set(section, (bucket.sections.get(section) ?? 0) + 1);
    }

    const all = [...buckets.values()].sort(
      (a, b) => b.count - a.count || a.normalized.localeCompare(b.normalized),
    );

    return NextResponse.json({
      query,
      total: all.length,
      truncated: all.length > limit,
      groups: all.slice(0, limit).map((b) => ({
        normalized: b.normalized,
        count: b.count,
        providers: [...b.providers].sort(),
        samples: b.samples,
        claimedBy: b.claimedBy,
        claimedByChannelIds: [...b.claimedByChannelIds],
        // Commonest first: the choice being offered is "which of these feeds
        // do I mean", and the long tail of one-off prefixes is noise.
        prefixes: [...b.prefixes]
          .sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0]))
          .slice(0, 8)
          .map(([name, count]) => ({ name, count })),
        sections: [...b.sections]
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
