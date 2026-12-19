'use client';

import { type FormEvent, useEffect, useRef, useState } from 'react';
import { HOLDING_LABEL_LIMIT, type HoldingReference } from '@/lib/holding-screens';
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
  onReferenceChanged,
}: {
  channelId: number;
  streams: { id: number; name: string }[];
  revision?: number;
  onReferenceChanged?: () => void;
}) {
  const [reports, setReports] = useState<StoredPlaybackReport[]>([]);
  const [references, setReferences] = useState<HoldingReference[]>([]);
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
        const body: { reports?: unknown; references?: unknown } | null = await response.json();
        if (!Array.isArray(body?.reports)) return false;
        // Don't replace the list from a successful submission or a newer read with stale data.
        if (
          !abort.signal.aborted &&
          version === submissionVersion.current &&
          read > lastAppliedRead
        ) {
          lastAppliedRead = read;
          setReports(body.reports);
          if (Array.isArray(body.references)) setReferences(body.references);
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
    await submit(
      'POST',
      {
        streamId: Number(data.get('stream')) || null,
        symptom: data.get('symptom'),
      },
      'Report saved.',
    );
  }

  async function submit(method: 'POST' | 'PATCH', fields: object, success: string) {
    setPending(true);
    setMessage('');
    try {
      const response = await fetch('/api/playback-reports', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelId, ...fields }),
      });
      if (!response.ok) {
        // A server or gateway error may occur after the report was saved.
        if (response.status < 400 || response.status >= 500) {
          throw new Error(`Unexpected response: ${response.status}`);
        }
        const body: { error?: unknown } | null = await response.json().catch(() => null);
        const error = body?.error;
        setMessage(
          typeof error === 'string' && error
            ? error
            : method === 'POST'
              ? 'Could not submit report.'
              : 'Could not save the change.',
        );
        return;
      }
      const body: { reports?: unknown; references?: unknown } | null = await response.json();
      if (
        !Array.isArray(body?.reports) ||
        (method === 'PATCH' && !Array.isArray(body.references))
      ) {
        throw new Error('Response is missing the reports or references.');
      }
      submissionVersion.current++;
      setReports(body.reports);
      if (Array.isArray(body.references)) setReferences(body.references);
      setMessage(success);
      if (method === 'PATCH') onReferenceChanged?.();
    } catch {
      // The server may have saved the report before the response failed.
      setUnconfirmedSubmissions((count) => count + 1);
      setMessage(
        method === 'POST'
          ? 'Could not confirm that the report was saved. Check the list before trying again.'
          : 'Could not confirm that the change was saved. Check the list before trying again.',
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
              {item.holdingSampleAt !== undefined &&
                streams.some(({ id }) => id === item.streamId) && (
                  <form
                    className="mt-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const label = new FormData(event.currentTarget).get('label');
                      void submit(
                        'PATCH',
                        { reportId: item.id, sampleAt: item.holdingSampleAt, label },
                        'Holding screen remembered.',
                      );
                    }}
                  >
                    <p className="text-[var(--color-muted)]">
                      Remember this sample only if you saw the holding screen on this stream at{' '}
                      {new Date(item.holdingSampleAt).toLocaleTimeString()}. Saved references can
                      match other channels.
                    </p>
                    <label className="mr-2">
                      Reference label{' '}
                      <input
                        name="label"
                        maxLength={HOLDING_LABEL_LIMIT}
                        required
                        className="rounded border border-[var(--color-line)] px-2 py-1"
                      />
                    </label>
                    <button
                      type="submit"
                      disabled={pending}
                      className="rounded border border-[var(--color-line)] px-2 py-1 disabled:opacity-50"
                    >
                      Remember holding screen
                    </button>
                  </form>
                )}
              {item.symptom === 'holding_screen' &&
                item.status === 'complete' &&
                item.holdingSampleAt === undefined && (
                  <p className="text-[var(--color-muted)]">No new sample available to remember.</p>
                )}
            </li>
          ))}
        </ul>
      )}
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer font-semibold">
          Saved holding screens ({references.length})
        </summary>
        <p className="my-2 text-[var(--color-muted)]">
          To add a reference, report a holding screen and select the stream you are watching. Podium
          uses a short sample from the diagnostic. It saves fingerprints locally. Matches are
          advisory; before a live event, a holding screen can be expected.
        </p>
        <ul className="space-y-2">
          {references.map(({ id, label, kind, capturedAt, enabled, lastMatchedAt }) => (
            <li key={id} className="border-t border-[var(--color-line)] pt-2">
              <p>
                <strong>{label}</strong> · {kind} · {enabled ? 'Enabled' : 'Disabled'} · Saved from{' '}
                {new Date(capturedAt).toLocaleString()}
                {' · '}
                {lastMatchedAt === null
                  ? 'No match yet'
                  : `Last match ${new Date(lastMatchedAt).toLocaleString()}`}
              </p>
              <button
                type="button"
                disabled={pending}
                className="mr-2 rounded border border-[var(--color-line)] px-2 py-1 disabled:opacity-50"
                onClick={() =>
                  void submit(
                    'PATCH',
                    { referenceId: id, enabled: !enabled },
                    enabled ? 'Reference disabled.' : 'Reference enabled.',
                  )
                }
              >
                {enabled ? 'Disable' : 'Enable'}
              </button>
              <button
                type="button"
                disabled={pending}
                className="rounded border border-[var(--color-line)] px-2 py-1 disabled:opacity-50"
                onClick={() => {
                  if (window.confirm(`Delete the holding-screen reference “${label}”?`)) {
                    void submit('PATCH', { referenceId: id, enabled: null }, 'Reference deleted.');
                  }
                }}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
