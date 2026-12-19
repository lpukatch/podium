'use client';

import { type FormEvent, useEffect, useRef, useState } from 'react';
import { PLAYBACK_SYMPTOMS } from '@/lib/playback-reports';
import { describeSoakAudio } from '@/lib/soak-audio';
import { describeSoakBlackout } from '@/lib/soak-blackout';
import { describeSoakProgress } from '@/lib/soak-progress';
import { describeSoakVideoCoverage, describeSoakVisual } from '@/lib/soak-visual';
import type { StoredPlaybackReport, StoredSoakResult } from '@/lib/store';

const REPORT_REFRESH_MS = 5000;

function findings(result: StoredSoakResult): string[] {
  const { heldMs, drops, failedDials, unreachable, diagnostics } = result;
  const transport = unreachable
    ? 'Could not connect'
    : `${drops} drops over ${(heldMs / 1000).toFixed(1)}s connected`;
  return [
    failedDials ? `${transport}; ${failedDials} failed connections` : transport,
    diagnostics?.progress && describeSoakProgress(diagnostics.progress),
    diagnostics?.visual && describeSoakVisual(diagnostics.visual),
    describeSoakVideoCoverage(diagnostics?.videoCoverage, diagnostics?.visual),
    diagnostics?.blackout && describeSoakBlackout(diagnostics.blackout, heldMs),
    diagnostics?.audio && describeSoakAudio(diagnostics.audio),
  ].filter((line): line is string => Boolean(line));
}

export function PlaybackReports({
  channelId,
  streams,
  revision = 0,
}: {
  channelId: number;
  streams: { id: number; name: string }[];
  revision?: number;
}) {
  const [reports, setReports] = useState<StoredPlaybackReport[]>([]);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [unconfirmedSubmissions, setUnconfirmedSubmissions] = useState(0);
  const submissionVersion = useRef(0);
  const hasQueued = reports.some(
    (report) => report.status === 'queued' || report.status === 'running',
  );
  // Active diagnostics already poll. Only restart the idle list load.
  const idleLoadVersion = hasQueued ? 0 : unconfirmedSubmissions;

  useEffect(() => {
    const abort = new AbortController();
    let nextRead = 0;
    let lastAppliedRead = 0;
    const refresh = async () => {
      const read = ++nextRead;
      const version = submissionVersion.current;
      try {
        const response = await fetch(`/api/playback-reports?channelId=${channelId}`, {
          cache: 'no-store',
          signal: abort.signal,
        });
        if (!response.ok) return false;
        const body: { reports?: unknown } | null = await response.json();
        if (!Array.isArray(body?.reports)) return false;
        // Don't replace the list from a successful submission or a newer read with stale data.
        if (
          !abort.signal.aborted &&
          version === submissionVersion.current &&
          read > lastAppliedRead
        ) {
          lastAppliedRead = read;
          setReports(body.reports);
        }
        return true;
      } catch {
        return false;
      }
    };
    if (!hasQueued) {
      // Until a read succeeds, we don't know whether there are diagnostics to poll.
      let retry: ReturnType<typeof setTimeout> | undefined;
      const load = async () => {
        if (!(await refresh()) && !abort.signal.aborted) {
          retry = setTimeout(() => void load(), REPORT_REFRESH_MS);
        }
      };
      void load();
      return () => {
        abort.abort();
        clearTimeout(retry);
      };
    }
    const timer = setInterval(() => void refresh(), REPORT_REFRESH_MS);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [channelId, hasQueued, idleLoadVersion, revision]);

  async function report(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setPending(true);
    setMessage('');
    try {
      const response = await fetch('/api/playback-reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId,
          streamId: Number(data.get('stream')) || null,
          symptom: data.get('symptom'),
        }),
      });
      if (!response.ok) {
        // A server or gateway error may occur after the report was saved.
        if (response.status < 400 || response.status >= 500) {
          throw new Error(`Unexpected playback report response: ${response.status}`);
        }
        const body: { error?: unknown } | null = await response.json().catch(() => null);
        const error = body?.error;
        setMessage(typeof error === 'string' && error ? error : 'Could not submit report.');
        return;
      }
      const body: { reports?: unknown } | null = await response.json();
      if (!Array.isArray(body?.reports)) {
        throw new Error('Playback report response is missing the report list.');
      }
      submissionVersion.current++;
      setReports(body.reports);
      setMessage('Report saved.');
    } catch {
      // The server may have saved the report before the response failed.
      setUnconfirmedSubmissions((count) => count + 1);
      setMessage(
        'Could not confirm that the report was saved. Check the list before trying again.',
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      id="playback-reports"
      className="mt-4 rounded-lg border border-[var(--color-line)] p-4"
    >
      <h3 className="text-sm font-semibold">Report a playback problem</h3>
      <form className="mt-2 flex flex-wrap items-end gap-2 text-sm" onSubmit={report}>
        <label>
          <span className="block text-xs text-[var(--color-muted)]">Problem</span>
          <select name="symptom" className="rounded border border-[var(--color-line)] p-1">
            {Object.entries(PLAYBACK_SYMPTOMS)
              .filter(
                ([value]) => value !== 'content_recheck' && value !== 'incorrect_content_finding',
              )
              .map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
          </select>
        </label>
        <label>
          <span className="block text-xs text-[var(--color-muted)]">Stream you were watching</span>
          <select name="stream" className="max-w-64 rounded border border-[var(--color-line)] p-1">
            <option value="">Unknown</option>
            {streams.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          disabled={pending}
          className="rounded border border-[var(--color-line)] px-3 py-1 disabled:opacity-50"
        >
          {pending ? 'Saving…' : 'Submit report'}
        </button>
      </form>
      {message && (
        <p role="status" className="mt-2 text-sm">
          {message}
        </p>
      )}
      {reports.length > 0 && (
        <ul className="mt-3 space-y-2 text-sm">
          {reports.map((item) => (
            <li key={item.id} className="border-t border-[var(--color-line)] pt-2">
              {PLAYBACK_SYMPTOMS[item.symptom]} ·{' '}
              {item.streamId === null
                ? 'Unknown stream'
                : (streams.find((stream) => stream.id === item.streamId)?.name ??
                  `Stream #${item.streamId}`)}
              {' · '}
              {new Date(item.lastSeenAt).toLocaleString()}
              {item.occurrences > 1 && ` · ${item.occurrences} reports`}
              <p className="text-[var(--color-muted)]">
                {item.status === 'queued' &&
                  'Diagnostic queued; waits for spare provider capacity.'}
                {item.status === 'running' && 'Diagnostic running.'}
                {item.status === 'cleared' && 'Diagnostic removed from the queue.'}
                {item.status === 'suggested' &&
                  (item.symptom === 'incorrect_content_finding'
                    ? 'Feedback recorded. It does not change the sampled evidence.'
                    : item.symptom === 'wrong_content'
                      ? 'Use Check now with audio comparison to compare candidate feeds.'
                      : 'Re-check this channel, or submit the stream if you can identify it.')}
                {item.status === 'complete' && item.result && findings(item.result).join(' · ')}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
