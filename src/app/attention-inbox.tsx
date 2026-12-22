'use client';

import { ChevronDown } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import {
  ATTENTION_GROUPS,
  ATTENTION_KINDS,
  type AttentionFinding,
  type AttentionGroup,
  type AttentionKind,
  groupAttentionFindings,
} from '@/lib/attention';
import {
  CONTENT_ORDERING_NOTE,
  CONTENT_QUEUE_NOTE,
  CONTENT_RANKING_NOTE,
} from '@/lib/content-display';
import { ContentActions, Time, useContentClock } from './content-health';

const button =
  'min-h-11 rounded-lg border border-[var(--color-line)] px-3 py-2 text-sm hover:border-[var(--color-accent)] disabled:opacity-50';
const field =
  'min-h-11 w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-2 text-base';
const pageSize = 20;
const filterLabels: Partial<Record<AttentionKind, string>> = {
  stall: 'Playback stalls',
  loop: 'Loops',
  freeze: 'Freezes',
  'holding-screen': 'Holding screens',
};

function FindingCard({
  title,
  label,
  channels,
  children,
}: {
  title: string;
  label: string;
  channels?: string;
  children: ReactNode;
}) {
  return (
    <li className="rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)]">
      <details className="group">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-3 py-3 hover:bg-[var(--color-canvas)] sm:px-4 [&::-webkit-details-marker]:hidden">
          <span className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
            <span className="block font-semibold">{title}</span>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
              <span className="rounded-md border border-[var(--color-line)] bg-[var(--color-canvas)] px-2 py-0.5 font-medium">
                {label}
              </span>
              {channels && <span className="text-[var(--color-muted)]">{channels}</span>}
            </span>
          </span>
          <ChevronDown
            className="size-5 shrink-0 text-[var(--color-muted)] group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <div className="space-y-4 border-t border-[var(--color-line)] p-3 text-sm [overflow-wrap:anywhere] sm:p-4">
          {children}
        </div>
      </details>
    </li>
  );
}

export function AttentionInbox({
  revision,
  kinds,
  onOpenChannel,
  onOpenRanking,
}: {
  revision: number;
  kinds?: ReadonlySet<AttentionKind>;
  onOpenChannel?: (channelId: number, groupId: number | null, action?: 'check') => void;
  onOpenRanking?: () => void;
}) {
  const [findings, setFindings] = useState<AttentionFinding[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [guideUnavailable, setGuideUnavailable] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [limits, setLimits] = useState<Partial<Record<AttentionGroup, number>>>({});
  const [updates, setUpdates] = useState(0);
  const now = useContentClock();
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/attention', { signal: controller.signal });
        const body = (await response.json()) as {
          findings?: AttentionFinding[];
          guideUnavailable?: boolean;
        };
        if (!response.ok || !body.findings) throw new Error('Cannot read attention findings');
        setFindings(body.findings);
        setGuideUnavailable(Boolean(body.guideUnavailable));
        setUnavailable(false);
      } catch {
        if (!controller.signal.aborted) setUnavailable(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [revision, updates]);

  const update = async (
    finding: AttentionFinding,
    action: 'snooze' | 'suppress' | 'restore' | 'soak' | 'remove-loop-exemption',
  ) => {
    setBusy(true);
    setMessage('');
    try {
      const soak = action === 'soak';
      const response = await fetch(soak ? '/api/soak' : '/api/attention', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          soak
            ? { scope: 'channels', id: [finding.channelId] }
            : {
                channelId: finding.channelId,
                kind: finding.kind,
                action,
                streamId: finding.content?.streamId,
              },
        ),
      });
      const body = (await response.json()) as { queued?: number; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Cannot update this finding');
      if (soak) setMessage(`Queued ${body.queued ?? 0} streams for a soak.`);
      else setUpdates((value) => value + 1);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Cannot update this finding');
    } finally {
      setBusy(false);
    }
  };

  const active = findings.filter(
    (finding) =>
      (!kinds || kinds.has(finding.kind)) &&
      Boolean(finding.hidden) === hidden &&
      (!finding.content || finding.content.expiresAt > now),
  );
  const search = query.trim().toLowerCase();
  const grouped = groupAttentionFindings(active).filter((entries) =>
    entries.some(
      (entry) =>
        (!kind || entry.kind === kind) &&
        (!search ||
          entry.channel.toLowerCase().includes(search) ||
          entry.content?.stream.toLowerCase().includes(search)),
    ),
  );
  const affected = new Set(grouped.flatMap((entries) => entries.map((entry) => entry.channelId)))
    .size;

  return (
    <section
      className="mt-4 space-y-4"
      aria-label={kinds ? 'Playback findings' : 'Attention findings'}
      aria-busy={loading}
    >
      <div className="space-y-3">
        {kinds && (
          <div className="grid gap-3 text-sm sm:grid-cols-[minmax(0,24rem)_12rem]">
            <label className="grid gap-1">
              <span className="font-medium">Search findings</span>
              <input
                className={field}
                type="search"
                placeholder="Channel or stream name"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setLimits({});
                }}
              />
            </label>
            <label className="grid gap-1">
              <span className="font-medium">Finding type</span>
              <select
                className={field}
                value={kind}
                onChange={(event) => {
                  setKind(event.target.value);
                  setLimits({});
                }}
              >
                <option value="">All types</option>
                {[...kinds].map((value) => (
                  <option key={value} value={value}>
                    {filterLabels[value] ?? ATTENTION_KINDS[value]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={button}
            onClick={() => {
              setHidden(!hidden);
              setLimits({});
            }}
          >
            {hidden ? 'Show active findings' : 'Show hidden findings'}
          </button>
          <button type="button" className={button} onClick={() => setUpdates((value) => value + 1)}>
            Refresh findings
          </button>
        </div>
        {!loading && !unavailable && (
          <p aria-live="polite" className="text-sm text-[var(--color-muted)]">
            {grouped.length} {hidden ? 'hidden' : 'active'}{' '}
            {grouped.length === 1 ? 'finding' : 'findings'} across {affected}{' '}
            {affected === 1 ? 'channel' : 'channels'}.
          </p>
        )}
        {!hidden && !unavailable && grouped.some(([finding]) => finding?.content) && (
          <details className="text-sm text-[var(--color-muted)]">
            <summary className="w-fit cursor-pointer">How rechecks work</summary>
            <p className="mt-1 max-w-prose">{CONTENT_QUEUE_NOTE}</p>
          </details>
        )}
      </div>
      {loading && <p className="text-sm">Reading findings…</p>}
      {unavailable && <p role="alert">Cannot read attention findings.</p>}
      {guideUnavailable && <p className="text-sm">Programme guide data is unavailable.</p>}
      <p role="status" className={message ? undefined : 'sr-only'}>
        {message}
      </p>
      {!loading && !unavailable && kinds && grouped.length === 0 && (
        <p className="rounded-xl border border-[var(--color-line)] p-4 text-sm">
          {search || kind
            ? 'No findings match your filters.'
            : `No ${hidden ? 'hidden' : 'active'} findings.`}
        </p>
      )}
      {!loading &&
        !unavailable &&
        Object.entries(ATTENTION_GROUPS).map(([group, title]) => {
          const items = grouped.filter(([finding]) => finding?.group === group);
          if (kinds && items.length === 0) return null;
          const groupKey = group as AttentionGroup;
          const limit = limits[groupKey] ?? pageSize;
          return (
            <div key={group} className="space-y-3 border-t border-[var(--color-line)] pt-4">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <h3 className="font-semibold">{title}</h3>
                <p className="text-sm tabular-nums text-[var(--color-muted)]">
                  {items.length > limit
                    ? `Showing ${limit} of ${items.length}`
                    : `${items.length} ${items.length === 1 ? 'finding' : 'findings'}`}
                </p>
              </div>
              {items.length === 0 && <p className="text-sm">No findings.</p>}
              <ul className="grid gap-3">
                {items.slice(0, limit).map((entries) => {
                  const finding = entries[0]!;
                  const content = finding.content;
                  if (content) {
                    return (
                      <FindingCard
                        key={`${hidden}:${content.streamId}:${content.kind}`}
                        title={content.stream}
                        label={content.label}
                        channels={
                          entries.length === 1 ? finding.channel : `${entries.length} channels`
                        }
                      >
                        <p>{content.evidence}.</p>
                        <dl className="grid gap-2 text-[var(--color-muted)] sm:flex sm:flex-wrap sm:gap-x-6">
                          <div>
                            <dt className="font-medium">Observed</dt>
                            <dd>
                              <Time value={content.observedAt} />
                            </dd>
                          </div>
                          <div>
                            <dt className="font-medium">Expires</dt>
                            <dd>
                              <Time value={content.expiresAt} />
                            </dd>
                          </div>
                          {content.retryAt !== undefined && (
                            <div>
                              <dt className="font-medium">Eligible for automatic recheck</dt>
                              <dd>
                                <Time value={content.retryAt} />
                              </dd>
                            </div>
                          )}
                        </dl>
                        <ul className="space-y-3">
                          {entries.map((entry) => (
                            <li
                              key={entry.channelId}
                              className="space-y-2 border-t border-[var(--color-line)] pt-3"
                            >
                              <p>
                                <strong>{entry.channel}</strong>
                                {entry.content?.primary
                                  ? entry.content.usableAlternative
                                    ? ' · First in Dispatcharr; usable alternative available'
                                    : ' · First in Dispatcharr; no known usable alternative'
                                  : ' · Backup in Dispatcharr'}
                                {entry.content?.intentional && ' · Intentional loop exempt'}
                              </p>
                              <p className="text-[var(--color-muted)]">
                                {entry.contentOrdering
                                  ? CONTENT_ORDERING_NOTE
                                  : CONTENT_RANKING_NOTE}
                              </p>
                              <div className="flex flex-wrap gap-2">
                                {onOpenChannel && (
                                  <button
                                    type="button"
                                    className={button}
                                    onClick={() =>
                                      onOpenChannel(entry.channelId, entry.groupId, 'check')
                                    }
                                  >
                                    Open channel check and order explanation
                                  </button>
                                )}
                                {hidden && (
                                  <button
                                    type="button"
                                    className={button}
                                    disabled={busy}
                                    onClick={() =>
                                      void update(
                                        entry,
                                        entry.content?.intentional
                                          ? 'remove-loop-exemption'
                                          : 'restore',
                                      )
                                    }
                                  >
                                    {entry.content?.intentional
                                      ? 'Remove exemption'
                                      : 'Restore finding'}
                                  </button>
                                )}
                              </div>
                              {!hidden && (
                                <ContentActions
                                  channelId={entry.channelId}
                                  streamId={content.streamId}
                                  name={`${content.stream} on ${entry.channel}`}
                                  canExempt={content.kind === 'loop'}
                                  intentional={false}
                                  onChanged={() => setUpdates((value) => value + 1)}
                                  onMessage={setMessage}
                                />
                              )}
                            </li>
                          ))}
                        </ul>
                        {onOpenRanking && (
                          <button type="button" className={button} onClick={onOpenRanking}>
                            Open ranking preview
                          </button>
                        )}
                      </FindingCard>
                    );
                  }
                  return (
                    <FindingCard
                      key={`${hidden}:${finding.channelId}:${finding.kind}`}
                      title={finding.channel}
                      label={ATTENTION_KINDS[finding.kind]}
                    >
                      <p>{finding.evidence}</p>
                      <div className="flex flex-wrap gap-2">
                        {onOpenChannel && (
                          <button
                            type="button"
                            className={button}
                            onClick={() => onOpenChannel(finding.channelId, finding.groupId)}
                          >
                            Check channel or edit rules
                          </button>
                        )}
                        {hidden ? (
                          <button
                            type="button"
                            className={button}
                            disabled={busy}
                            onClick={() => void update(finding, 'restore')}
                          >
                            Restore finding
                          </button>
                        ) : (
                          <>
                            {finding.group === 'recommendations' && onOpenRanking && (
                              <button type="button" className={button} onClick={onOpenRanking}>
                                Open ranking preview
                              </button>
                            )}
                            {finding.group === 'reliability' && (
                              <button
                                type="button"
                                className={button}
                                disabled={busy}
                                onClick={() => void update(finding, 'soak')}
                              >
                                Queue soak
                              </button>
                            )}
                            {finding.nextEventAt && (
                              <button
                                type="button"
                                className={button}
                                disabled={busy}
                                onClick={() => void update(finding, 'snooze')}
                              >
                                Snooze until next event
                              </button>
                            )}
                            <button
                              type="button"
                              className={button}
                              disabled={busy}
                              onClick={() => void update(finding, 'suppress')}
                            >
                              Suppress this finding
                            </button>
                          </>
                        )}
                      </div>
                    </FindingCard>
                  );
                })}
              </ul>
              {items.length > limit && (
                <button
                  type="button"
                  className={button}
                  onClick={() => setLimits({ ...limits, [groupKey]: limit + pageSize })}
                >
                  Show {Math.min(pageSize, items.length - limit)} more {title.toLowerCase()}{' '}
                  findings
                </button>
              )}
            </div>
          );
        })}
    </section>
  );
}
