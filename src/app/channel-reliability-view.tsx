'use client';

import { useEffect, useState } from 'react';
import {
  type ChannelReliabilityReport,
  matchesReliability,
  RELIABILITY_METRICS,
  RELIABILITY_STATES,
  type ReliabilityFilter,
} from '@/lib/channel-reliability';
import { DEFAULT_CHANNEL_VIEW, writeChannelView } from '@/lib/channel-view';

export function useChannelReliability(active: boolean) {
  const [report, setReport] = useState<ChannelReliabilityReport | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const response = await fetch('/api/channel-reliability', { signal: controller.signal });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || 'Channel reliability is unavailable.');
        if (!controller.signal.aborted) {
          setReport(body);
          setError('');
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setReport(null);
          setError(cause instanceof Error ? cause.message : 'Channel reliability is unavailable.');
        }
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void load(), 30_000);
      }
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active]);
  return { report, error };
}

const hours = (ms: number) => `${Math.round(ms / 3_600_000)}h`;

export function ChannelReliabilityView() {
  const { report, error } = useChannelReliability(true);
  const rows = report?.channels ?? [];
  const eligible = rows.filter(
    ({ state }) =>
      state === 'healthy' || state === 'degraded' || state === 'failed' || state === 'awaiting',
  );
  const primaries = eligible.filter((row) => row.hasPrimary).length;
  const measuredPrimaries = eligible.filter((row) => row.measuredPrimary).length;
  const countLink = (
    filter: ReliabilityFilter,
    label: string,
    total: number,
    description: string,
  ) => {
    const params = new URLSearchParams('tab=all');
    writeChannelView(params, { ...DEFAULT_CHANNEL_VIEW, reliability: filter, showDisabled: true });
    const count = rows.filter((row) => matchesReliability(row, filter)).length;
    return (
      <a
        key={filter}
        href={`?${params}`}
        className="rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] p-4 hover:border-[var(--color-accent)]"
      >
        <span className="block text-sm font-medium">{label}</span>
        <span className="block text-lg font-semibold tabular-nums">
          {count.toLocaleString()} / {total.toLocaleString()}
        </span>
        <span className="block text-xs text-[var(--color-muted)]">{description}</span>
      </a>
    );
  };
  return (
    <section className="space-y-4 p-5 pb-0">
      <h1 className="text-xl font-semibold tracking-tight">Channel reliability</h1>
      {!report ? (
        <p role="status" className="text-sm text-[var(--color-muted)]">
          {error || 'Loading channel reliability…'}
        </p>
      ) : rows.length === 0 ? (
        <p role="status" className="text-sm text-[var(--color-muted)]">
          No channels in the saved channel list.
        </p>
      ) : (
        <>
          <p className="text-sm text-[var(--color-muted)]">
            Channel list last loaded on {new Date(report.catalogueFetchedAt).toLocaleString()}.
            {report.verdictCatalogueAt === null && ' No saved record of stream assignments yet.'}
          </p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {countLink(
              'healthy-primary',
              RELIABILITY_METRICS['healthy-primary'],
              primaries,
              'Of channels with a first-choice stream',
            )}
            {countLink(
              'multi-provider',
              RELIABILITY_METRICS['multi-provider'],
              eligible.length,
              'Of channels Podium can check',
            )}
            {countLink(
              'single-feed',
              RELIABILITY_METRICS['single-feed'],
              eligible.length,
              'Of channels Podium can check',
            )}
            {countLink(
              'unmeasured',
              RELIABILITY_METRICS.unmeasured,
              eligible.length,
              'Of channels Podium can check',
            )}
            {countLink(
              'fresh-primary',
              RELIABILITY_METRICS['fresh-primary'],
              measuredPrimaries,
              `Last ${hours(report.freshnessMs)} · of first-choice streams with a check result`,
            )}
            {countLink(
              'long-check',
              RELIABILITY_METRICS['long-check'],
              primaries,
              `Last ${hours(report.longCheckMaxAgeMs)} · of all first-choice streams`,
            )}
          </div>
          <h2 className="font-semibold">Channel states</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {Object.entries(RELIABILITY_STATES).map(([filter, label]) =>
              countLink(
                filter as keyof typeof RELIABILITY_STATES,
                label,
                rows.length,
                'Of all channels in the saved list',
              ),
            )}
          </div>
        </>
      )}
    </section>
  );
}
