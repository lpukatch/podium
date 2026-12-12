'use client';

import { useEffect, useState } from 'react';

interface Hit {
  normalized: string;
  count: number;
  providers: string[];
  samples: string[];
  claimedBy: string | null;
  claimedByChannelIds: number[];
  prefixes: Array<{ name: string; count: number }>;
  sections: Array<{ name: string; count: number }>;
  isFast?: boolean;
}

interface SearchResponse {
  groups: Hit[];
  total: number;
  truncated: boolean;
}

type SearchResult =
  | { status: 'pending' }
  | { status: 'success'; data: SearchResponse }
  | { status: 'error' };

/**
 * Quote a prefix that would not survive being read back as one token.
 *
 * "US East" has to come back as one segment, not as `@US` plus a stray "East"
 * in the alias name.
 */
function qualifier(prefix: string): string {
  return /\s/.test(prefix) ? `@"${prefix}"` : `@${prefix}`;
}

/**
 * Whether the search term is a word *inside* this name rather than the name.
 *
 * "Commanders" against "NFL WASHINGTON COMMANDERS" is the case an alias cannot
 * express: the alias layer matches whole normalised names, so the broadcaster,
 * call sign and city wrapped around the team make every name its own alias.
 * `contains` is the layer for it, and the section chips scope it so the term
 * does not also drag in the radio feed and three rugby fixtures.
 */
function isFragment(query: string, normalized: string): boolean {
  const needle = query.trim().toLowerCase();
  const words = normalized.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  return words.length > needle.split(/\s+/).length && words.includes(needle);
}

const btn =
  'rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-2 text-[15px] hover:border-[var(--color-accent)] disabled:opacity-50';
const pill = 'inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap';

/**
 * Browse the provider catalogue while writing aliases.
 *
 * Results are grouped by normalised name because that is the unit an alias
 * matches: twelve providers carrying "NBC 4 WRC" is one decision, not twelve
 * rows. "Claimed by" matters just as much as the name -- adding an alias that
 * another channel already owns is how you quietly steal its streams.
 */
export function StreamSearch({
  channelId,
  onAdd,
  onAddContains,
}: {
  channelId: number;
  onAdd: (name: string) => void;
  onAddContains?: (needle: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResult>({ status: 'pending' });
  const [attempt, setAttempt] = useState(0);
  // Which result has its narrowing chips open. One at a time: open on every
  // row, they were twenty pills a result with nothing saying what they did.
  const [narrowing, setNarrowing] = useState<string | null>(null);
  const term = query.trim();
  const busy = term.length >= 2 && result.status === 'pending';
  const data = result.status === 'success' ? result.data : null;
  const hits = data?.groups ?? [];
  const total = data?.total ?? 0;

  useEffect(() => {
    if (term.length < 2) return;
    const controller = new AbortController();
    const { signal } = controller;
    const search = async () => {
      try {
        const response = await fetch(`/api/streams?q=${encodeURIComponent(term)}`, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const searchData: SearchResponse = await response.json();
        if (!signal.aborted) setResult({ status: 'success', data: searchData });
      } catch {
        if (!signal.aborted) setResult({ status: 'error' });
      }
    };
    const timer = setTimeout(() => void search(), 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [term, attempt]);

  return (
    <div className="rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]">
          Find streams
        </h3>
        <span className="text-sm tabular-nums text-[var(--color-muted)]">
          {busy ? 'searching…' : total > 0 ? `${total} distinct names` : ''}
        </span>
      </div>
      <input
        value={query}
        onChange={(e) => {
          const nextQuery = e.target.value;
          setQuery(nextQuery);
          if (nextQuery.trim() !== term) {
            setResult({ status: 'pending' });
            setNarrowing(null);
          }
        }}
        placeholder="Search all provider streams, e.g. NBC"
        className="mt-3 w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 outline-none focus:border-[var(--color-accent)]"
      />
      <p className="mt-2 text-sm text-[var(--color-muted)]">
        Everything the providers carry, grouped by normalised name. Add one as an alias, or check
        whether another channel already claims it.
      </p>

      {hits.length > 0 && (
        <ul className="scroll-shadow mt-3 max-h-[360px] overflow-y-auto">
          {hits.map((h) => {
            const claimedHere = h.claimedByChannelIds.includes(channelId);
            const fragment = Boolean(onAddContains) && isFragment(query, h.normalized);
            const canNarrow = fragment || (!claimedHere && h.prefixes.length > 1);
            const open = narrowing === h.normalized;
            return (
              <li
                key={h.normalized}
                className="flex flex-wrap items-start gap-3 border-b border-[var(--color-line)] py-3 last:border-0"
              >
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">
                    {h.normalized}
                    {h.isFast && (
                      <span
                        className="ml-2 inline-flex items-center rounded border border-[var(--color-line)] px-1.5 py-0.5 text-[11px] font-semibold tracking-wider text-[var(--color-warn)]"
                        title="Stream carries a FAST / 24/7 digital news prefix (e.g. Amazon, Prime, Xumo, Pluto)"
                      >
                        FAST
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-sm text-[var(--color-muted)]">
                    {h.count} stream{h.count === 1 ? '' : 's'} · {h.providers.join(', ')}
                    {h.claimedBy && (
                      <>
                        {' · '}
                        <span className={claimedHere ? '' : 'text-[var(--color-warn)]'}>
                          {claimedHere ? 'claimed by this channel' : `claimed by ${h.claimedBy}`}
                        </span>
                      </>
                    )}
                  </span>
                  <span className="mono mt-1 block truncate text-xs text-[var(--color-muted)]">
                    {h.samples[0]}
                  </span>
                  {/* The term is buried inside this name, so no alias can claim
                    it. Offer the section-scoped `contains` that can, and the
                    bare one only as the last resort it is. */}
                  {canNarrow && (
                    <button
                      type="button"
                      aria-expanded={open}
                      className="mt-1 text-xs text-[var(--color-muted)] underline hover:text-[var(--color-accent)]"
                      onClick={() => setNarrowing(open ? null : h.normalized)}
                    >
                      {open ? '▾' : '▸'} Narrow to a section or region
                    </button>
                  )}
                  {open && onAddContains && fragment && (
                    <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-[var(--color-muted)]">
                        Contains “{query.trim()}”, only in:
                      </span>
                      {h.sections.map((s) => (
                        <button
                          key={s.name}
                          type="button"
                          title={`Add contains "${qualifier(s.name)} ${query.trim()}" — every ${
                            s.name
                          } stream with “${query.trim()}” in the name`}
                          className={`${pill} mono border border-[var(--color-line)] hover:border-[var(--color-accent)]`}
                          onClick={() => onAddContains(`${qualifier(s.name)} ${query.trim()}`)}
                        >
                          {s.name} <span className="text-[var(--color-muted)]">×{s.count}</span>
                        </button>
                      ))}
                      <button
                        type="button"
                        title={`Add contains "${query.trim()}" — every stream with that word, in any section`}
                        className={`${pill} mono border border-dashed border-[var(--color-line)] text-[var(--color-muted)] hover:border-[var(--color-accent)]`}
                        onClick={() => onAddContains(query.trim())}
                      >
                        anywhere
                      </button>
                    </span>
                  )}
                  {/* Only when there is a decision to make. One prefix, or none,
                    means the plain alias already says everything. */}
                  {open && !claimedHere && h.prefixes.length > 1 && (
                    <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span className="text-xs text-[var(--color-muted)]">
                        Alias for one region:
                      </span>
                      {h.prefixes.map((p) => (
                        <button
                          key={p.name}
                          type="button"
                          title={`Add "${qualifier(p.name)} ${h.normalized}" — matches the ${
                            p.name
                          } feed only`}
                          className={`${pill} mono border border-[var(--color-line)] hover:border-[var(--color-accent)]`}
                          onClick={() => onAdd(`${qualifier(p.name)} ${h.normalized}`)}
                        >
                          {p.name} <span className="text-[var(--color-muted)]">×{p.count}</span>
                        </button>
                      ))}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className={`${btn} flex-none px-3 py-1.5 text-sm`}
                  disabled={claimedHere}
                  title={claimedHere ? 'This channel already claims these streams' : undefined}
                  onClick={() => onAdd(h.normalized)}
                >
                  {claimedHere ? 'Already claimed' : '+ alias'}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {data?.truncated && (
        <p className="mt-2 text-sm text-[var(--color-muted)]">
          Showing the most common {hits.length}. Narrow the search to see the rest.
        </p>
      )}
      {result.status === 'error' && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <p role="alert" className="text-[var(--color-warn)]">
            Could not search streams.
          </p>
          <button
            type="button"
            className={btn}
            onClick={() => {
              setResult({ status: 'pending' });
              setAttempt((current) => current + 1);
            }}
          >
            Retry
          </button>
        </div>
      )}
      {data && hits.length === 0 && (
        <p className="mt-3 text-[var(--color-muted)]">
          No streams match “{term}”. <span className={pill}>tip</span> search the bare name, without
          any “USA:” prefix or quality suffix.
        </p>
      )}
    </div>
  );
}
