'use client';

import { useEffect, useState } from 'react';
import {
  CONTENT_ORDERING_NOTE,
  CONTENT_QUEUE_NOTE,
  CONTENT_RANKING_NOTE,
  type ContentFinding,
  describeContent,
} from '@/lib/content-display';
import type { StoredSoakResult } from '@/lib/store';

const button =
  'min-h-11 rounded-lg border border-[var(--color-line)] px-3 py-2 hover:border-[var(--color-accent)] disabled:opacity-50';

export function useContentClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export function Time({ value }: { value: number }) {
  const date = new Date(value);
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
}

export function ContentDetails({ finding }: { finding: ContentFinding }) {
  return (
    <>
      <strong>{finding.label}</strong>
      <p>{finding.evidence}.</p>
      <p>
        Observed <Time value={finding.observedAt} /> · Expires <Time value={finding.expiresAt} />
        {finding.retryAt !== undefined && (
          <>
            {' '}
            · Next automatic check eligible from <Time value={finding.retryAt} />
          </>
        )}
      </p>
    </>
  );
}

export function ContentActions({
  channelId,
  streamId,
  name,
  canExempt,
  intentional,
  canReport = true,
  onChanged,
  onMessage,
}: {
  channelId: number;
  streamId: number;
  name: string;
  canExempt: boolean;
  intentional: boolean;
  canReport?: boolean;
  onChanged: () => void;
  onMessage?: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const announce = onMessage ?? setMessage;

  async function submit(action: 'content_recheck' | 'incorrect_content_finding' | 'exemption') {
    setBusy(true);
    announce('');
    const exemption = action === 'exemption';
    try {
      const response = await fetch(exemption ? '/api/attention' : '/api/playback-reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId,
          streamId,
          ...(exemption
            ? { kind: 'loop', action: intentional ? 'remove-loop-exemption' : 'exempt-loop' }
            : { symptom: action }),
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? 'Cannot update content check.');
      if (exemption ? body?.ok !== true : !Array.isArray(body?.reports)) {
        throw new Error('Could not verify the update. Refresh before trying again.');
      }
      announce(
        exemption
          ? intentional
            ? 'Intentional-loop exemption removed.'
            : 'Intentional-loop exemption saved. The finding moves to the hidden list in Needs attention.'
          : action === 'content_recheck'
            ? `Recheck requested. ${CONTENT_QUEUE_NOTE}`
            : 'Incorrect finding reported. Sampled evidence is unchanged.',
      );
      onChanged();
    } catch (error) {
      announce(error instanceof Error ? error.message : 'Cannot update content check.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={button}
          disabled={busy}
          aria-label={`Recheck content on ${name}`}
          onClick={() => void submit('content_recheck')}
        >
          Recheck
        </button>
        {canReport && (
          <button
            type="button"
            className={button}
            disabled={busy}
            aria-label={`Report incorrect finding on ${name}`}
            onClick={() => void submit('incorrect_content_finding')}
          >
            Report incorrect finding
          </button>
        )}
        {canExempt && (
          <button
            type="button"
            className={button}
            disabled={busy}
            aria-pressed={intentional}
            aria-label={`Intentional-loop exemption for ${name}`}
            onClick={() => void submit('exemption')}
          >
            {intentional ? 'Remove intentional-loop exemption' : 'Mark loop as intentional'}
          </button>
        )}
      </div>
      {!onMessage && <p role="status">{message}</p>}
    </>
  );
}

export function StreamContent({
  channelId,
  row,
  now,
  onChanged,
}: {
  channelId: number;
  row: {
    id: number;
    raw: string;
    assigned: boolean;
    lastSoak: StoredSoakResult | null;
    holdingScreenAt?: number;
    intentionalLoop?: boolean;
    contentOrdering?: boolean;
  };
  now: number;
  onChanged: () => void;
}) {
  const { findings, status } = describeContent(row.lastSoak, now, row.holdingScreenAt);
  return (
    <fieldset className="mt-2 min-w-0 space-y-1 text-sm">
      <legend className="sr-only">Video content on {row.raw}</legend>
      <p>
        {status}
        {row.lastSoak && (
          <>
            {' '}
            · Last soak <Time value={row.lastSoak.completedAt} />
          </>
        )}
      </p>
      {findings.map((finding) => (
        <div key={finding.kind}>
          <ContentDetails finding={finding} />
        </div>
      ))}
      {row.intentionalLoop && <p>Intentional loop exempt from Needs attention on this channel.</p>}
      {(findings.length > 0 || row.intentionalLoop) && (
        <p>
          {row.contentOrdering &&
          !row.intentionalLoop &&
          findings.some(({ confirmed }) => confirmed)
            ? CONTENT_ORDERING_NOTE
            : CONTENT_RANKING_NOTE}
        </p>
      )}
      {row.assigned && (
        <ContentActions
          channelId={channelId}
          streamId={row.id}
          name={row.raw}
          intentional={Boolean(row.intentionalLoop)}
          canExempt={Boolean(row.intentionalLoop) || findings.some(({ kind }) => kind === 'loop')}
          canReport={findings.length > 0}
          onChanged={onChanged}
        />
      )}
    </fieldset>
  );
}
