'use client';

import { useEffect, useState } from 'react';

export function ChannelPause({
  channelId,
  pausedUntil,
  onChange,
  buttonClass,
}: {
  channelId: number;
  pausedUntil: number | null;
  onChange: (pausedUntil: number | null) => void;
  buttonClass: string;
}) {
  const [minutes, setMinutes] = useState('30');
  const [expired, setExpired] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const until = pausedUntil !== expired ? pausedUntil : null;

  useEffect(() => {
    if (pausedUntil === null) return;
    const timer = setTimeout(() => setExpired(pausedUntil), Math.max(0, pausedUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [pausedUntil]);

  async function save(resume: boolean) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/api/channel-pause/${channelId}`, {
        method: resume ? 'DELETE' : 'POST',
        ...(resume
          ? {}
          : {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ minutes: Number(minutes) }),
            }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.error ?? 'Could not update the channel pause. Try again.');
        return;
      }
      onChange(result.pausedUntil);
    } catch {
      setError('Could not update the channel pause. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Automatic channel processing" className="mb-4 text-sm">
      {until === null ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save(false);
          }}
        >
          <button type="submit" className={buttonClass} disabled={busy}>
            Pause channel
          </button>
          <label className="flex items-center gap-2">
            <input
              aria-label="Pause duration in minutes"
              className="w-20 rounded-md border border-[var(--color-line)] px-2 py-1 tabular-nums"
              type="number"
              min={1}
              max={1440}
              required
              value={minutes}
              disabled={busy}
              onChange={(event) => setMinutes(event.target.value)}
            />
            minutes
          </label>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status">
            Worker paused until{' '}
            <time dateTime={new Date(until).toISOString()}>
              {new Date(until).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
            </time>
          </p>
          <button
            type="button"
            className={buttonClass}
            disabled={busy}
            onClick={() => void save(true)}
          >
            Resume now
          </button>
        </div>
      )}
      <p className="mt-1 text-[var(--color-muted)]">
        Pause automatic checks and stream changes while you edit this channel.
      </p>
      {error && (
        <p role="alert" className="mt-1 text-[var(--color-bad)]">
          {error}
        </p>
      )}
    </section>
  );
}
