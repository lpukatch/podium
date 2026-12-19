'use client';

import { useState } from 'react';
import { describeContentOrder } from '@/lib/content-display';
import type { RankingSimulation, SimulationSide } from '@/lib/ranking-simulator';
import {
  eligibilityProblems,
  FailoverExplanation,
  PrimaryExplanation,
  WhyThisOrder,
} from './ranking-explanation';

const gapLabels = {
  'missing-verdict': 'No cached verdict for the current stream',
  expired: 'Cached verdict expired',
  'recheck-requested': 'Cached verdict predates a requested recheck',
  'probe-mode': 'Cached verdict used a different audio/video mode',
};

const statusLabels = {
  ranked: '',
  excluded: 'Group excluded from ranking. The assigned order stays in place.',
  unmanaged: 'No applicable channel rule. The assigned order stays in place.',
  'measure-only': 'Check-only policy. The assigned order stays in place.',
  'no-matches': 'No matching streams. The assigned order stays in place.',
};

function OrderDetails({
  title,
  side,
  label,
}: {
  title: string;
  side: SimulationSide;
  label: (id: number) => string;
}) {
  const { ranking } = side;
  const candidates = new Map(
    ranking?.candidates.map((candidate) => [candidate.streamId, candidate]),
  );
  const fallbackCount = side.eligibleFallbacks?.length;
  return (
    <div className="min-w-0">
      <h4 className="font-medium">{title}</h4>
      {side.afterKickoff && <p>Conditional on the kickoff schedule.</p>}
      {side.status !== 'ranked' && <p>{statusLabels[side.status]}</p>}
      {fallbackCount !== undefined && <p>{fallbackCount} eligible fallback(s)</p>}
      {side.order === null ? (
        <p className="text-[var(--color-warn)]">
          Cannot determine lineup order from cached evidence.
        </p>
      ) : side.order.length > 0 ? (
        <ol className="list-decimal space-y-1 pl-5">
          {side.order.map((id) => {
            const candidate = candidates.get(id);
            return (
              <li key={id} className="break-words">
                {label(id)}
                {ranking && candidate && !candidate.usable && (
                  <span className="text-[var(--color-warn)]">
                    {' — '}
                    {eligibilityProblems(candidate, ranking.policy)}
                  </span>
                )}
                {candidate?.usable && candidate.bitrateKbps === null && (
                  <span className="text-[var(--color-muted)]"> — bitrate not measured</span>
                )}
                {(side.status === 'no-matches' || (ranking && !candidate)) && (
                  <span className="text-[var(--color-muted)]"> — retained outside the ranking</span>
                )}
              </li>
            );
          })}
        </ol>
      ) : (
        <p>No streams in the lineup.</p>
      )}
      {side.evidence.length > 0 && (
        <ul className="mt-2 list-disc space-y-1 pl-5 text-[var(--color-warn)]">
          {side.evidence.map(({ streamId, reason, probedAt }) => (
            <li key={streamId}>
              {label(streamId)}: {gapLabels[reason]}
              {probedAt !== undefined ? ` (${new Date(probedAt).toLocaleString()})` : ''}
            </li>
          ))}
        </ul>
      )}
      {side.content && <p>{describeContentOrder(side.content, label)}</p>}
      {side.primary && !side.content && (
        <PrimaryExplanation decision={side.primary} label={label} />
      )}
      {side.failover && <FailoverExplanation moves={side.failover} label={label} />}
      {ranking && <WhyThisOrder ranking={ranking} label={label} />}
    </div>
  );
}

function Impact({ result }: { result: RankingSimulation }) {
  const [limit, setLimit] = useState(20);
  const { counts } = result;
  const label = (id: number) => result.names[id] ?? `Stream ${id}`;
  return (
    <section
      aria-label="Ranking impact"
      className="mt-2 max-h-[55vh] space-y-2 overflow-y-auto rounded-lg border border-[var(--color-line)] p-3 text-sm"
    >
      <p>
        {counts.channels} ranked channels · {counts.primaryChanged} change first choice ·{' '}
        {counts.lostFallback} lose their last eligible fallback · {counts.insufficientEvidence} have
        insufficient evidence · {counts.otherChanges} have other changes · {counts.unchanged}{' '}
        unchanged
      </p>
      <p className="text-[var(--color-muted)]">
        Cache from {new Date(result.catalogueAt).toLocaleString()}. A fallback is a matched stream
        after the first position that passes the playback, resolution and drop-rate checks. Kickoff
        windows are assumed open; this does not check when the worker can act. The preview uses
        stored primary retention confirmations and does not add any.
      </p>
      {result.channels.slice(0, limit).map((channel) => (
        <details key={channel.id} className="border-t border-[var(--color-line)] pt-2">
          <summary className="cursor-pointer">
            <strong>{channel.name}</strong>
            {channel.groupName ? ` · ${channel.groupName}` : ''}
            {channel.primaryChanged ? ' · First choice changes' : ''}
            {channel.lostFallback ? ' · Last eligible fallback lost' : ''}
            {channel.insufficientEvidence ? ' · Insufficient evidence' : ''}
          </summary>
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            <OrderDetails title="Saved policy" side={channel.before} label={label} />
            <OrderDetails title="Proposed policy" side={channel.after} label={label} />
          </div>
        </details>
      ))}
      {limit < result.channels.length && (
        <button type="button" className="underline" onClick={() => setLimit(limit + 20)}>
          Show more channels
        </button>
      )}
    </section>
  );
}

interface PreviewProps {
  url: string;
  body?: string;
  disabled?: boolean;
}

export function RankingPreview(props: PreviewProps) {
  // A changed draft invalidates the preview and any in-flight response.
  return <PreviewRequest key={JSON.stringify([props.url, props.body])} {...props} />;
}

function PreviewRequest({ url, body, disabled }: PreviewProps) {
  const [result, setResult] = useState<RankingSimulation | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const preview = async () => {
    setLoading(true);
    setError('');
    setResult(null);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        throw new Error(failure.error || `Preview failed (HTTP ${response.status})`);
      }
      setResult((await response.json()) as RankingSimulation);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  };

  // One live region for the component's lifetime: a region inserted together
  // with its content is never announced, so the result below carries no role
  // and only this span's text changes speak. The error path needs no help --
  // `role="alert"` announces on insertion.
  return (
    <div>
      <span role="status" className="sr-only">
        {loading ? 'Previewing ranking impact.' : result ? 'Ranking preview ready.' : ''}
      </span>
      <button
        type="button"
        className="rounded-lg border border-[var(--color-line)] px-3 py-2 text-sm disabled:opacity-50"
        disabled={disabled || loading}
        onClick={() => void preview()}
      >
        {loading ? 'Previewing…' : 'Preview ranking impact'}
      </button>
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--color-bad)]">
          {error}
        </p>
      )}
      {result && <Impact result={result} />}
    </div>
  );
}
