'use client';

import { useEffect, useState } from 'react';
import { describeContentOrder } from '@/lib/content-display';
import type { ReorderCause, ReorderHistoryEntry } from '@/lib/reorder-history';
import { FailoverExplanation, PrimaryExplanation, WhyThisOrder } from './ranking-explanation';

interface RestorePreview {
  entryId: number;
  current: number[];
  restore: number[];
  dryRun: boolean;
}

interface HistoryResponse {
  entries: ReorderHistoryEntry[];
  retention: { perChannel: number; maxAgeMs: number };
}

const button =
  'rounded-lg border border-[var(--color-line)] px-3 py-1.5 text-sm disabled:opacity-50';

function HistoryOrder({
  title,
  order,
  label,
}: {
  title: string;
  order: number[];
  label: (id: number) => string;
}) {
  return (
    <div className="min-w-0">
      <p className="font-medium">{title}</p>
      <ol className="list-decimal break-words pl-5">
        {order.map((id) => (
          <li key={id}>{label(id)}</li>
        ))}
      </ol>
    </div>
  );
}

function HistoryReason({ cause, label }: { cause: ReorderCause; label: (id: number) => string }) {
  if (cause.kind === 'content') return <p>{describeContentOrder(cause.decision, label)}</p>;
  if (cause.kind === 'primary')
    return <PrimaryExplanation decision={cause.decision} label={label} />;
  if (cause.kind === 'failover') {
    return (
      <FailoverExplanation moves={'moves' in cause ? cause.moves : [cause.move]} label={label} />
    );
  }
  return cause.kind === 'ranking' ? (
    <WhyThisOrder ranking={cause.decision} label={label} />
  ) : (
    <p className="text-[var(--color-muted)]">
      {label(cause.winnerId)} ranked ahead because it matched the rule. {label(cause.otherId)}{' '}
      stayed on the channel after ranked streams.
    </p>
  );
}

export function ReorderHistory({
  channelId,
  streamNames,
  version,
  disabled,
  onRestored,
}: {
  channelId: number;
  streamNames: { id: number; name: string }[];
  version: number;
  disabled: boolean;
  onRestored: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [loadError, setLoadError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [preview, setPreview] = useState<(RestorePreview & { version: number }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ id: number; error?: string; text?: string } | null>(
    null,
  );
  const url = `/api/reorder-history/${channelId}`;
  const names = new Map(streamNames.map(({ id, name }) => [id, name]));
  const label = (id: number) => (names.has(id) ? `${names.get(id)} (#${id})` : `Stream #${id}`);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: 'no-store' });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
        if (!controller.signal.aborted) {
          setHistory(body as HistoryResponse);
          setLoadError('');
        }
      } catch (error) {
        if (!controller.signal.aborted)
          setLoadError(error instanceof Error ? error.message : String(error));
      }
    })();
    return () => controller.abort();
  }, [open, refresh, url, version]);

  const previewRestore = async (id: number) => {
    setBusy(true);
    setFeedback(null);
    setPreview(null);
    try {
      const response = await fetch(`${url}?entry=${id}`, { cache: 'no-store' });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      setPreview({ ...(body as RestorePreview), version });
    } catch (error) {
      setFeedback({ id, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const restore = async (id: number) => {
    setBusy(true);
    setFeedback(null);
    setPreview(null);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryId: id }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
      setFeedback({
        id,
        text:
          body.historyUpdated === false
            ? 'Order restored. Podium could not update the history entry.'
            : 'Previous order restored.',
      });
      onRestored();
    } catch (error) {
      setFeedback({ id, error: error instanceof Error ? error.message : String(error) });
    } finally {
      setRefresh((n) => n + 1);
      setBusy(false);
    }
  };

  return (
    <details
      className="mt-4 rounded-lg border border-[var(--color-line)] p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary id="channel-action-history" className="cursor-pointer font-medium">
        Reorder history
      </summary>
      {open && (
        <div className="mt-2 space-y-3">
          <p className="text-[var(--color-muted)]">
            {history
              ? `Last ${history.retention.perChannel} reorders, kept for up to ${Math.round(history.retention.maxAgeMs / 86_400_000)} days. `
              : ''}
            Changes that add or remove streams cannot be restored here.
          </p>
          {!history && !loadError && <p role="status">Loading history…</p>}
          {loadError && (
            <p role="alert" className="text-[var(--color-bad)]">
              {loadError}
            </p>
          )}
          {history?.entries.length === 0 && <p>No reorder history for this channel.</p>}
          {history?.entries.map((entry) => {
            const target =
              preview?.entryId === entry.id && preview.version === version ? preview : null;
            return (
              <details key={entry.id} className="border-t border-[var(--color-line)] pt-2">
                <summary className="cursor-pointer">
                  {new Date(entry.at).toLocaleString()} ·{' '}
                  {entry.source === 'worker' ? 'Worker' : 'Manual apply'}
                  {' · '}
                  {entry.before[0] === entry.after[0]
                    ? 'Backup order changed'
                    : 'First stream changed'}
                  {entry.restoredAt !== null ? ' · Restored' : ''}
                </summary>
                <div className="mt-2 space-y-2">
                  <div className="grid gap-2 sm:grid-cols-2">
                    <HistoryOrder
                      title={target ? 'Restore to' : 'Before'}
                      order={target?.restore ?? entry.before}
                      label={label}
                    />
                    <HistoryOrder
                      title={target ? 'Live order checked' : 'After'}
                      order={target?.current ?? entry.after}
                      label={label}
                    />
                  </div>
                  {entry.cause && <HistoryReason cause={entry.cause} label={label} />}
                  {entry.restoredAt === null && !target && (
                    <button
                      type="button"
                      className={button}
                      disabled={busy || disabled}
                      onClick={() => void previewRestore(entry.id)}
                    >
                      Preview restore
                    </button>
                  )}
                  {target && (
                    <>
                      <p className="text-[var(--color-muted)]">
                        {target.dryRun
                          ? 'Dry run is on; restore is disabled.'
                          : 'The live order will be checked again before restoring. A later worker pass can rank this channel again.'}
                      </p>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          className={`${button} border-[var(--color-warn)]`}
                          disabled={target.dryRun || busy || disabled}
                          onClick={() => void restore(entry.id)}
                        >
                          Restore previous order
                        </button>
                        <button
                          type="button"
                          className={button}
                          disabled={busy}
                          onClick={() => setPreview(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </>
                  )}
                  {feedback?.id === entry.id && (
                    <p
                      role={feedback.error ? 'alert' : 'status'}
                      className={
                        feedback.error ? 'text-[var(--color-bad)]' : 'text-[var(--color-accent)]'
                      }
                    >
                      {feedback.error ?? feedback.text}
                    </p>
                  )}
                </div>
              </details>
            );
          })}
          {loadError && (
            <button type="button" className={button} onClick={() => setRefresh((n) => n + 1)}>
              Retry history
            </button>
          )}
        </div>
      )}
    </details>
  );
}
