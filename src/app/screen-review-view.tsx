'use client';

import { useEffect, useState } from 'react';
import { HOLDING_LABEL_LIMIT } from '@/lib/holding-screens';
import type { ScreenReviewGroup } from '@/lib/screen-capture';

interface ReviewList {
  enabled: boolean;
  groups: ScreenReviewGroup[];
}

export function ScreenReviewView({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [data, setData] = useState<ReviewList>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');

  async function load(review?: { id: number; label: string | null }, signal?: AbortSignal) {
    setPending(true);
    setMessage('');
    try {
      const response = await fetch('/api/screen-review', {
        signal,
        ...(review && {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(review),
        }),
      });
      const result = (await response.json()) as ReviewList & { error?: string };
      if (!response.ok) throw new Error(result.error ?? 'Could not load screen captures.');
      if (signal?.aborted) return;
      setData(result);
      if (review)
        setMessage(
          review.label === null ? 'Capture group dismissed.' : 'Holding screen remembered.',
        );
    } catch (error) {
      if (!signal?.aborted) {
        setMessage(error instanceof Error ? error.message : 'Could not load screen captures.');
      }
    } finally {
      if (!signal?.aborted) setPending(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void load(undefined, controller.signal);
    return () => controller.abort();
  }, []);

  const button = 'rounded border border-[var(--color-line)] px-3 py-1 disabled:opacity-50';
  return (
    <section className="space-y-4 p-5" aria-busy={pending}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">Screen review</h2>
        <button type="button" className={button} disabled={pending} onClick={() => void load()}>
          Refresh
        </button>
      </div>
      <p className="text-sm text-[var(--color-muted)]">
        Long video checks can save still pictures for review. Confirm a holding screen or regional
        blackout to teach Podium to recognize the artwork on other feeds. Captures stay local for up
        to seven days. Reviewing them does not change stream order.
      </p>
      {data && !data.enabled && (
        <p className="text-sm">
          Capture is off. Enable <strong>Capture still screens for review</strong> under{' '}
          <button type="button" className="underline" onClick={onOpenSettings}>
            App settings → Checking streams → Stability and long checks
          </button>
          .
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {data?.groups.length === 0 && <p>No captures waiting for review.</p>}
      <ul className="space-y-4">
        {data?.groups.map(({ id, captures }) => (
          <li
            key={id}
            className="flex flex-wrap gap-4 rounded border border-[var(--color-line)] p-4"
          >
            {/* biome-ignore lint/performance/noImgElement: Use the private, uncached image endpoint directly. */}
            <img
              src={`/api/screen-review?image=${id}`}
              width={360}
              height={208}
              loading="lazy"
              className="h-auto max-w-full self-start rounded bg-black"
              alt={`Captured screen from ${captures[0]?.stream ?? 'the feed'}`}
            />
            <div className="min-w-0 space-y-3">
              <p className="font-semibold">
                {captures.length === 1 ? 'One capture' : `${captures.length} similar captures`}
              </p>
              <ul className="max-h-48 space-y-1 overflow-auto text-sm text-[var(--color-muted)]">
                {captures.map(
                  ({ id: captureId, capturedAt, channel, programme, stream, provider }) => (
                    <li key={captureId} className="break-words">
                      {[channel, programme, stream, provider].filter(Boolean).join(' · ')}
                      {' · '}
                      <time dateTime={new Date(capturedAt).toISOString()}>
                        {new Date(capturedAt).toLocaleString()}
                      </time>
                    </li>
                  ),
                )}
              </ul>
              <form
                className="flex flex-wrap items-end gap-2 text-sm"
                onSubmit={(event) => {
                  event.preventDefault();
                  const label = new FormData(event.currentTarget).get('label');
                  if (typeof label === 'string') void load({ id, label });
                }}
              >
                <label>
                  <span className="block">Reference label</span>
                  <input
                    name="label"
                    placeholder="e.g. Regional blackout"
                    maxLength={HOLDING_LABEL_LIMIT}
                    required
                    className="rounded border border-[var(--color-line)] px-2 py-1"
                  />
                </label>
                <button type="submit" className={button} disabled={pending}>
                  Remember holding screen
                </button>
                <button
                  type="button"
                  className={button}
                  disabled={pending}
                  onClick={() => void load({ id, label: null })}
                >
                  Dismiss
                </button>
              </form>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
