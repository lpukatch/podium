'use client';

/**
 * The dead list. Until this view existed, a stream's status was reachable
 * only by opening its channel -- fine for one channel, useless for "what is
 * dead right now?" across a catalogue. The data arrives folded and joined
 * from `/api/dead`; this file is presentation only.
 */

import { LoaderCircle } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DeadEntry, DeadResponse } from '@/lib/dead';
import { AttentionInbox } from './attention-inbox';
import { type ProbeProgress, probeChannels, probeNote } from './probe-loop';

const card = 'rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)]';
const btn =
  'rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-2 text-[15px] hover:border-[var(--color-accent)] disabled:opacity-50';
const pill = 'inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap';
const heading = 'text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]';

function ago(ms: number): string {
  const s = Math.max(Math.round((Date.now() - ms) / 1000), 0);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

const n = (value: number) => value.toLocaleString();

function Stat({
  label,
  value,
  text,
  sub,
  tone,
  className = '',
}: {
  label: string;
  value?: number;
  text?: string;
  sub?: string;
  tone?: 'bad';
  className?: string;
}) {
  return (
    <div className={`rounded-lg border border-[var(--color-line)] p-3 ${className}`}>
      <div
        className={`text-2xl font-semibold tabular-nums ${
          tone === 'bad' ? 'text-[var(--color-bad)]' : ''
        }`}
      >
        {text ?? n(value ?? 0)}
      </div>
      <div className="text-sm text-[var(--color-muted)]">{label}</div>
      {sub && <div className="text-xs tabular-nums text-[var(--color-muted)]">{sub}</div>}
    </div>
  );
}

function ChannelChip({ c }: { c: DeadEntry['channels'][number] }) {
  return (
    <span
      className={`${pill} max-w-full truncate align-middle ${
        c.rank === 1
          ? 'bg-[var(--color-bad)] text-[var(--color-on-bad)]'
          : 'border border-[var(--color-line)] text-[var(--color-muted)]'
      }`}
      title={`Serves this ${c.rank === 1 ? 'first' : `#${c.rank}`} on ${c.name}`}
    >
      {c.name} #{c.rank}
    </span>
  );
}

export function DeadView({
  onOpenChannel,
  onOpenRanking,
  onChanged,
}: {
  onOpenChannel?: (channelId: number, groupId: number | null, action?: 'check') => void;
  onOpenRanking?: () => void;
  onChanged?: () => Promise<void> | void;
}) {
  const [data, setData] = useState<DeadResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [attentionRevision, setAttentionRevision] = useState(0);

  // Probing state for the channels carrying dead streams
  const [probing, setProbing] = useState(false);
  const [probeProgress, setProbeProgress] = useState<ProbeProgress | null>(null);
  const [probeResultNote, setProbeResultNote] = useState<{ text: string; bad: boolean } | null>(
    null,
  );
  const [autoApply, setAutoApply] = useState(true);
  // The effective dry run, read once from `/api/settings`. Null until known,
  // so a slow answer never shows a promise the page cannot keep.
  const [dryRun, setDryRun] = useState<boolean | null>(null);
  // Arms the inline confirm for Check all while "Apply reorders" is on. The
  // check-only path never arms it, and unchecking the box disarms whatever is
  // showing -- the confirm's own sentence points there.
  const [confirmingProbe, setConfirmingProbe] = useState(false);
  const probeAbortRef = useRef<AbortController | null>(null);

  // Soaking state for the channels carrying dead streams
  const [soaking, setSoaking] = useState(false);
  const [soakNote, setSoakNote] = useState<{ text: string; bad: boolean } | null>(null);

  // No polling: verdicts turn over on the worker's cadence (minutes to hours,
  // with the dead backoff stretching the dead ones further), not second by
  // second. A Refresh button answers "did the pass that is running change
  // anything" without a ticker running against a number that never moves.
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetch('/api/dead');
      const body = (await resp.json()) as DeadResponse & { error?: string };
      if (!resp.ok || body.error) {
        setError(body.error ?? 'Cannot read dead streams');
      } else {
        setError(null);
        setData(body);
        setAttentionRevision((revision) => revision + 1);
      }
    } catch {
      setError('Cannot reach Podium');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // "Apply reorders" is inert under a dry run -- the server refuses every
  // apply -- and saying nothing made the checkbox a lie of omission: the
  // operator ticks it, runs the list, and the only report is an apply-failed
  // count that looks like a breakage. The effective value, not the booted one:
  // Settings can have turned the dry run off since boot.
  useEffect(() => {
    void (async () => {
      try {
        const resp = await fetch('/api/settings');
        const body = (await resp.json()) as { effective?: { dryRun?: boolean } };
        if (resp.ok && typeof body.effective?.dryRun === 'boolean')
          setDryRun(body.effective.dryRun);
      } catch {
        // Advisory only; the probe works either way.
      }
    })();
  }, []);

  useEffect(() => {
    return () => {
      if (probeAbortRef.current) {
        probeAbortRef.current.abort();
      }
    };
  }, []);

  const cancelProbe = useCallback(() => {
    if (probeAbortRef.current) {
      probeAbortRef.current.abort();
    }
  }, []);

  // `data.channels` is already exactly the affected set: the fold only lists
  // channels with a dead or black stream on them. Probing one re-probes every
  // stream the channel carries, so this loop is how every dead verdict in the
  // list gets refreshed at once.
  const startProbe = async () => {
    if (!data) return;
    const targets = data.channels;
    if (targets.length === 0) return;

    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbing(true);
    setProbeResultNote(null);
    setSoakNote(null);

    const outcome = await probeChannels(targets, {
      signal: controller.signal,
      autoApply,
      onProgress: setProbeProgress,
    });
    setProbeResultNote(probeNote(outcome, { dryRun: dryRun === true }));

    setProbing(false);
    setProbeProgress(null);
    probeAbortRef.current = null;
    await load();
    if (onChanged) await onChanged();
  };

  const queueSoak = async () => {
    if (!data) return;
    const targets = data.channels;
    if (targets.length === 0) return;
    setSoaking(true);
    setSoakNote(null);
    setProbeResultNote(null);

    try {
      const resp = await fetch('/api/soak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'channels',
          id: targets.map((c) => c.id),
        }),
      });
      const body = (await resp.json()) as {
        queued?: number;
        skippedDead?: number;
        error?: string;
      };
      if (!resp.ok || body.error) {
        setSoakNote({
          text: `Cannot queue soak: ${body.error ?? `HTTP ${resp.status}`}`,
          bad: true,
        });
        return;
      }
      setSoakNote({
        text:
          `Queued ${body.queued} stream(s) to soak` +
          ((body.skippedDead ?? 0) > 0
            ? `; left out ${body.skippedDead} that were dead at their last check`
            : '') +
          ' (runs when worker has spare capacity).',
        bad: false,
      });
    } catch (e) {
      setSoakNote({ text: `Cannot queue soak: ${String(e)}`, bad: true });
    } finally {
      setSoaking(false);
    }
  };

  if (error) {
    return (
      <div className={`${card} m-5 border-[var(--color-bad)] p-5`}>
        <h3 className="font-semibold text-[var(--color-bad)]">Cannot read dead streams</h3>
        <p className="mt-1.5 text-sm text-[var(--color-muted)]">{error}</p>
        <button type="button" className={`${btn} mt-4`} onClick={() => void load()}>
          Retry
        </button>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="m-5 flex items-center gap-3 p-5 text-[var(--color-muted)]">
        <LoaderCircle className="h-5 w-5 animate-spin" aria-hidden="true" />
        Reading the probe cache…
      </div>
    );
  }

  const { totals } = data;
  const nothing = totals.dead === 0 && totals.black === 0 && totals.orphans === 0;

  return (
    <div className="p-5">
      <div className={`${card} p-5`}>
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-xl font-semibold">Needs attention</h2>
          <span className="text-sm text-[var(--color-muted)]">
            channel data as of {ago(data.fetchedAt)}
          </span>
          <span className="flex-1" />
          <button type="button" className={btn} disabled={loading} onClick={() => void load()}>
            {loading && (
              <LoaderCircle className="mr-1 inline h-4 w-4 animate-spin" aria-hidden="true" />
            )}
            {loading ? 'Refreshing' : 'Refresh'}
          </button>
        </div>
        <p className="mt-1.5 text-sm text-[var(--color-muted)]">
          Use findings to check playback, review coverage, and compare backups.
        </p>
        {data.cacheUnavailable && (
          <p className="mt-2 text-sm text-[var(--color-warn)]">
            The probe cache could not be read: nothing is listed because nothing is known.
          </p>
        )}
      </div>

      <AttentionInbox
        revision={attentionRevision}
        onOpenChannel={onOpenChannel}
        onOpenRanking={onOpenRanking}
      />
      <h3 className="mt-6 text-lg font-semibold">Dead stream verdicts</h3>
      {data.guideUnavailable && (
        <p className="mt-1 text-sm text-[var(--color-warn)]">
          The programme guide is unavailable. Cached event verdicts are included.
        </p>
      )}
      {data.excludedEventStreams > 0 && (
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Hidden event streams: {n(data.excludedEventStreams)}. The event is off air, still in its
          kickoff grace period, or the last check predates kickoff.
        </p>
      )}
      {nothing ? (
        <div className={`${card} mt-4 p-5`}>
          <h3 className={heading}>No dead streams listed</h3>
          <p className="mt-1.5 text-sm text-[var(--color-muted)]">
            {data.excludedEventStreams > 0
              ? 'The worker rechecks event streams only during their scheduled check windows.'
              : 'The worker keeps rechecking on its usual schedule.'}
          </p>
        </div>
      ) : (
        <>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <Stat label="Dead" value={totals.dead} tone={totals.dead > 0 ? 'bad' : undefined} />
            <Stat label="Black screen" value={totals.black} />
            <Stat
              label="Served first"
              value={totals.channelsServedFirst}
              tone={totals.channelsServedFirst > 0 ? 'bad' : undefined}
              sub={`of ${n(totals.channelsAffected)} channels with dead streams`}
            />
            <Stat
              label="Orphaned verdicts"
              value={totals.orphans}
              sub="streams gone from the catalogue"
            />
            {/* Five tiles in a grid of two or three leave a hole; the last one
                takes up the slack until the row is wide enough for all five. */}
            <Stat
              className="col-span-2 lg:col-span-1"
              label="Worst streak"
              value={totals.worstStreak}
              sub={
                totals.oldestProbedAt ? `oldest checked ${ago(totals.oldestProbedAt)}` : undefined
              }
            />
          </div>

          <div className={`${card} mt-4 p-5`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className={heading}>
                  Channels with dead streams ({n(totals.channelsAffected)})
                </h3>
                <p className="mt-1 text-sm text-[var(--color-muted)]">
                  {totals.channelsAffected > 0
                    ? 'Check all rechecks the streams on the channels listed here.'
                    : 'No channels match the dead verdicts shown here.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {probing ? (
                  <>
                    <button
                      type="button"
                      onClick={cancelProbe}
                      className={`${btn} border-[var(--color-bad)] text-[var(--color-bad)]`}
                    >
                      Cancel check
                    </button>
                    <span className="flex items-center gap-2 text-sm text-[var(--color-muted)]">
                      <LoaderCircle
                        className="h-4 w-4 animate-spin text-[var(--color-accent)]"
                        aria-hidden="true"
                      />
                      {probeProgress
                        ? `Checking channel ${probeProgress.current} of ${probeProgress.total}: ${probeProgress.channelName} (${probeProgress.probed} checked${probeProgress.dead > 0 ? `, ${probeProgress.dead} dead` : ''}${probeProgress.applied > 0 ? `, ${probeProgress.applied} applied` : ''})…`
                        : 'Preparing to check…'}
                    </span>
                  </>
                ) : (
                  <>
                    {/* The checkbox stays rendered through the two-step confirm
                       below: the confirm's escape hatch is "untick Apply
                       reorders", and an instruction to untick a box that the
                       confirm hid is not an escape hatch. Unticking collapses
                       the confirm back to the plain button. */}
                    <label className="flex cursor-pointer items-center gap-1.5 text-sm text-[var(--color-muted)]">
                      <input
                        type="checkbox"
                        checked={autoApply}
                        onChange={(e) => setAutoApply(e.target.checked)}
                        className="contrast-checkbox h-4 w-4 shrink-0"
                      />
                      Apply reorders
                    </label>
                    {confirmingProbe && autoApply ? (
                      /* One click was one click too few for this button. With
                         "Apply reorders" ticked -- the default -- Check all both
                         checks every channel and writes each verdict's order to
                         Dispatcharr. So it gets the same inline two-step the Danger Zone, the
                         soak card and the Teamarr push use, naming what it
                         writes. Untick the box and checking is safe and
                         repeatable, which is what the button says it is again. */
                      <>
                        <span className="max-w-[60ch] text-sm text-[var(--color-muted)]">
                          Check all {totals.channelsAffected} channel(s) and write each verdict's
                          order to Dispatcharr? Reorder history cannot undo changes to stream
                          membership. Untick <b>Apply reorders</b> to check without writing.
                        </span>
                        <button
                          type="button"
                          className={`${btn} !border-[var(--color-bad)] !bg-[var(--color-bad)] !text-[var(--color-on-bad)]`}
                          onClick={() => {
                            setConfirmingProbe(false);
                            void startProbe();
                          }}
                        >
                          Check and apply
                        </button>
                        <button
                          type="button"
                          className={btn}
                          onClick={() => setConfirmingProbe(false)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={totals.channelsAffected === 0 || soaking}
                          onClick={() =>
                            void (autoApply && totals.channelsAffected > 0
                              ? setConfirmingProbe(true)
                              : startProbe())
                          }
                          className={btn}
                          title={
                            totals.channelsAffected === 0
                              ? 'No channel has a dead or black stream'
                              : `Check all ${totals.channelsAffected} channel(s) carrying dead or black streams`
                          }
                        >
                          Check all ({n(totals.channelsAffected)})
                        </button>
                        <button
                          type="button"
                          disabled={totals.channelsAffected === 0 || soaking}
                          onClick={() => void queueSoak()}
                          className={btn}
                          title={
                            totals.channelsAffected === 0
                              ? 'No channel has a dead or black stream'
                              : `Queue soaks for streams on ${totals.channelsAffected} channel(s)`
                          }
                        >
                          {soaking && (
                            <LoaderCircle
                              className="mr-1 inline h-4 w-4 animate-spin"
                              aria-hidden="true"
                            />
                          )}
                          {soaking ? 'Queueing soak…' : `Soak all (${n(totals.channelsAffected)})`}
                        </button>
                      </>
                    )}
                  </>
                )}
              </div>
            </div>
            {dryRun && autoApply && (
              <p className="mt-2 text-sm text-[var(--color-warn)]">
                Dry run is on in Settings, so nothing here will be written: Apply reorders will be
                refused on every channel and only the verdicts will refresh. Turn it off in Settings
                first if you want the reorders applied.
              </p>
            )}
            {probeResultNote && (
              <p
                className={`mt-2 text-sm ${
                  probeResultNote.bad ? 'text-[var(--color-bad)]' : 'text-[var(--color-accent)]'
                }`}
              >
                {probeResultNote.text}
              </p>
            )}
            {soakNote && (
              <p
                className={`mt-2 text-sm ${
                  soakNote.bad ? 'text-[var(--color-bad)]' : 'text-[var(--color-accent)]'
                }`}
              >
                {soakNote.text}
              </p>
            )}
          </div>

          {data.providers.length > 0 && (
            <div className={`${card} mt-4 p-5`}>
              <h3 className={heading}>By provider</h3>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-[var(--color-muted)]">
                      <th className="py-1 pr-4 font-medium">Provider</th>
                      <th className="py-1 pr-4 text-right font-medium">Dead</th>
                      <th className="py-1 pr-4 text-right font-medium">Black</th>
                      <th className="py-1 text-right font-medium">Streams</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.providers.map((p) => (
                      <tr key={p.id} className="border-t border-[var(--color-line)]">
                        <td className="py-1.5 pr-4">{p.name}</td>
                        <td className="py-1.5 pr-4 text-right tabular-nums">
                          {p.dead > 0 ? (
                            <span className="text-[var(--color-bad)]">{n(p.dead)}</span>
                          ) : (
                            0
                          )}
                        </td>
                        <td className="py-1.5 pr-4 text-right tabular-nums">{n(p.black)}</td>
                        <td className="py-1.5 text-right tabular-nums text-[var(--color-muted)]">
                          {n(p.streams)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className={`${card} mt-4 p-5`}>
            <h3 className={heading}>
              Streams{' '}
              <span className="ml-1 font-normal normal-case tracking-normal text-[var(--color-muted)]">
                {n(data.entryTotal)} dead or black
                {data.truncated ? ` · showing the worst ${n(data.entries.length)}` : ''}
              </span>
            </h3>
            <ul className="mt-2">
              {data.entries.map((e) => (
                <li
                  key={e.streamId}
                  className="flex flex-wrap items-start gap-3 border-b border-[var(--color-line)] py-3 last:border-0"
                >
                  <span className="min-w-0 flex-1">
                    <span className="mono block break-all text-sm">{e.name}</span>
                    <span className="mt-1 block text-sm text-[var(--color-muted)]">
                      {e.provider} ·{' '}
                      <span className="text-[var(--color-bad)]">
                        {e.status === 'black' ? 'black screen' : 'dead'}
                      </span>
                      {e.status === 'black' && e.height > 0 ? ` · ${e.height}p` : ''}
                      {` · checked ${ago(e.probedAt)}`}
                      {e.status === 'dead' && e.deadStreak >= 2
                        ? ` · dead for ${n(e.deadStreak)} checks`
                        : ''}
                    </span>
                    {e.error && (
                      <span className="mono mt-0.5 block truncate text-xs text-[var(--color-muted)]">
                        {e.error}
                      </span>
                    )}
                  </span>
                  {/* Not flex-none: the row wraps this onto its own line on a
                      phone, and at its unshrinkable max-content width -- every
                      chip side by side -- it pushed the page 240px sideways. */}
                  <span className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1">
                    {e.channels.map((c) =>
                      onOpenChannel ? (
                        <button
                          key={`${e.streamId}-${c.id}`}
                          type="button"
                          className="max-w-[220px] truncate"
                          onClick={() => onOpenChannel(c.id, c.groupId)}
                        >
                          <ChannelChip c={c} />
                        </button>
                      ) : (
                        <span key={`${e.streamId}-${c.id}`} className="max-w-[220px] truncate">
                          <ChannelChip c={c} />
                        </span>
                      ),
                    )}
                    {e.channels.length === 0 && (
                      <span className="text-xs text-[var(--color-muted)]">on no channel</span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}
