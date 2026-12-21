'use client';

import { useState } from 'react';
import type { TeamarrPenalty } from '@/lib/teamarr-penalties';

export interface PenaltyStatus {
  marker: string;
  rule: { value: string; points?: number };
  streamName: string;
  state: TeamarrPenalty['state'];
  detail?: string;
  expiresAt: number;
  overdue: boolean;
  targetConfigured: boolean;
  evidence: { kind: string; observedAt: number };
  expected?: { channelId: number; channelName: string; first: number };
  nextCheckAt?: number;
  teamarrRescoredAt?: number;
  orderVerifiedAt?: number;
  exempt: boolean;
  suppressed: boolean;
}

type Action = 'clear' | 'remove' | 'exempt' | 'unexempt' | 'recheck';
const time = (value: number) => new Date(value).toLocaleString();

export function isPendingPenalty(row: PenaltyStatus) {
  return row.targetConfigured && row.state !== 'removed' && row.state !== 'conflict';
}

export function TeamarrPenaltyStatus({
  enabled,
  penalties,
  audit,
  onChanged,
  buttonClass,
}: {
  enabled: boolean;
  penalties: PenaltyStatus[];
  audit?: { checkedAt: number; status: string };
  onChanged: () => void;
  buttonClass: string;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function change(action: Action, marker?: string) {
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/teamarr-sync/penalties', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, marker }),
      });
      const body = await response.json();
      if (!response.ok || body.ok !== true)
        throw new Error(body.error ?? 'Could not save the penalty action.');
      setMessage(
        action === 'recheck'
          ? 'Recheck queued. It will run when sampling capacity is available.'
          : action === 'exempt'
            ? 'Exemption saved.'
            : action === 'unexempt'
              ? 'Exemption removed.'
              : 'Removal requested. The worker will check Teamarr for rules it can remove.',
      );
      onChanged();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not save the penalty action.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="mt-2 text-sm">
      <summary>Temporary Teamarr penalties · {enabled ? 'on' : 'off'}</summary>
      <p className="text-[var(--color-muted)]">
        Change automation, points, and lifetime under Settings → Teamarr.
      </p>
      {penalties.length === 0 && <p>No temporary penalties recorded.</p>}
      {enabled && audit && (
        <p>
          Last review at {time(audit.checkedAt)}: {audit.status}
        </p>
      )}
      <p role="status">{message}</p>
      {penalties.some((row) => isPendingPenalty(row) && !row.suppressed) && (
        <button
          type="button"
          className={buttonClass}
          disabled={busy}
          onClick={() => void change('clear')}
        >
          Clear all Podium penalties
        </button>
      )}
      <ul className="mt-2 space-y-2">
        {penalties.map((row) => (
          <li key={row.marker}>
            <strong>{row.streamName}</strong> ·{' '}
            {row.state === 'conflict'
              ? 'Ownership conflict · review in Teamarr'
              : row.overdue
                ? 'Removal overdue'
                : row.state === 'active'
                  ? 'Rule installed'
                  : row.state}
            {row.exempt && ' · Exempt'}
            {row.suppressed && !row.exempt && isPendingPenalty(row) && ' · Suppressed'}
            {' · '}expires {time(row.expiresAt)}
            {!row.targetConfigured && ' · Original Teamarr target is not configured'}
            {row.detail && <p>{row.detail}</p>}
            <p>
              Confirmed {row.evidence.kind} at {time(row.evidence.observedAt)}.
            </p>
            {row.expected && (
              <p>
                {row.expected.channelName} #{row.expected.channelId} · Expected first: stream #
                {row.expected.first}
              </p>
            )}
            {row.state === 'active' && (
              <p>
                {row.nextCheckAt && <>Next check eligible {time(row.nextCheckAt)}. </>}
                {row.teamarrRescoredAt
                  ? `Teamarr rescored at ${time(row.teamarrRescoredAt)}. `
                  : 'Teamarr rescore not verified. '}
                {row.orderVerifiedAt
                  ? `Dispatcharr first stream matched at ${time(row.orderVerifiedAt)}.`
                  : 'Dispatcharr first stream not verified.'}
              </p>
            )}
            <p className="break-all text-[var(--color-muted)]">
              Rule marker: <code>{row.marker}</code> · Expected regex: <code>{row.rule.value}</code>{' '}
              · {row.rule.points} points
            </p>
            {row.targetConfigured && (
              <div className="flex flex-wrap gap-2">
                {row.state === 'active' && !row.suppressed && enabled && (
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={busy}
                    onClick={() => void change('recheck', row.marker)}
                  >
                    Recheck
                  </button>
                )}
                {isPendingPenalty(row) && !row.suppressed && (
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={busy}
                    onClick={() => void change('remove', row.marker)}
                  >
                    Remove
                  </button>
                )}
                <button
                  type="button"
                  className={buttonClass}
                  disabled={busy}
                  onClick={() => void change(row.exempt ? 'unexempt' : 'exempt', row.marker)}
                >
                  {row.exempt ? 'Remove exemption' : 'Exempt'}
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
