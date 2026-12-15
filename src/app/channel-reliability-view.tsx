'use client';

import { useEffect, useState } from 'react';
import {
  type ChannelReliability,
  type ChannelReliabilityReport,
  matchesReliability,
  RELIABILITY_METRICS,
  RELIABILITY_STATES,
  type ReliabilityFilter,
} from '@/lib/channel-reliability';
import { DEFAULT_CHANNEL_VIEW, writeChannelView } from '@/lib/channel-view';
import { type BarTone, SummaryBar } from './summary-bar';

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
const stateTones: Partial<Record<keyof typeof RELIABILITY_STATES, BarTone>> = {
  healthy: 'good',
  failed: 'bad',
  degraded: 'warn',
};

export function ChannelReliabilityView() {
  const { report, error } = useChannelReliability(true);
  const rows = report?.channels ?? [];
  const eligible = rows.filter(
    ({ state }) =>
      state === 'healthy' || state === 'degraded' || state === 'failed' || state === 'awaiting',
  );
  const primaries = eligible.filter((row) => row.hasPrimary);
  const measuredPrimaries = primaries.filter((row) => row.measuredPrimary);
  const filterHref = (filter: ReliabilityFilter) => {
    const params = new URLSearchParams('tab=all');
    writeChannelView(params, { ...DEFAULT_CHANNEL_VIEW, reliability: filter, showDisabled: true });
    return `?${params}`;
  };
  const metricLink = (
    filter: keyof typeof RELIABILITY_METRICS,
    base: ChannelReliability[],
    basis: string,
  ) => {
    const count = base.filter((row) => matchesReliability(row, filter)).length;
    const total = base.length;
    return (
      <a
        key={filter}
        href={filterHref(filter)}
        className="space-y-2 rounded-lg p-3 hover:bg-[var(--color-accent-soft)] focus-visible:outline-[var(--color-accent)]"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm">
          <span className="font-medium">{RELIABILITY_METRICS[filter]}</span>
          <span className="tabular-nums">
            {count.toLocaleString()} / {total.toLocaleString()}
          </span>
        </div>
        <SummaryBar total={total} segments={[{ count, tone: 'good' }]} />
        <p className="text-xs text-[var(--color-muted)]">{basis}</p>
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
          <section className="rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4">
              <h2 className="font-semibold">Channel states</h2>
              <p className="text-sm text-[var(--color-muted)]">
                {rows.length.toLocaleString()} channels total
              </p>
            </div>
            <ul className="mt-2 grid gap-x-4 sm:grid-cols-2">
              {(Object.keys(RELIABILITY_STATES) as Array<keyof typeof RELIABILITY_STATES>).map(
                (state) => {
                  const count = rows.filter((row) => row.state === state).length;
                  return (
                    <li key={state}>
                      <a
                        href={filterHref(state)}
                        className="block space-y-1 rounded-lg px-2 py-1.5 hover:bg-[var(--color-accent-soft)] focus-visible:outline-[var(--color-accent)]"
                      >
                        <div className="flex justify-between gap-2 text-sm">
                          <span>{RELIABILITY_STATES[state]}</span>
                          <strong className="tabular-nums">{count.toLocaleString()}</strong>
                        </div>
                        <SummaryBar
                          total={rows.length}
                          segments={[{ count, tone: stateTones[state] ?? 'muted' }]}
                        />
                      </a>
                    </li>
                  );
                },
              )}
            </ul>
          </section>
          <section className="rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] p-4">
            <h2 className="font-semibold">Coverage and recent checks</h2>
            <div className="mt-1 grid sm:grid-cols-2 lg:grid-cols-3">
              {metricLink('healthy-primary', primaries, 'Channels with a first choice')}
              {metricLink('multi-provider', eligible, 'Checkable channels')}
              {metricLink('single-feed', eligible, 'Checkable channels')}
              {metricLink('unmeasured', eligible, 'Checkable channels')}
              {metricLink(
                'fresh-primary',
                measuredPrimaries,
                `Last ${hours(report.freshnessMs)} · checked first choices`,
              )}
              {metricLink(
                'long-check',
                primaries,
                `Last ${hours(report.longCheckMaxAgeMs)} · all first choices`,
              )}
            </div>
          </section>
        </>
      )}
    </section>
  );
}
