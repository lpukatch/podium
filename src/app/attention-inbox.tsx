'use client';

import { useEffect, useState } from 'react';
import { ATTENTION_GROUPS, ATTENTION_KINDS, type AttentionFinding } from '@/lib/attention';

const button =
  'rounded border border-[var(--color-line)] px-2 py-1 text-sm hover:border-[var(--color-accent)] disabled:opacity-50';

export function AttentionInbox({
  revision,
  onOpenChannel,
  onOpenRanking,
}: {
  revision: number;
  onOpenChannel?: (channelId: number, groupId: number | null) => void;
  onOpenRanking?: () => void;
}) {
  const [findings, setFindings] = useState<AttentionFinding[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [guideUnavailable, setGuideUnavailable] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [limit, setLimit] = useState(30);
  const [updates, setUpdates] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const response = await fetch('/api/attention', { signal: controller.signal });
        const body = (await response.json()) as {
          findings?: AttentionFinding[];
          guideUnavailable?: boolean;
        };
        if (!response.ok || !body.findings) throw new Error('Cannot read attention findings');
        setFindings(body.findings);
        setGuideUnavailable(Boolean(body.guideUnavailable));
        setUnavailable(false);
      } catch {
        if (!controller.signal.aborted) setUnavailable(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [revision, updates]);

  const update = async (
    finding: AttentionFinding,
    action: 'snooze' | 'suppress' | 'restore' | 'soak',
  ) => {
    setBusy(true);
    setMessage('');
    try {
      const soak = action === 'soak';
      const response = await fetch(soak ? '/api/soak' : '/api/attention', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          soak
            ? { scope: 'channels', id: [finding.channelId] }
            : { channelId: finding.channelId, kind: finding.kind, action },
        ),
      });
      const body = (await response.json()) as { queued?: number; error?: string };
      if (!response.ok) throw new Error(body.error ?? 'Cannot update this finding');
      if (soak) setMessage(`Queued ${body.queued ?? 0} streams for a soak.`);
      else setUpdates((value) => value + 1);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Cannot update this finding');
    } finally {
      setBusy(false);
    }
  };

  const active = findings.filter((finding) => Boolean(finding.hidden) === hidden);
  const affected = new Set(active.map((finding) => finding.channelId)).size;

  return (
    <section className="mt-4 space-y-4" aria-label="Attention findings" aria-busy={loading}>
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm">
          {active.length} {hidden ? 'hidden' : 'active'} findings across {affected} channels.
          Channels can appear in more than one group.
        </p>
        <button
          type="button"
          className={button}
          onClick={() => {
            setHidden(!hidden);
            setLimit(30);
          }}
        >
          {hidden ? 'Show active findings' : 'Show hidden findings'}
        </button>
      </div>
      {loading && <p className="text-sm">Reading findings…</p>}
      {unavailable && <p role="alert">Cannot read attention findings.</p>}
      {guideUnavailable && <p className="text-sm">Programme guide data is unavailable.</p>}
      {message && <p role="status">{message}</p>}
      {!loading &&
        !unavailable &&
        Object.entries(ATTENTION_GROUPS).map(([group, title]) => {
          const items = active.filter((finding) => finding.group === group);
          return (
            <div key={group} className="rounded-xl border border-[var(--color-line)] p-4">
              <h3 className="mb-2 font-semibold">
                {title} ({items.length})
              </h3>
              {items.length === 0 && <p className="text-sm">No findings.</p>}
              <ul className="space-y-3">
                {items.slice(0, limit).map((finding) => (
                  <li key={`${finding.channelId}:${finding.kind}`} className="space-y-1">
                    <p className="text-sm">
                      <strong>{finding.channel}</strong>: {ATTENTION_KINDS[finding.kind]}
                    </p>
                    <p className="text-sm text-[var(--color-muted)]">{finding.evidence}</p>
                    <div className="flex flex-wrap gap-2">
                      {onOpenChannel && (
                        <button
                          type="button"
                          className={button}
                          onClick={() => onOpenChannel(finding.channelId, finding.groupId)}
                        >
                          Check channel or edit rules
                        </button>
                      )}
                      {hidden ? (
                        <button
                          type="button"
                          className={button}
                          disabled={busy}
                          onClick={() => void update(finding, 'restore')}
                        >
                          Restore finding
                        </button>
                      ) : (
                        <>
                          {finding.group === 'recommendations' && onOpenRanking && (
                            <button type="button" className={button} onClick={onOpenRanking}>
                              Open ranking preview
                            </button>
                          )}
                          {finding.group === 'reliability' && (
                            <button
                              type="button"
                              className={button}
                              disabled={busy}
                              onClick={() => void update(finding, 'soak')}
                            >
                              Queue soak
                            </button>
                          )}
                          {finding.nextEventAt && (
                            <button
                              type="button"
                              className={button}
                              disabled={busy}
                              onClick={() => void update(finding, 'snooze')}
                            >
                              Snooze until next event
                            </button>
                          )}
                          <button
                            type="button"
                            className={button}
                            disabled={busy}
                            onClick={() => void update(finding, 'suppress')}
                          >
                            Suppress this finding
                          </button>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              {items.length > limit && (
                <button
                  type="button"
                  className={`${button} mt-2`}
                  onClick={() => setLimit(limit + 30)}
                >
                  Show more
                </button>
              )}
            </div>
          );
        })}
    </section>
  );
}
