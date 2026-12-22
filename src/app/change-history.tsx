'use client';

import { useEffect, useState } from 'react';
import type { RecentReorder } from '@/lib/reorder-history';

interface HistoryReport {
  entries: Array<RecentReorder & { channelName: string }>;
  limit: number;
  catalogueAt: number;
}

export function ChangeHistory() {
  const [report, setReport] = useState<HistoryReport | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/reorder-history', { signal: controller.signal });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error ?? 'Change history is unavailable.');
        if (!controller.signal.aborted) setReport(body);
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : 'Change history is unavailable.');
        }
      }
    })();
    return () => controller.abort();
  }, []);

  return (
    <section className="space-y-3 p-5">
      <h1 className="text-xl font-semibold">Change history</h1>
      <p className="text-sm text-[var(--color-muted)]">
        Recent reorders recorded by Podium. Open a channel to see the full order and check whether
        it can be restored.
      </p>
      {report ? (
        <>
          <p className="text-sm text-[var(--color-muted)]">
            Up to {report.limit} reorders for channels in the list loaded{' '}
            {new Date(report.catalogueAt).toLocaleString()}.
          </p>
          {report.entries.length === 0 ? (
            <p>No recent reorders for these channels.</p>
          ) : (
            <ul className="divide-y divide-[var(--color-line)] rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)]">
              {report.entries.map((entry) => (
                <li key={entry.id} className="space-y-1 px-4 py-3 text-sm">
                  <a
                    href={`?tab=groups&channel=${entry.channelId}&action=history`}
                    className="break-words font-medium underline"
                  >
                    {entry.channelName}
                  </a>
                  <p>
                    {entry.beforePrimary === entry.afterPrimary
                      ? 'Backup order changed'
                      : `First stream changed from #${entry.beforePrimary} to #${entry.afterPrimary}`}
                    {entry.restoredAt !== null && ' · Restored'}
                  </p>
                  <p className="text-[var(--color-muted)]">
                    {new Date(entry.at).toLocaleString()} ·{' '}
                    {entry.source === 'worker' ? 'Worker' : 'Manual apply'}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p role="status">{error || 'Loading change history…'}</p>
      )}
    </section>
  );
}
