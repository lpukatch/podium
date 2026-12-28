'use client';

import { useEffect, useState } from 'react';
import type { providerIncidents } from '@/lib/provider-incidents';
import { BarSwatch, type BarTone, SummaryBar } from './summary-bar';

interface Stats {
  worker: 'active' | 'stale' | 'absent' | 'disabled';
  heartbeatAgeSeconds: number | null;
  catalogueWrittenAt: number | null;
  streams: {
    total: number;
    measured: number;
    healthy: number;
    states: { alive: number; dead: number; black: number; low_bitrate: number; unmeasured: number };
  };
  primary: { total: number; healthy: number };
  providers: Array<{ name: string; primary: number; healthy: number }>;
  incidents?: Array<ReturnType<typeof providerIncidents>[number] & { providerName: string }>;
  freshness: { oldestProbeAgeSeconds: number | null; targetSeconds: number; breaching: boolean };
  lastRun: {
    started_at: number;
    finished_at: number | null;
    probed: number;
    dead: number;
    reordered: number;
    error: string | null;
  } | null;
}

const card = 'rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)]';
const incidentRoute = {
  direct_probe: 'Direct probe',
  proxy_probe: 'Dispatcharr probe',
  direct_soak: 'Direct soak',
  proxy_soak: 'Dispatcharr soak',
};
const incidentCause = {
  access_denied: 'HTTP 401 or 403 on this route',
  no_media: 'No playable media; cause unknown',
  transport: 'Connection or network error',
  rate_limited: 'HTTP 429 rate limit on this route',
};
const streamStates = [
  ['alive', 'Live', 'good'],
  ['dead', 'Dead', 'bad'],
  ['black', 'Black screen', 'ink'],
  ['low_bitrate', 'Low bitrate', 'warn'],
  ['unmeasured', 'Not checked', 'soft'],
] as const satisfies ReadonlyArray<[keyof Stats['streams']['states'], string, BarTone]>;
const percent = (value: number, total: number) =>
  total ? `${Math.round((value / total) * 100)}%` : '—';
const duration = (seconds: number) => {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
};

export function StatsView() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch('/api/stats');
        const body = (await response.json()) as Stats & { error?: string; detail?: string };
        if (!response.ok || body.error) throw new Error(body.detail || body.error);
        if (!cancelled) {
          setStats(body);
          setError('');
        }
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  if (error) return <p className="p-5 text-[var(--color-bad)]">Could not load stats: {error}</p>;
  if (!stats) return <p className="p-5 text-[var(--color-muted)]">Loading stream stats…</p>;

  const workerLabel = {
    active: 'Running',
    stale: 'Not responding',
    absent: 'Offline',
    disabled: 'Disabled',
  }[stats.worker];
  const streamSegments = streamStates.map(([state, label, tone]) => ({
    label,
    tone,
    count: stats.streams.states[state],
  }));
  return (
    <div className="space-y-5 p-5">
      <section className={`${card} space-y-3 p-4`}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 className="font-semibold">Stream health</h2>
          {stats.streams.total > 0 && (
            <p className="text-sm text-[var(--color-muted)]">
              {percent(stats.streams.measured, stats.streams.total)} checked
              {stats.streams.measured > 0 && (
                <>
                  {' · '}
                  {percent(stats.streams.healthy, stats.streams.measured)} healthy among checked
                </>
              )}
            </p>
          )}
        </div>
        {stats.streams.total > 0 ? (
          <>
            <SummaryBar total={stats.streams.total} segments={streamSegments} />
            <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm tabular-nums">
              {streamSegments.map(({ label, count, tone }) => (
                <li key={label} className="flex items-center gap-2">
                  <BarSwatch tone={tone} /> {label} <strong>{count.toLocaleString()}</strong>
                  <span className="text-[var(--color-muted)]">
                    ({percent(count, stats.streams.total)})
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="text-sm text-[var(--color-muted)]">No streams in the saved channel list.</p>
        )}
      </section>

      <div className="grid gap-3 sm:grid-cols-3">
        <section className={`${card} p-4`}>
          <p className="text-sm text-[var(--color-muted)]">Healthy first-choice streams</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums">
            {percent(stats.primary.healthy, stats.primary.total)}
          </p>
          <p className="mt-1 text-sm text-[var(--color-muted)]">
            {stats.primary.healthy.toLocaleString()} of {stats.primary.total.toLocaleString()}{' '}
            healthy
          </p>
        </section>
        <section className={`${card} p-4`}>
          <p className="text-sm text-[var(--color-muted)]">Oldest check</p>
          <p
            className={`mt-1 text-3xl font-semibold tabular-nums ${stats.freshness.breaching ? 'text-[var(--color-bad)]' : ''}`}
          >
            {stats.freshness.oldestProbeAgeSeconds === null
              ? '—'
              : duration(stats.freshness.oldestProbeAgeSeconds)}
          </p>
          <p className="mt-1 text-sm text-[var(--color-muted)]">
            {stats.freshness.oldestProbeAgeSeconds === null
              ? 'No checks yet'
              : stats.freshness.breaching
                ? `Past ${duration(stats.freshness.targetSeconds)} target`
                : `Within ${duration(stats.freshness.targetSeconds)} target`}
          </p>
        </section>
        <section className={`${card} p-4`}>
          <p className="text-sm text-[var(--color-muted)]">Worker</p>
          <p className="mt-1 text-3xl font-semibold">{workerLabel}</p>
          <p className="mt-1 text-sm text-[var(--color-muted)]">
            {stats.heartbeatAgeSeconds === null
              ? 'No status update yet'
              : `Last status update ${stats.heartbeatAgeSeconds}s ago`}
          </p>
        </section>
      </div>

      <section className={card}>
        <div className="border-b border-[var(--color-line)] px-4 py-3">
          <h2 className="font-semibold">First-choice streams by provider</h2>
          {stats.primary.total > 0 && (
            <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-[var(--color-muted)]">
              <li className="flex items-center gap-2">
                <BarSwatch tone="good" /> Healthy
              </li>
              <li className="flex items-center gap-2">
                <BarSwatch tone="muted" /> Not confirmed healthy
              </li>
            </ul>
          )}
        </div>
        {stats.primary.total === 0 ? (
          <p className="p-4 text-sm text-[var(--color-muted)]">
            No first-choice streams in the saved channel list.
          </p>
        ) : (
          <ul className="divide-y divide-[var(--color-line)]">
            {stats.providers.map((provider) => (
              <li key={provider.name} className="space-y-2 px-4 py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <p className="min-w-0 wrap-anywhere font-medium">{provider.name}</p>
                  <p className="text-sm text-[var(--color-muted)] tabular-nums">
                    {percent(provider.primary, stats.primary.total)} share ·{' '}
                    {percent(provider.healthy, provider.primary)} healthy
                  </p>
                </div>
                <SummaryBar
                  total={stats.primary.total}
                  segments={[
                    { count: provider.healthy, tone: 'good' },
                    { count: provider.primary - provider.healthy, tone: 'muted' },
                  ]}
                />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={`${card} px-4 py-3 text-sm`}>
        <h2 className="font-semibold">Recent provider incidents</h2>
        <p className="mt-1 text-[var(--color-muted)]">
          Based on existing checks in the last 30 minutes. Reassessed as regular checks finish.
        </p>
        {stats.incidents?.length ? (
          <ul className="mt-2 space-y-2">
            {stats.incidents.map((incident) => (
              <li
                key={`${incident.providerId}:${incident.profileId}:${incident.route}:${incident.cause}`}
              >
                <strong>{incident.providerName}</strong>
                {incident.profileId > 0 ? ` · Profile ${incident.profileId}` : ''}
                {' · '}
                {incidentRoute[incident.route]}: {incidentCause[incident.cause]}
                <p className="text-[var(--color-muted)]">
                  {incident.affectedChannels}/{incident.checkedChannels} distinct channels
                  {' · '}
                  {new Date(incident.firstAt).toLocaleTimeString()}–
                  {new Date(incident.lastAt).toLocaleTimeString()}
                  {' · '}
                  {incident.confidence === 'elevated' ? 'Above baseline' : 'Suspected'}
                  {incident.baselineChannels > 0 && (
                    <>
                      {' '}
                      · Baseline: {incident.baselineFailures}/{incident.baselineChannels} channels
                    </>
                  )}
                </p>
                {incident.nextProbeAt != null && (
                  <p className="text-[var(--color-muted)]">
                    Background probes limited to one per pass on this route. Next eligible:{' '}
                    {new Date(incident.nextProbeAt).toLocaleTimeString()}.
                  </p>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-[var(--color-muted)]">
            No correlated failure has enough recent evidence.
          </p>
        )}
      </section>

      {stats.lastRun && (
        <section className={`${card} px-4 py-3 text-sm`}>
          <p className="font-semibold">Latest pass</p>
          <p className="mt-1 text-[var(--color-muted)]">
            {stats.lastRun.error
              ? `Failed: ${stats.lastRun.error.slice(0, 120)}`
              : `${stats.lastRun.probed.toLocaleString()} checked · ${stats.lastRun.dead.toLocaleString()} dead · ${stats.lastRun.reordered.toLocaleString()} reordered`}
          </p>
        </section>
      )}
    </div>
  );
}
