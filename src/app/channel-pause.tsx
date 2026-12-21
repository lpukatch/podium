'use client';

import { useEffect, useState } from 'react';
import { MAX_CHANNEL_PAUSE_MINUTES } from '@/lib/channel-pause';

const units = { minutes: 1, hours: 60, days: 1440 };
type Unit = keyof typeof units;

export function ChannelPause({
  channelId,
  paused,
  pausedUntil,
  onChange,
  buttonClass,
}: {
  channelId: number;
  paused: boolean;
  pausedUntil: number | null;
  onChange: (paused: boolean, pausedUntil: number | null) => void;
  buttonClass: string;
}) {
  const [timed, setTimed] = useState(false);
  const [duration, setDuration] = useState('1');
  const [unit, setUnit] = useState<Unit>('hours');
  const [expired, setExpired] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isPaused = paused && (pausedUntil === null || pausedUntil !== expired);

  useEffect(() => {
    if (pausedUntil === null) return;
    let timer: ReturnType<typeof setTimeout>;
    function schedule(until: number) {
      const remaining = until - Date.now();
      // Browser timers cannot represent a whole 30-day delay at once.
      timer = setTimeout(
        () => (until <= Date.now() ? setExpired(until) : schedule(until)),
        Math.min(Math.max(0, remaining), 2_147_483_647),
      );
    }
    schedule(pausedUntil);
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
              body: JSON.stringify(timed ? { minutes: Number(duration) * units[unit] } : {}),
            }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.error ?? 'Could not update the channel pause. Try again.');
        return;
      }
      setTimed(false);
      onChange(result.paused, result.pausedUntil);
    } catch {
      setError('Could not update the channel pause. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Automatic channel processing" className="mb-4 text-sm">
      {!isPaused ? (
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
              type="checkbox"
              checked={timed}
              disabled={busy}
              onChange={(event) => setTimed(event.target.checked)}
            />
            Resume automatically
          </label>
          {timed && (
            <div className="flex items-center gap-2">
              <input
                aria-label="Pause duration"
                className="w-20 rounded-md border border-[var(--color-line)] px-2 py-1 tabular-nums"
                type="number"
                min={1}
                max={MAX_CHANNEL_PAUSE_MINUTES / units[unit]}
                required
                value={duration}
                disabled={busy}
                onChange={(event) => setDuration(event.target.value)}
              />
              <select
                aria-label="Pause duration unit"
                className="rounded-md border border-[var(--color-line)] px-2 py-1"
                value={unit}
                disabled={busy}
                onChange={(event) => setUnit(event.target.value as Unit)}
              >
                <option value="minutes">Minutes</option>
                <option value="hours">Hours</option>
                <option value="days">Days</option>
              </select>
            </div>
          )}
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status">
            {pausedUntil === null ? (
              'Worker paused until you resume it.'
            ) : (
              <>
                Worker paused until{' '}
                <time dateTime={new Date(pausedUntil).toISOString()}>
                  {new Date(pausedUntil).toLocaleString([], {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  })}
                </time>
              </>
            )}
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
        Pause automatic checks and stream changes until you resume this channel or the timer ends.
      </p>
      {error && (
        <p role="alert" className="mt-1 text-[var(--color-bad)]">
          {error}
        </p>
      )}
    </section>
  );
}
