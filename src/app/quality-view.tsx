'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';

/**
 * Types come from the modules that produce them, never re-declared here.
 *
 * Every interface below used to be a hand-copied mirror of a library type. The
 * copies compiled whatever the server actually sent, so a field renamed in
 * `quality.ts` or `teamarr.ts` reached this file as a silent `undefined` at
 * runtime rather than as a type error at build time -- which is the one job the
 * type checker was there to do. `import type` is erased entirely, so nothing
 * here reaches the browser bundle; only `MAX_TIER_ACCOUNT_SHARE` is a real
 * import, and `quality.ts` pulls in nothing but pure functions.
 */
import type { MinerGuard, MinerReport } from '@/lib/miner';
import type {
  Effect,
  LabelAccuracy,
  QualityProfile,
  RulesExport,
  ScopeSummary,
} from '@/lib/quality';
import { MAX_TIER_ACCOUNT_SHARE } from '@/lib/quality';
import { QUALITY_FIT_DEFAULTS } from '@/lib/quality-fit-defaults';
import type { StoredRuleCheckRow, StoredRuleMiss } from '@/lib/store';
import type { RuleCheck } from '@/lib/teamarr';
import type { MatchCoverage } from '@/lib/teamarr-match';
import type { TeamarrPenaltyPreview } from '@/lib/teamarr-penalty-preview';
import { SummaryBar } from './summary-bar';
import {
  isPendingPenalty,
  type PenaltyStatus,
  TeamarrPenaltyStatus,
} from './teamarr-penalty-status';

type ManualRuleCheck = RuleCheck & { penaltyPreview?: TeamarrPenaltyPreview };

/** What `/api/quality-profile` returns: the profile, with the miner's findings. */
type Profile = QualityProfile & {
  miner?: MinerReport;
  discriminatingRegex?: RulesExport['podium']['discriminatingRegex'];
  /** The fit the server actually applied, from the settings. */
  fit?: { minSamples: number; pointsPerMbps: number };
};

/** What `GET /api/rule-check` returns. */
interface CheckHistory {
  rulesUploadedAt: number | null;
  ruleCount: number;
  history: StoredRuleCheckRow[];
  latest: StoredRuleMiss[];
}

/** How a rule set scored, in the terms two of them are compared on. */
interface SyncScore {
  channels: number;
  agreed: number;
  deadFirst: number;
  gapKbps: number;
}

/** What one push did, including the ones that declined to write. */
interface SyncOutcome {
  at: number;
  pushed: boolean;
  /** Nothing was wrong; the guard could not see enough channels to say so. */
  deferred?: boolean;
  reason?: string;
  error?: string;
  rules?: { existing: number; generated: number; replaced: number; total: number };
  before?: SyncScore;
  after?: SyncScore;
  approximate?: boolean;
  /** Stats coverage across what Teamarr scores, split by how it attached each stream. */
  coverage?: MatchCoverage;
  /** That coverage in a sentence, when there is a skew worth naming. */
  skew?: string;
}

/** What `GET /api/teamarr-sync` returns. */
interface SyncStatus {
  configured: boolean;
  scheduled: boolean;
  everyMs?: number;
  minSamples?: number;
  minChannels?: number;
  /** The last attempt deferred, so `nextAt` is a retry rather than the cadence. */
  deferred?: boolean;
  /** When a push was last *attempted* — successes, refusals and failures alike. */
  lastAttemptAt?: number | null;
  /** When the schedule fires next, or null when nothing is scheduled. */
  nextAt?: number | null;
  penalties?: PenaltyStatus[];
  penaltiesEnabled?: boolean;
  penaltyAudit?: { checkedAt: number; status: string };
  last?: SyncOutcome | null;
}

/**
 * What the last push did.
 *
 * The refusals matter more than the successes here: a declined push leaves
 * Teamarr byte-identical, so without this the operator cannot tell a scheduled
 * sync that ran and chose not to act from one that never ran.
 */
function SyncReport({ outcome }: { outcome: SyncOutcome }) {
  const when = new Date(outcome.at).toLocaleString();
  const tone = outcome.error
    ? 'text-[var(--color-bad)]'
    : outcome.pushed
      ? 'text-[var(--color-good)]'
      : 'text-[var(--color-muted)]';
  const headline = outcome.error
    ? `Failed — ${outcome.error}`
    : outcome.pushed
      ? `Pushed ${outcome.rules?.total ?? 0} rules`
      : (outcome.reason ?? 'Nothing written');
  return (
    <div className="mt-3 rounded-lg border border-[var(--color-line)] p-3 text-sm">
      <div className={tone}>{headline}</div>
      <div className={`mt-1 text-xs ${muted}`}>{when}</div>
      {outcome.rules && (
        <div className={`mt-2 text-xs ${muted}`}>
          {outcome.rules.existing} of yours kept · {outcome.rules.generated} from Podium ·{' '}
          {outcome.rules.replaced} updated in place
        </div>
      )}
      {outcome.before && outcome.after && (
        <table className="mt-2 text-xs">
          <thead>
            <tr className={muted}>
              <th className="pr-4 text-left font-normal" />
              <th className="pr-4 text-right font-normal">Now</th>
              <th className="text-right font-normal">Proposed</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="pr-4">Agreed</td>
              <td className="pr-4 text-right tabular-nums">
                {outcome.before.agreed}/{outcome.before.channels}
              </td>
              <td className="text-right tabular-nums">
                {outcome.after.agreed}/{outcome.after.channels}
              </td>
            </tr>
            <tr>
              <td className="pr-4">Dead first</td>
              <td className="pr-4 text-right tabular-nums">{outcome.before.deadFirst}</td>
              <td className="text-right tabular-nums">{outcome.after.deadFirst}</td>
            </tr>
            <tr>
              <td className="pr-4">Bitrate lost</td>
              <td className="pr-4 text-right tabular-nums">{outcome.before.gapKbps} kbps</td>
              <td className="text-right tabular-nums">{outcome.after.gapKbps} kbps</td>
            </tr>
          </tbody>
        </table>
      )}
      {outcome.skew && (
        <p className={`mt-2 max-w-[60ch] text-xs ${muted}`}>
          {outcome.skew}. A <code>stats_metric</code> rule only sorts the streams Teamarr holds a
          reading for, so the wider that split, the more a bitrate rule is scoring how a stream was
          attached rather than how good it is.
        </p>
      )}
      {outcome.approximate && (
        <p className={`mt-2 max-w-[60ch] text-xs ${muted}`}>
          Approximate: the set carries rules this cannot evaluate — see the rule check for which.
          Both columns are scored the same way, so the comparison still holds.
        </p>
      )}
    </div>
  );
}

const card = 'rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)]';
const btn =
  'rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-2 text-[15px] hover:border-[var(--color-accent)] disabled:opacity-50';
const muted = 'text-[var(--color-muted)]';

/** kbps as the operator thinks of it: Mbps once it stops being a small number. */
export function rate(kbps: number): string {
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
  return `${Math.round(kbps)} kbps`;
}

export function signed(kbps: number): string {
  return `${kbps > 0 ? '+' : kbps < 0 ? '−' : ''}${rate(Math.abs(kbps))}`;
}

/**
 * A delta's colour, on the one scale the whole view shares.
 *
 * Deliberately not a red/green pair keyed on the sign alone: nearly every
 * effect is non-zero by a few kbps, and painting a +40kbps account green next
 * to a +3000kbps group green says the two are the same kind of finding. The
 * threshold is where a delta starts being worth acting on.
 */
export function tone(kbps: number): string {
  if (kbps >= 500) return 'text-[var(--color-accent)]';
  if (kbps <= -500) return 'text-[var(--color-bad)]';
  return muted;
}

/**
 * The scope in a sentence.
 *
 * Written out rather than shown as three fields because the rules compose in a
 * way a field list does not say: the excludes are a veto over the other two,
 * and someone reading "events" beside "*VOD*" has no way to know which wins.
 */
export function describeScope(scope: ScopeSummary): string {
  const parts: string[] = [];
  if (scope.eventOnly) parts.push('channels in groups set to after EPG start or assigned');
  if (scope.include.length > 0) parts.push(`groups matching ${scope.include.join(', ')}`);
  const admitted = parts.length > 0 ? parts.join(', or ') : 'every check';
  return scope.exclude.length > 0
    ? `Learning from ${admitted} — except groups matching ${scope.exclude.join(', ')}.`
    : `Learning from ${admitted}.`;
}

/** Why samples were left out, as counted rows, most explicable first. */
export function scopeDrops(scope: ScopeSummary): Array<{ label: string; count: number }> {
  return [
    { label: 'excluded by pattern', count: scope.excluded },
    { label: 'not an event channel', count: scope.notEvent },
    { label: 'matched no include pattern', count: scope.notIncluded },
    { label: 'checked before the scope was recorded', count: scope.unrecorded },
  ].filter((row) => row.count > 0);
}

function ago(at: number): string {
  const hours = (Date.now() - at) / 3_600_000;
  if (hours < 1) return 'under an hour ago';
  if (hours < 48) return `${Math.round(hours)}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * The same, forwards.
 *
 * A time already past reads as "due now" rather than as a negative interval:
 * the worker checks on its heartbeat, so a run a minute overdue is not late,
 * it is about to happen.
 */
function until(at: number): string {
  const hours = (at - Date.now()) / 3_600_000;
  if (hours <= 0) return 'due now';
  if (hours < 1) return 'in under an hour';
  if (hours < 48) return `in ${Math.round(hours)}h`;
  return `in ${Math.round(hours / 24)}d`;
}

function PenaltyPreview({ preview }: { preview: TeamarrPenaltyPreview }) {
  return (
    <details className="mt-3 text-sm">
      <summary>
        Temporary Teamarr penalty preview · {preview.candidates.filter(({ rule }) => rule).length}{' '}
        simulated
      </summary>
      <p className={muted}>
        {preview.points} points once per confirmed stream. This preview sends no rules to Teamarr
        and does not change playback. Rankings show estimated score order from cached measurements;
        priority bands, scoped rules, pins and Teamarr&apos;s tie-breaks can change the actual
        order.
      </p>
      <p className={muted}>
        Dispatcharr snapshot at {new Date(preview.catalogueAt).toLocaleString()}.
      </p>
      {preview.managementEstimated && (
        <p className={muted}>Channel ownership estimated from Podium&apos;s group policies.</p>
      )}
      <p className={muted}>{preview.inventoryNote}</p>
      {preview.restrictions === null ? (
        <p>Live Teamarr ordering restrictions could not be verified.</p>
      ) : (
        preview.restrictions.length > 0 && <p>{preview.restrictions.join(' ')}</p>
      )}
      {preview.candidates.length === 0 && <p>No current confirmed loops or freezes found.</p>}
      <ul className="mt-2 space-y-2">
        {preview.candidates.map(
          ({ stream, faults, rule, issues, duplicates, assignments, automationIssues }) => (
            <li key={stream.id}>
              <strong>{stream.name}</strong> · {stream.provider} #{stream.id} · {faults.join(', ')}
              {rule ? (
                <p className="break-all">
                  Simulated regex: <code>{rule.value}</code>
                </p>
              ) : (
                <p>Penalty not simulated. {issues.join(' ')}</p>
              )}
              {automationIssues.length > 0 && <p>{automationIssues.join(' ')}</p>}
              {duplicates.length > 0 && (
                <p>
                  Other streams with this name:{' '}
                  {duplicates
                    .map(({ id, name, provider }) => `${name} (${provider} #${id})`)
                    .join(', ')}
                  .
                </p>
              )}
              <ul className="ml-4 list-disc">
                {assignments.map(
                  ({ id, name, programme, issues, owner, nextLiveAt, usesStream, blocks }) => (
                    <li key={id}>
                      {name} #{id} ·{' '}
                      {owner === 'teamarr'
                        ? 'Teamarr-owned'
                        : owner === 'outside-teamarr'
                          ? 'Outside Teamarr'
                          : 'Ownership unverified'}
                      {!usesStream && ' · same-name feed'}
                      {programme && ` · ${programme}`}
                      {nextLiveAt !== undefined &&
                        ` · Next live event: ${new Date(nextLiveAt).toLocaleString()}`}
                      {issues.length > 0 && ` · ${issues.join(' ')}`}
                      {blocks.length > 0 && <p>{blocks.join(' ')}</p>}
                    </li>
                  ),
                )}
              </ul>
            </li>
          ),
        )}
      </ul>
      {preview.ranking.length > 0 && (
        <>
          <h4 className="mt-3 font-medium">Estimated rankings</h4>
          <ul className="mt-2 space-y-2">
            {preview.ranking.map(({ channelId, name, catalogueFirst, before, after, note }) => (
              <li key={channelId}>
                <strong>{name}</strong> · Dispatcharr had #{catalogueFirst} first.
                {note && <p>{note}</p>}
                {before.length > 0 && (
                  <>
                    <p>
                      Before:{' '}
                      {before.map((row) => `${row.name} #${row.id} (${row.points})`).join(' → ')}
                    </p>
                    <p>
                      After:{' '}
                      {after.map((row) => `${row.name} #${row.id} (${row.points})`).join(' → ')}
                    </p>
                  </>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}

/**
 * What Podium has learned about stream quality by provenance, and the export
 * that hands it to Teamarr.
 *
 * The group table leads because it is the strongest thing here: a group's
 * effect routinely spans thousands of kbps where an account's spans tens, so it
 * is both the most useful row to read and the most valuable rule to ship.
 */
export function QualityView() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showAudio, setShowAudio] = useState(false);
  const [showThin, setShowThin] = useState(false);
  // A preview, never a saved setting. The cost of a scope that is too narrow is
  // invisible from inside it -- a smaller table looks like a quieter install --
  // so the answer to "what am I not being shown" has to be one click away.
  const [ungated, setUngated] = useState(false);
  const [merging, setMerging] = useState(false);
  const [merged, setMerged] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [confirmingSync, setConfirmingSync] = useState(false);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<ManualRuleCheck | null>(null);
  const [history, setHistory] = useState<CheckHistory | null>(null);

  // The fit numbers arrive with the profile rather than being typed here. They
  // were boxes on this tab once, and the trouble was not that people typed into
  // them -- it was that the scheduled push to Teamarr never saw the typing: it
  // fitted at the defaults whatever this page showed. Both paths now read the
  // settings (`PODIUM_QUALITY_MIN_SAMPLES`, `PODIUM_QUALITY_POINTS_PER_MBPS`),
  // and the server echoes what it actually used so the dimming below matches
  // the fit rather than a local guess. Until the profile lands, the fallback is
  // the shared constant, not a literal that could drift from the schema.
  const fit = profile?.fit ?? QUALITY_FIT_DEFAULTS;

  const load = useCallback(async (open: boolean) => {
    setLoading(true);
    try {
      const resp = await fetch(
        `/api/quality-profile${open ? '?eventOnly=0&include=&exclude=' : ''}`,
      );
      const body = await resp.json();
      if (!resp.ok || body.error) {
        setError(String(body.error ?? `HTTP ${resp.status}`));
        return;
      }
      setError('');
      setProfile(body as Profile);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(ungated);
  }, [load, ungated]);

  const loadHistory = useCallback(async () => {
    try {
      const resp = await fetch('/api/rule-check');
      const body = await resp.json();
      if (resp.ok && !body.error) setHistory(body as CheckHistory);
    } catch {
      // The stored view is an extra; failing to read it must not take the page
      // down with it.
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // The export carries the scope being previewed, so the file always describes
  // the table it was downloaded from. Handing over rules fitted on a population
  // the page was not showing is the one way this feature could lie outright.
  // The fit numbers are deliberately not sent: the settings are the single
  // source, so what is downloaded is what a push would push.
  const query = ungated ? 'eventOnly=0&include=&exclude=' : '';

  const loadSync = useCallback(async () => {
    try {
      const resp = await fetch('/api/teamarr-sync');
      const body = await resp.json();
      if (resp.ok && !body.error) setSync(body as SyncStatus);
    } catch {
      // The panel is an extra; failing to read it must not take the page down.
    }
  }, []);

  useEffect(() => {
    void loadSync();
  }, [loadSync]);
  const watchPenalties = Boolean(sync?.penaltiesEnabled || sync?.penalties?.some(isPendingPenalty));
  useEffect(() => {
    if (!watchPenalties) return;
    const timer = setInterval(() => void loadSync(), 15_000);
    return () => clearInterval(timer);
  }, [loadSync, watchPenalties]);

  /**
   * Push straight to Teamarr, or preview what a push would do.
   *
   * The preview is the point of having two buttons. A scheduled push runs
   * unattended and can decline, and "what would tonight do" is not a question
   * you can answer by doing it.
   */
  const pushToTeamarr = async (dryRun: boolean) => {
    setSyncing(true);
    setError('');
    try {
      const resp = await fetch(`/api/teamarr-sync?${dryRun ? 'dryRun=1' : ''}`, { method: 'POST' });
      const body = await resp.json();
      if (!resp.ok || body.error) {
        setError(String(body.error ?? `HTTP ${resp.status}`));
        return;
      }
      setSync((prev: SyncStatus | null) => ({
        ...(prev ?? { configured: true, scheduled: false }),
        last: body,
      }));
      if (!dryRun) void loadSync();
    } catch (e) {
      setError(String(e));
    } finally {
      setSyncing(false);
    }
  };

  /**
   * Merge Podium's rules into the file Teamarr exported.
   *
   * Teamarr's import replaces its whole rule set, so handing over a bare
   * export deletes every hand-written rule on the instance. Doing the merge
   * behind a file picker rather than documenting a curl is the difference
   * between a feature and a trap.
   */
  const mergeInto = async (file: File) => {
    setMerging(true);
    setMerged('');
    try {
      const resp = await fetch(`/api/quality-profile${query ? `?${query}` : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: await file.text(),
      });
      const text = await resp.text();
      if (!resp.ok) {
        setError(String(JSON.parse(text).error ?? `HTTP ${resp.status}`));
        return;
      }
      const body = JSON.parse(text) as { podium?: { merged?: Record<string, number> } };
      const stats = body.podium?.merged;
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'stream-ordering-rules.json';
      link.click();
      URL.revokeObjectURL(url);
      setError('');
      setMerged(
        stats
          ? `${stats.existing} of your rules kept, ${stats.generated} from Podium, ` +
              `${stats.replaced} updated in place.`
          : 'Merged.',
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setMerging(false);
    }
  };

  /**
   * Score the rules Teamarr is running against what Podium has measured.
   *
   * Reads only cached verdicts, so it can be run after every edit -- which is
   * the whole point: a scoring rule is otherwise unfalsifiable, and the only
   * visible consequence of a wrong one is which stream somebody gets weeks
   * later.
   */
  const checkAgainst = async (file: File) => {
    setChecking(true);
    setCheck(null);
    try {
      const resp = await fetch('/api/rule-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: await file.text(),
      });
      const body = await resp.json();
      if (!resp.ok || body.error) {
        setError(String(body.error ?? `HTTP ${resp.status}`));
        return;
      }
      setError('');
      setCheck(body as ManualRuleCheck);
      void loadHistory();
    } catch (e) {
      setError(String(e));
    } finally {
      setChecking(false);
    }
  };

  const buckets = useMemo(() => {
    if (!profile) return [];
    // Below the floor by default. An install of any size has hundreds of
    // one- and two-sample buckets -- a provider's every fixture group, each
    // probed once -- and listing them all buries the forty that count under
    // three hundred that do not.
    return profile.buckets.filter(
      (b) => (showAudio || !b.audioOnly) && (showThin || b.samples >= fit.minSamples),
    );
  }, [profile, showAudio, showThin, fit.minSamples]);

  const hidden = (profile?.buckets.length ?? 0) - buckets.length;

  const counted =
    profile?.buckets.filter((b) => b.samples >= fit.minSamples && !b.audioOnly).length ?? 0;

  const drops = profile ? scopeDrops(profile.scope) : [];

  if (loading && !profile) {
    return <p className={`p-5 ${muted}`}>Loading…</p>;
  }

  if (error && !profile) {
    return <p className="p-5 text-[var(--color-bad)]">{error}</p>;
  }

  if (profile && profile.totalSamples === 0 && profile.recordedSamples === 0) {
    return (
      <div className={`m-5 p-5 ${card}`}>
        <h2 className="text-lg">Nothing measured yet</h2>
        <p className={`mt-2 text-sm ${muted}`}>
          This fills in as passes run, including dry-run passes. No extra probing is needed. A few
          days is usually enough for the first buckets to clear the sample floor.
        </p>
      </div>
    );
  }

  // Samples exist and the gate took all of them. Distinguished from having no
  // samples at all because the two look identical on the page and are fixed in
  // opposite ways -- one by waiting, one by widening the scope.
  if (profile && profile.totalSamples === 0) {
    return (
      <div className={`m-5 p-5 ${card}`}>
        <h2 className="text-lg">Nothing in scope</h2>
        <p className={`mt-2 max-w-[75ch] text-sm ${muted}`}>
          {profile.recordedSamples.toLocaleString()} samples are held, and the scope admits none of
          them. {describeScope(profile.scope)}{' '}
          {profile.scope.unrecorded > 0 && (
            <>
              {profile.scope.unrecorded.toLocaleString()} were checked before Podium recorded which
              channel a check was for, so their policy cannot be read. Name their groups under{' '}
              <strong>Always learn from groups matching</strong> in Settings to use them, or let new
              passes accumulate.
            </>
          )}
        </p>
        <label className={`mt-3 flex cursor-pointer items-center gap-2 text-sm ${muted}`}>
          <input
            type="checkbox"
            checked={ungated}
            onChange={(e) => setUngated(e.target.checked)}
            className="contrast-checkbox h-4 w-4 shrink-0"
          />
          Ignore the scope and show everything measured
        </label>
      </div>
    );
  }

  return (
    <div className="space-y-4 p-5">
      {error && <p className="text-[var(--color-bad)]">{error}</p>}

      <section className={`${card} p-5`}>
        <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
          <h2 className="text-lg">Measured quality</h2>
          <span className={`text-sm ${muted}`}>
            {profile?.totalSamples.toLocaleString()} samples · {counted} buckets counted · baseline{' '}
            {rate(profile?.baselineKbps ?? 0)}
            {profile && profile.audioOnlySamples > 0 && (
              <> · {profile.audioOnlySamples.toLocaleString()} audio-only held out</>
            )}
            {/* The readiness number for name-pattern mining: samples taken
                before names were kept carry none, so this climbs from zero as
                ordinary passes run. Hidden once every sample has one, when it
                has stopped saying anything. */}
            {profile && profile.namedSamples < profile.totalSamples && (
              <> · {profile.namedSamples.toLocaleString()} with names</>
            )}
          </span>
        </div>
        <p className={`mt-2 max-w-[70ch] text-sm ${muted}`}>
          What a stream is worth based on where it came from. Groups are compared against other
          groups at the same tier on the same account, not against the whole install.
        </p>

        {profile && (
          <div className="mt-4 border-t border-[var(--color-line)] pt-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
              <p className={`max-w-[70ch] text-sm ${muted}`}>
                <strong className="text-[var(--color-text)]">Scope.</strong>{' '}
                {describeScope(profile.scope)}{' '}
                {drops.length > 0 && (
                  <>
                    {(profile.recordedSamples - profile.totalSamples).toLocaleString()} of{' '}
                    {profile.recordedSamples.toLocaleString()} samples sit outside it (
                    {drops.map((d) => `${d.count.toLocaleString()} ${d.label}`).join(', ')}). They
                    are kept, so widening the scope in Settings brings them straight back.
                  </>
                )}
              </p>
              <label className={`flex cursor-pointer items-center gap-2 text-sm ${muted}`}>
                <input
                  type="checkbox"
                  checked={ungated}
                  onChange={(e) => setUngated(e.target.checked)}
                  className="contrast-checkbox h-4 w-4 shrink-0"
                />
                Ignore the scope
              </label>
            </div>
          </div>
        )}
      </section>

      {/* Groups, accounts and tiers are one finding read three ways, not three
          features: the same fit, the same four columns, differing only in which
          key the effect is attributed to. Three cards made that look like three
          things to learn. */}
      <section className={`${card} p-5`}>
        <h3 className="text-base">What predicts quality</h3>
        <p className={`mt-1 max-w-[70ch] text-sm ${muted}`}>
          Each row is a measured effect, exported as one Teamarr rule.
        </p>

        <div className="mt-4 space-y-5">
          <div>
            <h4 className="text-sm font-medium">Groups</h4>
            <p className={`mt-0.5 text-sm ${muted}`}>
              The strongest signal. Matched on the group name exactly as the provider writes it.
            </p>
            <EffectTable
              effects={profile?.groups ?? []}
              empty="No group has cleared the sample floor yet."
            />
          </div>

          <div>
            <h4 className="text-sm font-medium">Provider accounts</h4>
            <p className={`mt-0.5 text-sm ${muted}`}>Every stream from the account.</p>
            <EffectTable
              effects={profile?.accounts ?? []}
              empty="No account has enough samples yet."
            />
          </div>

          <div>
            <h4 className="text-sm font-medium">Quality tiers</h4>
            <p className={`mt-0.5 max-w-[70ch] text-sm ${muted}`}>
              Read from the stream&apos;s name. Unlabelled streams match no rule, so they are the
              reference; other tiers show their distance from it. A tier drawn almost entirely from
              one account is not exported.
            </p>
            <EffectTable
              effects={profile?.tiers ?? []}
              empty="No tier has enough samples yet."
              warnSingleAccount
            />
          </div>
        </div>
      </section>

      <section className={`${card} p-5`}>
        <h3 className="text-base">Mining the names</h3>
        <p className={`mt-1 max-w-[80ch] text-sm ${muted}`}>
          Account and group rules cover every stream from a source. A stream&apos;s name is the only
          per-stream signal, so Podium measures which name tokens actually predict bitrate. Tokens
          that hold across a whole group are exported as regex rules that <em>replace</em> that
          group&apos;s rule; tokens that vary within a group are listed here and need about a week
          of samples first.
        </p>
        <MinerPanel report={profile?.miner} nameRules={profile?.discriminatingRegex} />
      </section>

      <section className={`${card} p-5`}>
        <h3 className="text-base">Label accuracy</h3>
        <p className={`mt-1 max-w-[80ch] text-sm ${muted}`}>
          How often resolution labels match what Podium measures.
        </p>
        <LabelAccuracyTable rows={profile?.labelAccuracy ?? []} />
      </section>

      <section className={`${card} p-5`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base">Buckets</h3>
          <div className="flex flex-wrap items-center gap-4">
            <label className={`flex cursor-pointer items-center gap-2 text-sm ${muted}`}>
              <input
                type="checkbox"
                checked={showThin}
                onChange={(e) => setShowThin(e.target.checked)}
                className="contrast-checkbox h-4 w-4 shrink-0"
              />
              Show below the floor{hidden > 0 && ` (${hidden})`}
            </label>
            <label className={`flex cursor-pointer items-center gap-2 text-sm ${muted}`}>
              <input
                type="checkbox"
                checked={showAudio}
                onChange={(e) => setShowAudio(e.target.checked)}
                className="contrast-checkbox h-4 w-4 shrink-0"
              />
              Show audio-only
            </label>
          </div>
        </div>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className={`text-left ${muted}`}>
              <tr className="border-b border-[var(--color-line)]">
                <th className="py-2 pr-3 font-normal">Account</th>
                <th className="py-2 pr-3 font-normal">Group</th>
                <th className="py-2 pr-3 font-normal">Tier</th>
                <th className="py-2 pr-3 text-right font-normal">Samples</th>
                <th className="py-2 pr-3 text-right font-normal">Live</th>
                <th className="py-2 pr-3 text-right font-normal">Black</th>
                <th className="py-2 pr-3 text-right font-normal">Median</th>
                <th className="py-2 pr-3 text-right font-normal">p90</th>
                <th className="py-2 pr-3 text-right font-normal">Effective</th>
                <th className="py-2 text-right font-normal">Last seen</th>
              </tr>
            </thead>
            <tbody>
              {buckets.map((b) => (
                <tr
                  key={`${b.providerId}:${b.groupId ?? ''}:${b.tier}:${b.audioOnly}`}
                  className={`border-b border-[var(--color-line)] ${
                    b.samples < fit.minSamples ? 'opacity-50' : ''
                  }`}
                >
                  <td className="py-2 pr-3">{b.providerName}</td>
                  <td className="py-2 pr-3">{b.groupName || <span className={muted}>—</span>}</td>
                  <td className={`py-2 pr-3 ${muted}`}>
                    {b.tier}
                    {b.audioOnly && ' · audio'}
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">{b.samples}</td>
                  <td className="py-2 pr-3 text-right tabular-nums">
                    {(b.aliveRate * 100).toFixed(0)}%
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">
                    {b.blackRate > 0 ? `${(b.blackRate * 100).toFixed(0)}%` : '—'}
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">{rate(b.medianBitrateKbps)}</td>
                  <td className={`py-2 pr-3 text-right tabular-nums ${muted}`}>
                    {rate(b.p90BitrateKbps)}
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">{rate(b.effectiveKbps)}</td>
                  <td className={`py-2 text-right ${muted}`}>{ago(b.lastSampledAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className={`mt-3 text-sm ${muted}`}>
          Only measured bitrates count — declared figures, dead streams and slates are excluded. The
          Live and Black columns say how often those happen. Faded rows are below the sample floor
          and contribute nothing.
        </p>
      </section>

      {/* Sending rules and scoring them were two cards that shared the same
          uploaded file, the same replace-the-whole-set hazard and the same three
          metrics. They are the two halves of one loop -- ship a change, see what
          it did -- so they read as one card with three steps. */}
      <section className={`${card} p-5`}>
        <h3 className="text-base">Teamarr</h3>
        <p className={`mt-1 max-w-[70ch] text-sm ${muted}`}>
          Turn what Podium measured into Teamarr scoring rules, then score the rules Teamarr is
          running against the same measurements. The fit has two numbers — the sample floor a name
          must clear before it earns a rule, and what each Mbps away from your median is worth — and
          both live in Settings, under Quality, next to the scope. This page and the scheduled push
          read the same ones, so what you preview here is what a push would push. Right now:{' '}
          {fit.minSamples} samples per rule, {fit.pointsPerMbps} points per Mbps.
        </p>

        <h4 className="mt-5 text-sm font-medium">1 · Send them</h4>

        {ungated && (
          <p className="mt-2 max-w-[70ch] text-sm text-[var(--color-bad)]">
            The scope is off, so these rules would be fitted on every check this install has taken,
            VOD and filler included. Turn it back on above before exporting unless you mean that.
          </p>
        )}

        {sync && (sync.configured || !!sync.penalties?.length) && (
          <TeamarrPenaltyStatus
            enabled={Boolean(sync.penaltiesEnabled)}
            penalties={sync.penalties ?? []}
            audit={sync.penaltyAudit}
            onChanged={() => void loadSync()}
            buttonClass={btn}
          />
        )}
        {sync?.configured ? (
          <>
            <p className={`mt-1 max-w-[70ch] text-sm ${muted}`}>
              Podium reads the rules Teamarr is running, merges its own in, and writes the result
              back. Both rule sets are scored first and the push is{' '}
              <strong>refused if the ordering would get worse</strong>: any rise in Dead first, or
              fewer Agreed <em>and</em> more Bitrate lost.
              {sync.scheduled
                ? ` Also runs on its own every ${Math.round((sync.everyMs ?? 0) / 3_600_000)}h.`
                : ' Scheduled quality sync is off.'}
            </p>
            <div className={`mt-2 text-xs ${muted}`}>
              {sync.lastAttemptAt ? `Last sync ${ago(sync.lastAttemptAt)}` : 'No push has run yet'}
              {sync.scheduled && sync.nextAt ? ` · next ${until(sync.nextAt)}` : ' · not scheduled'}
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={btn}
                disabled={syncing}
                onClick={() => void pushToTeamarr(true)}
              >
                {syncing ? 'Working…' : 'Preview a push'}
              </button>
              {/* The same two-step confirm the Danger Zone and the soak card
                  use. The push rewrites the rule set on the Teamarr instance;
                  the scoring refusal catches a worse ordering, not a merely
                  different one, and the write happens the moment the button
                  is clicked. The dry-run twin one row up is the cheap way to
                  see the same result without writing -- the confirm is where
                  that pointer belongs, not buried in help text. */}
              {confirmingSync ? (
                <>
                  <span className={`max-w-[60ch] text-sm ${muted}`}>
                    Write Podium's merged rules to Teamarr now? A pass replaces the rule set on the
                    instance. Refusals catch a worse ordering, not a different one —{' '}
                    <b>Preview a push</b> runs this exact check and writes nothing.
                  </span>
                  <button
                    type="button"
                    disabled={syncing}
                    className={`${btn} !border-[var(--color-bad)] !bg-[var(--color-bad)] !text-[var(--color-on-bad)]`}
                    onClick={() => {
                      setConfirmingSync(false);
                      void pushToTeamarr(false);
                    }}
                  >
                    Sync now
                  </button>
                  <button
                    type="button"
                    className={btn}
                    disabled={syncing}
                    onClick={() => setConfirmingSync(false)}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={btn}
                  disabled={syncing}
                  onClick={() => setConfirmingSync(true)}
                >
                  {syncing ? 'Working…' : 'Sync to Teamarr now'}
                </button>
              )}
            </div>
            {sync.last && <SyncReport outcome={sync.last} />}

            {/* Folded away once the push works. The file route is four manual
                steps and the whole replace-the-set hazard, all of it moot the
                moment Podium can write to Teamarr itself -- but it is still the
                fallback when the push is refused or the instance is elsewhere. */}
            <details className="mt-4">
              <summary className={`cursor-pointer text-sm ${muted}`}>Use a file instead</summary>
              <FileExport query={query} merging={merging} merged={merged} onMerge={mergeInto} />
            </details>
          </>
        ) : (
          <>
            <p className={`mt-1 max-w-[70ch] text-sm ${muted}`}>
              Set <strong>Teamarr URL</strong> in Settings to replace these steps with one button
              that writes to Teamarr directly.
            </p>
            <FileExport query={query} merging={merging} merged={merged} onMerge={mergeInto} />
          </>
        )}

        <h4 className="mt-6 border-t border-[var(--color-line)] pt-4 text-sm font-medium">
          2 · Score the rules you are running
        </h4>
        <p className={`mt-1 max-w-[75ch] text-sm ${muted}`}>
          Upload the rules Teamarr is running and Podium scores them against every channel it has
          measured that Teamarr orders — the stream your rules put first, beside the stream the
          measurements say should be first. Nothing is written and nothing is checked, so run it
          after every edit. The set is kept and re-scored on every later pass, which is the only way
          a fixture channel gets checked at all.
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <label className={`${btn} cursor-pointer`}>
            {checking ? 'Scoring…' : 'Check my Teamarr rules…'}
            <input
              type="file"
              accept="application/json,.json"
              className="hidden"
              disabled={checking}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void checkAgainst(file);
              }}
            />
          </label>
          {check && (
            <span className="text-sm">
              <strong>{check.summary.managedAgreed}</strong> of {check.summary.managedChannels}{' '}
              Teamarr-ordered channels agreed
              {check.summary.managedChannels - check.summary.managedAgreed > 0 && (
                <span className="text-[var(--color-bad)]">
                  {' '}
                  · {check.summary.managedChannels - check.summary.managedAgreed} picked worse
                </span>
              )}
              {check.summary.managedDeadFirst > 0 && (
                <span className="text-[var(--color-bad)]">
                  {' '}
                  · {check.summary.managedDeadFirst} dead first
                </span>
              )}
              {check.summary.ambiguous > 0 && (
                <span className={muted}> · {check.summary.ambiguous} tied</span>
              )}
            </span>
          )}
        </div>

        {check?.penaltyPreview && <PenaltyPreview preview={check.penaltyPreview} />}

        {check && check.summary.managedGapKbps > 0 && (
          <p className={`mt-3 max-w-[75ch] text-sm ${muted}`}>
            Bitrate lost across these disagreements: {rate(check.summary.managedGapKbps)}.
          </p>
        )}

        {check && check.rules.skipped.length > 0 && (
          <p className={`mt-3 max-w-[75ch] text-sm ${muted}`}>
            {check.rules.evaluated} rules scored; {check.rules.skipped.length} could not be:{' '}
            {check.rules.skipped.map((rule) => `${rule.type} (${rule.reason})`).join('; ')}. Those
            read Teamarr&apos;s own state, so this comparison is approximate.
          </p>
        )}

        {check?.channels.some((row) => !row.agree) && (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className={`text-left ${muted}`}>
                <tr className="border-b border-[var(--color-line)]">
                  <th className="py-2 pr-3 font-normal">Channel</th>
                  <th className="py-2 pr-3 font-normal">Your rules picked</th>
                  <th className="py-2 pr-3 text-right font-normal">Scored</th>
                  <th className="py-2 pr-3 font-normal">Measurement picked</th>
                  <th className="py-2 text-right font-normal">Bitrate lost</th>
                </tr>
              </thead>
              <tbody>
                {check.channels
                  .filter((row) => !row.agree)
                  .map((row) => (
                    <tr key={row.channelId} className="border-b border-[var(--color-line)]">
                      <td className="py-2 pr-3">
                        {row.channelName}
                        {/* Only reachable from a check stored before the scoping;
                            those rows still carry the wider population. */}
                        {!row.managed && (
                          <span className={`ml-2 text-xs ${muted}`}>not Teamarr-ordered</span>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <span className="block truncate">{row.teamarr.name}</span>
                        <span className={`block text-xs ${muted}`}>
                          {row.teamarr.providerName} ·{' '}
                          {row.teamarr.alive && !row.teamarr.black ? (
                            rate(row.teamarr.bitrateKbps)
                          ) : (
                            <span className="text-[var(--color-bad)]">
                              {row.teamarr.alive ? 'black screen' : 'dead'}
                            </span>
                          )}
                          {row.teamarr.matched.length > 0 &&
                            ` · ${row.teamarr.matched
                              .map(
                                (rule) =>
                                  `${rule.type} ${rule.points > 0 ? '+' : ''}${rule.points}`,
                              )
                              .join(', ')}`}
                        </span>
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">{row.teamarr.points}</td>
                      <td className="py-2 pr-3">
                        <span className="block truncate">{row.podium.name}</span>
                        <span className={`block text-xs ${muted}`}>
                          {row.podium.providerName} · {rate(row.podium.bitrateKbps)} · scored{' '}
                          {row.podium.points}
                        </span>
                      </td>
                      <td className="py-2 text-right tabular-nums">
                        {row.gapKbps > 0 ? rate(row.gapKbps) : '—'}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}

        {/* What the passes have found on their own. The half that survives a
            fixture: a live check can only see channels whose streams still
            exist, and an event channel's are gone by morning. */}
        {history && history.rulesUploadedAt !== null && (
          <div className="mt-5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
              {/* A sub-block of step 3, not a fourth step: the numbered headings
                  above are the only things that carry that weight. */}
              <h5 className="text-sm font-medium">Re-scored each pass</h5>
              <span className={`text-sm ${muted}`}>
                {history.ruleCount} rules, uploaded {ago(history.rulesUploadedAt)}
              </span>
            </div>
            {history.history.length === 0 ? (
              <p className={`mt-2 max-w-[75ch] text-sm ${muted}`}>
                No pass has run since these rules were uploaded. The next one will score them while
                its verdicts are fresh.
              </p>
            ) : (
              <>
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className={`text-left ${muted}`}>
                      <tr className="border-b border-[var(--color-line)]">
                        <th className="py-2 pr-3 font-normal">Found</th>
                        <th className="py-2 pr-3 text-right font-normal">Channels</th>
                        <th className="py-2 pr-3 text-right font-normal">Agreed</th>
                        <th className="py-2 pr-3 text-right font-normal">Picked worse</th>
                        <th className="py-2 pr-3 text-right font-normal">Dead first</th>
                        <th className="py-2 text-right font-normal">Bitrate lost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {history.history.slice(0, 10).map((row) => (
                        <tr key={row.checkedAt} className="border-b border-[var(--color-line)]">
                          <td className={`py-2 pr-3 ${muted}`}>
                            {ago(row.checkedAt)}
                            {row.repeated > 0 && (
                              // A row is one distinct finding, not one pass, so
                              // say how long it has been standing -- otherwise a
                              // result that has held all week reads as a single
                              // stale check from whenever it was first seen.
                              <span className="ml-1 whitespace-nowrap">
                                · held for {row.repeated + 1} passes
                              </span>
                            )}
                          </td>
                          <td className="py-2 pr-3 text-right tabular-nums">
                            {row.managedChannels}
                          </td>
                          <td className="py-2 pr-3 text-right tabular-nums">{row.managedAgreed}</td>
                          <td
                            className={`py-2 pr-3 text-right tabular-nums ${
                              row.managedChannels - row.managedAgreed > 0
                                ? 'text-[var(--color-bad)]'
                                : ''
                            }`}
                          >
                            {row.managedChannels - row.managedAgreed}
                          </td>
                          <td
                            className={`py-2 pr-3 text-right tabular-nums ${
                              row.managedDeadFirst > 0 ? 'text-[var(--color-bad)]' : ''
                            }`}
                          >
                            {row.managedDeadFirst}
                          </td>
                          <td className="py-2 text-right tabular-nums">
                            {row.managedGapKbps > 0 ? rate(row.managedGapKbps) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {history.latest.length > 0 && (
                  <>
                    <p className={`mt-3 max-w-[75ch] text-sm ${muted}`}>
                      What the most recent pass got wrong, worst first. Streams are named as they
                      stood at the time.
                    </p>
                    <div className="mt-2 overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead className={`text-left ${muted}`}>
                          <tr className="border-b border-[var(--color-line)]">
                            <th className="py-2 pr-3 font-normal">Channel</th>
                            <th className="py-2 pr-3 font-normal">Your rules picked</th>
                            <th className="py-2 pr-3 font-normal">Measurement picked</th>
                            <th className="py-2 text-right font-normal">Bitrate lost</th>
                          </tr>
                        </thead>
                        <tbody>
                          {history.latest.slice(0, 20).map((miss) => (
                            <tr
                              key={`${miss.channelId}:${miss.teamarrName}`}
                              className="border-b border-[var(--color-line)]"
                            >
                              <td className="py-2 pr-3">
                                {miss.channelName}
                                {!miss.managed && (
                                  <span className={`ml-2 text-xs ${muted}`}>
                                    not Teamarr-ordered
                                  </span>
                                )}
                              </td>
                              <td className="py-2 pr-3">
                                <span className="block truncate">{miss.teamarrName}</span>
                                <span className={`block text-xs ${muted}`}>
                                  {miss.teamarrProvider} ·{' '}
                                  {miss.teamarrAlive && !miss.teamarrBlack ? (
                                    rate(miss.teamarrBitrate)
                                  ) : (
                                    <span className="text-[var(--color-bad)]">
                                      {miss.teamarrAlive ? 'black screen' : 'dead'}
                                    </span>
                                  )}{' '}
                                  · scored {miss.teamarrPoints}
                                  {miss.teamarrMatched.length > 0 &&
                                    ` (${miss.teamarrMatched
                                      .map(
                                        (rule) =>
                                          `${rule.type} ${rule.points > 0 ? '+' : ''}${rule.points}`,
                                      )
                                      .join(', ')})`}
                                </span>
                              </td>
                              <td className="py-2 pr-3">
                                <span className="block truncate">{miss.podiumName}</span>
                                <span className={`block text-xs ${muted}`}>
                                  {miss.podiumProvider} · {rate(miss.podiumBitrate)}
                                </span>
                              </td>
                              <td className="py-2 text-right tabular-nums">
                                {miss.gapKbps > 0 ? rate(miss.gapKbps) : '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        )}

        {check && check.summary.disagreed === 0 && check.summary.channels > 0 && (
          <p className={`mt-3 text-sm ${muted}`}>
            Every measured channel puts the same stream first under your rules as under the
            measurements. Worth re-running as more samples come in.
          </p>
        )}
      </section>
    </div>
  );
}

/**
 * The download-and-merge route, for installs Podium cannot write to itself.
 *
 * Extracted because it renders in two places that must not drift: inline when
 * no Teamarr URL is set, and folded away behind a disclosure when one is. The
 * replace-the-whole-set warning travels with the buttons it is about -- it is
 * only true of this route, and stating it beside the push was what made the two
 * halves of the page look like the same hazard twice.
 */
function FileExport({
  query,
  merging,
  merged,
  onMerge,
}: {
  query: string;
  merging: boolean;
  merged: string;
  onMerge: (file: File) => Promise<void>;
}) {
  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <a
          className={btn}
          href={`/api/quality-profile?format=teamarr${query ? `&${query}` : ''}`}
          download
        >
          Download rules
        </a>
        <label className={`${btn} cursor-pointer`}>
          {merging ? 'Merging…' : 'Merge into my Teamarr rules…'}
          <input
            type="file"
            accept="application/json,.json"
            className="hidden"
            disabled={merging}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void onMerge(file);
            }}
          />
        </label>
        {merged && <span className={`text-sm ${muted}`}>{merged}</span>}
      </div>
      <p className={`mt-3 max-w-[70ch] text-sm ${muted}`}>
        Teamarr&apos;s import <strong>replaces</strong> its entire rule set. Export your rules from
        Teamarr and merge them here first, or your hand-written rules will be deleted. Rules Podium
        generated before are updated in place, so re-importing refreshes the numbers rather than
        stacking a second set.
      </p>
    </>
  );
}

function EffectTable({
  effects,
  empty,
  warnSingleAccount = false,
}: {
  effects: Effect[];
  empty: string;
  /**
   * Flag rows fitted almost entirely from one account.
   *
   * Only tiers ask for this, because only a tier rule is a regex Teamarr runs
   * against every provider's streams -- so it is the only one that carries a
   * number somewhere it was never measured. See the constant above.
   */
  warnSingleAccount?: boolean;
}) {
  if (effects.length === 0) {
    return <p className={`mt-3 text-sm ${muted}`}>{empty}</p>;
  }
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-sm">
        <thead className={`text-left ${muted}`}>
          <tr className="border-b border-[var(--color-line)]">
            <th className="py-2 pr-3 font-normal">Name</th>
            <th className="py-2 pr-3 text-right font-normal">Samples</th>
            <th className="py-2 pr-3 text-right font-normal">Worth</th>
            <th className="py-2 text-right font-normal">
              {warnSingleAccount ? 'vs unlabelled' : 'vs baseline'}
            </th>
          </tr>
        </thead>
        <tbody>
          {effects.map((effect) => {
            const confounded = warnSingleAccount && effect.topAccountShare > MAX_TIER_ACCOUNT_SHARE;
            const shown = effect.vsReferenceKbps ?? effect.deltaKbps;
            return (
              <tr key={effect.key} className="border-b border-[var(--color-line)]">
                <td className="py-2 pr-3">
                  {effect.key}
                  {confounded && (
                    <span
                      className="ml-2 rounded border border-[var(--color-warn)] px-1.5 py-0.5 text-xs text-[var(--color-warn)]"
                      title={`${Math.round(effect.topAccountShare * 100)}% of these samples come from one account, so this number describes that account rather than the tier. Not exported.`}
                    >
                      one account
                    </span>
                  )}
                </td>
                <td className="py-2 pr-3 text-right tabular-nums">
                  {effect.samples.toLocaleString()}
                </td>
                <td className="py-2 pr-3 text-right tabular-nums">{rate(effect.effectiveKbps)}</td>
                {/* A confounded delta is shown but not coloured: the number is
                    real, what it is a number *about* is not what the row says.
                    Tiers are quoted against the unlabelled reference rather than
                    the baseline, because that is the distance the exported rule
                    carries -- an unlabelled stream matches no tier rule at all. */}
                <td className={`py-2 text-right tabular-nums ${confounded ? muted : tone(shown)}`}>
                  {effect.vsReferenceKbps !== null && effect.key === 'unknown' ? (
                    <span className={muted}>reference</span>
                  ) : (
                    signed(shown)
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Percentage, with the sample count that earned it. */
function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

/** What each guard means, in the terms the operator can act on. */
const GUARD_LABEL: Record<MinerGuard, string> = {
  samples: 'too few streams with and without it to compare',
  effect: 'difference too small to change a score',
  cells: 'seen in one provider group only — a channel, not a naming pattern',
  duration: 'not seen for long enough yet',
  stability: 'goes up and down over time — likely a schedule, not the name',
};

/**
 * What the miner found, and what is stopping it.
 *
 * The panel exists because the miner is silent by design: on a fresh install it
 * finds nothing for at least a week, and "nothing" is indistinguishable from
 * "broken" unless something says which guard the candidates are dying on.
 */
function MinerPanel({
  report,
  nameRules = [],
}: {
  report: MinerReport | undefined;
  nameRules?: RulesExport['podium']['discriminatingRegex'];
}) {
  if (!report) return <p className={`mt-3 text-sm ${muted}`}>No samples yet.</p>;

  const short = report.durationShortfallDays > 0;
  const namePoints = new Map(nameRules.map(({ token, points }) => [token, points]));
  const candidates = [...report.passA.candidates]
    .sort((a, b) => Number(namePoints.has(b.token)) - Number(namePoints.has(a.token)))
    .slice(0, 12);
  return (
    <div className="mt-4 space-y-5">
      {/* Plain names, with the precise meaning on hover. A "cell" is a
          (provider, group, tier, audio-only) combination -- see docs/miner.md --
          and nobody reading this panel should need to know that to use it. */}
      <div className="flex flex-wrap items-center gap-4 text-sm tabular-nums">
        <span title="Days between the oldest and newest sample the miner read">
          <span className={muted}>History </span>
          {report.windowDays} d
        </span>
        <span title="Provider, group, resolution and audio-only combinations the samples fall into">
          <span className={muted}>Stream groups </span>
          {report.cells}
        </span>
        <span title="Groups with enough samples to compare streams with a word against streams without it">
          <span className={muted}>Comparable </span>
          {report.cellsWithBothSides}
        </span>
        <span title="Words in stream names the miner tested">
          <span className={muted}>Words tested </span>
          {report.passA.candidates.length}
        </span>
        <span title="Words that passed every check below">
          <span className={muted}>Passed checks </span>
          {report.passA.clearing}
        </span>
        <span>
          <span className={muted}>Included in export </span>
          {nameRules.length}
        </span>
      </div>

      {short && (
        <p className="text-sm">
          Needs <strong>{report.durationShortfallDays} more days</strong> of samples before any name
          rule based on within-group comparisons can be exported.
        </p>
      )}

      {report.passB.consolidated.length > 0 && (
        <div>
          <h4 className="text-sm font-medium">Group rules combined into regex rules</h4>
          <table className="mt-2 w-full text-sm tabular-nums">
            <thead className={`text-left ${muted}`}>
              <tr>
                <th className="py-1 font-normal">Token</th>
                <th className="py-1 text-right font-normal">Effect</th>
                <th className="py-1 text-right font-normal">Replaces</th>
              </tr>
            </thead>
            <tbody>
              {report.passB.consolidated.map((token) => (
                <tr key={token.token} className="border-[var(--color-line)] border-t">
                  <td className="py-1">
                    <code>{token.token}</code>
                  </td>
                  <td className={`py-1 text-right ${tone(token.deltaKbps)}`}>
                    {signed(token.deltaKbps)}
                  </td>
                  <td className={`py-1 text-right ${muted}`}>
                    {token.carriers.length} group rules
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {report.passB.confoundedCodecs.length > 0 && (
        <div>
          <h4 className="text-sm font-medium">Withheld — names a codec</h4>
          <p className={`mt-1 max-w-[80ch] text-sm ${muted}`}>
            These cleared every guard but are held back anyway: HEVC uses about half the bits for
            the same picture, so the deficit is the codec, not the stream.
          </p>
          <ul className="mt-2 space-y-1 text-sm tabular-nums">
            {report.passB.confoundedCodecs.map((token) => (
              <li key={token.token}>
                <code>{token.token}</code>{' '}
                <span className={muted}>
                  would have scored {signed(token.deltaKbps)} across {token.carriers.length} groups
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {report.passA.candidates.length > 0 && (
        <div>
          <h4 className="text-sm font-medium">Name rules from within-group comparisons</h4>
          <table className="mt-2 w-full text-sm tabular-nums">
            <thead className={`text-left ${muted}`}>
              <tr>
                <th className="py-1 font-normal">Token</th>
                <th className="py-1 text-right font-normal">Effect</th>
                <th className="py-1 text-right font-normal">Groups</th>
                <th className="py-1 text-right font-normal">Span</th>
                <th className="py-1 font-normal">Export</th>
              </tr>
            </thead>
            <tbody>
              {candidates.map((candidate) => {
                const guard = candidate.blockedBy[0];
                const points = namePoints.get(candidate.token);
                return (
                  <tr key={candidate.token} className="border-[var(--color-line)] border-t">
                    <td className="py-1">
                      <code>{candidate.token}</code>
                    </td>
                    <td className={`py-1 text-right ${tone(candidate.effectKbps)}`}>
                      {signed(candidate.effectKbps)}
                    </td>
                    <td className="py-1 text-right">{candidate.cells}</td>
                    <td className="py-1 text-right">{candidate.spanDays} d</td>
                    <td className={`py-1 pl-3 ${muted}`}>
                      {guard ? GUARD_LABEL[guard] : points ? `${points} points` : 'not exported'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function LabelAccuracyTable({ rows }: { rows: LabelAccuracy[] }) {
  const checked = rows.filter((row) => row.labelled > 0);
  if (checked.length === 0) {
    return (
      <p className={`mt-3 text-sm ${muted}`}>
        No account has labelled a stream yet, so there is nothing to check.
      </p>
    );
  }
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-sm">
        <thead className={`text-left ${muted}`}>
          <tr className="border-b border-[var(--color-line)]">
            <th className="py-2 pr-3 font-normal">Account</th>
            <th className="py-2 pr-3 text-right font-normal">Streams labelled</th>
            <th className="py-2 pr-3 text-right font-normal">Labels correct</th>
            <th className="py-2 font-normal">Commonest miss</th>
          </tr>
        </thead>
        <tbody>
          {checked.map((row) => {
            const accuracy = row.accuracy ?? 0;
            const tone = accuracy >= 0.8 ? 'good' : accuracy >= 0.5 ? 'warn' : 'bad';
            return (
              <tr key={row.providerId} className="border-b border-[var(--color-line)]">
                <td className="py-2 pr-3">{row.providerName}</td>
                <td className={`py-2 pr-3 text-right tabular-nums ${muted}`}>
                  {pct(row.labelledShare)}{' '}
                  <span className="text-xs">
                    ({row.labelled.toLocaleString()}/{row.samples.toLocaleString()})
                  </span>
                </td>
                <td
                  className={`min-w-24 py-2 pr-3 text-right tabular-nums ${
                    accuracy >= 0.8
                      ? 'text-[var(--color-accent)]'
                      : accuracy >= 0.5
                        ? 'text-[var(--color-warn)]'
                        : 'text-[var(--color-bad)]'
                  }`}
                >
                  <div className="mb-1">{pct(accuracy)}</div>
                  <SummaryBar total={1} segments={[{ count: accuracy, tone }]} />
                </td>
                <td className={`py-2 ${muted}`}>
                  {row.commonestMiss ? (
                    <>
                      says {row.commonestMiss.claimed}, measured {row.commonestMiss.measured}{' '}
                      <span className="text-xs">(×{row.commonestMiss.count.toLocaleString()})</span>
                    </>
                  ) : (
                    '—'
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
