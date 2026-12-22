'use client';

import { useState } from 'react';
import type { SharedStreamClaim } from '@/lib/shared-claims';

const termLabels = { alias: 'Alias', contains: 'Contains', regex: 'Regex' };

function IntentionalSharing({
  streamId,
  acknowledgment,
}: {
  streamId: number;
  acknowledgment: NonNullable<SharedStreamClaim['acknowledgment']>;
}) {
  const [intentional, setIntentional] = useState(acknowledgment.intentional);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const toggle = async () => {
    const next = !intentional;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/streams/shared-claim', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ streamId, key: acknowledgment.key, intentional: next }),
      });
      if (response.ok) setIntentional(next);
      else if (response.status === 409)
        setError('This overlap has changed. Refresh to review the current claims.');
      else setError('Could not update intentional sharing.');
    } catch {
      setError('Could not update intentional sharing.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2">
      <span role="status" className="text-[var(--color-muted)]">
        {intentional ? 'Marked as intentional' : ''}
      </span>
      <button
        type="button"
        className="text-xs underline disabled:opacity-50"
        onClick={() => void toggle()}
        disabled={busy}
      >
        {intentional ? 'Undo acknowledgment' : 'Mark sharing as intentional'}
      </button>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

export function SharedStreamClaims({
  streams,
  count,
  previewChannelId,
  previewLimited = false,
}: {
  streams: SharedStreamClaim[];
  count: number;
  previewChannelId?: number;
  previewLimited?: boolean;
}) {
  if (count === 0 && !previewLimited) return null;
  return (
    <details className="mt-2 rounded-lg border border-[var(--color-line)] p-2 text-sm">
      <summary className="cursor-pointer">
        {count === 1
          ? '1 stream claimed by multiple channels'
          : `${count} streams claimed by multiple channels`}
        {previewLimited && ' in the first 300 matches'}
      </summary>
      {count > 0 && (
        <p className="mt-2 text-[var(--color-muted)]">
          Sharing can be intentional. If it is not, narrow a rule by provider or provider group, or
          add an exclusion. Marking a saved overlap as intentional does not change any assignments.
          Rule links open in a new tab so you keep your edits.
        </p>
      )}
      <ul className="mt-2 space-y-2">
        {streams.map((stream) => (
          <li key={stream.id} className="break-words">
            <b>{stream.name}</b>
            <span className="text-[var(--color-muted)]">
              {' · '}
              {stream.provider} · {stream.providerGroup ?? 'ungrouped'}
            </span>
            <ul className="ml-4 list-disc">
              {stream.owners.map((owner) => (
                <li key={owner.id}>
                  {owner.id === previewChannelId ? (
                    'This preview'
                  ) : (
                    <a
                      className="underline"
                      href={`?tab=all&channel=${owner.id}&action=rules`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {owner.name}
                    </a>
                  )}
                  {owner.term?.kind === 'assignment' && ' · Current assignment'}
                  {owner.term && owner.term.kind !== 'assignment' && (
                    <>
                      {' '}
                      · {termLabels[owner.term.kind]} <code>{owner.term.text}</code>
                    </>
                  )}
                </li>
              ))}
            </ul>
            {stream.acknowledgment && (
              <IntentionalSharing
                key={`${stream.acknowledgment.key}:${stream.acknowledgment.intentional}`}
                streamId={stream.id}
                acknowledgment={stream.acknowledgment}
              />
            )}
          </li>
        ))}
      </ul>
      {count > streams.length && (
        <p className="mt-2 text-[var(--color-muted)]">
          Showing {streams.length} of {count}.
        </p>
      )}
    </details>
  );
}
