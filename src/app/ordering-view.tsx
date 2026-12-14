'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_PRIMARY_RETENTION,
  type PrimaryRetentionConfig,
} from '@/lib/primary-retention-config';
import { DEFAULT_FAILOVER, type FailoverConfig } from '@/lib/provider-failover';
import { RankingPreview } from './ranking-preview';

type Mode = 'quality' | 'provider' | 'alias';
type HdrPreference = 'none' | 'hlg' | 'pq';

interface Provider {
  id: number;
  name: string;
}

/** Weight values are held as strings so the inputs behave like the settings form. */
interface Weights {
  resolution: string;
  bitrate: string;
  fps: string;
  codec: string;
  audio: string;
  hdr: string;
  /** How much a stream's record of actually holding is worth. */
  stability: string;
  preferH265: boolean;
  /** Which HDR flavour the HDR weight rewards. Not a weight. */
  hdrPreference: HdrPreference;
  /** A multiplier, not a weight: what one kbps of HEVC is worth in H.264 kbps. */
  hevcBitrateFactor: string;
  /** A bitrate, not a weight: what scores full marks above 1080p. */
  uhdBitrateKbps: string;
  /** A rate, not a weight: drops an hour past which a stream stops leading. 0 is off. */
  maxDropsPerHour: string;
}

interface OrderingState {
  mode: Mode;
  preference: string[];
  weights: Weights;
  failover: FailoverDraft;
  retention: RetentionDraft;
}

type FailoverDraft = Omit<FailoverConfig, 'tolerancePercent'> & { tolerancePercent: string };
type RetentionDraft = { enabled: boolean; improvementPercent: string; observations: string };

interface Response {
  mode: Mode;
  providerPreference: string[];
  failover: FailoverConfig;
  primaryRetention: PrimaryRetentionConfig;
  weights: {
    resolution: number;
    bitrate: number;
    fps: number;
    codec: number;
    audio: number;
    hdr: number;
    stability: number;
    preferH265: boolean;
    hdrPreference: HdrPreference;
    hevcBitrateFactor: number;
    uhdBitrateKbps: number;
    maxDropsPerHour: number;
  };
  defaults: {
    resolution: number;
    bitrate: number;
    fps: number;
    codec: number;
    audio: number;
    hdr: number;
    stability: number;
    preferH265: boolean;
    hdrPreference: HdrPreference;
    hevcBitrateFactor: number;
    uhdBitrateKbps: number;
    maxDropsPerHour: number;
  };
  providers: Provider[];
}

const card = 'rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)]';
const btn =
  'rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-2 text-[15px] hover:border-[var(--color-accent)] disabled:opacity-50';
const input =
  'w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 outline-none focus:border-[var(--color-accent)]';
const iconBtn =
  'rounded-md border border-[var(--color-line)] px-1.5 text-xs hover:border-[var(--color-accent)] disabled:opacity-30';

const MODES: { value: Mode; label: string; help: string }[] = [
  { value: 'quality', label: 'Quality', help: 'Best source wins outright.' },
  {
    value: 'provider',
    label: 'Provider, then quality',
    help: 'Preferred providers first, best within each.',
  },
  {
    value: 'alias',
    label: 'Alias / step order',
    help: 'The position of the matching alias leads, as before.',
  },
];

const WEIGHT_FIELDS: { key: keyof Omit<Weights, 'preferH265' | 'hdrPreference'>; label: string }[] =
  [
    { key: 'resolution', label: 'Resolution' },
    { key: 'bitrate', label: 'Bitrate' },
    { key: 'fps', label: 'FPS' },
    { key: 'codec', label: 'Codec' },
    { key: 'audio', label: 'Audio' },
    { key: 'hdr', label: 'HDR' },
    { key: 'stability', label: 'Stability' },
  ];

const HDR_OPTIONS: { value: HdrPreference; label: string }[] = [
  { value: 'none', label: 'No preference' },
  { value: 'hlg', label: 'HLG' },
  { value: 'pq', label: 'HDR10 (PQ)' },
];

const toWeights = (w: Response['weights']): Weights => ({
  resolution: String(w.resolution),
  bitrate: String(w.bitrate),
  fps: String(w.fps),
  codec: String(w.codec),
  audio: String(w.audio),
  hdr: String(w.hdr),
  stability: String(w.stability),
  preferH265: w.preferH265,
  hdrPreference: w.hdrPreference,
  hevcBitrateFactor: String(w.hevcBitrateFactor),
  uhdBitrateKbps: String(w.uhdBitrateKbps),
  maxDropsPerHour: String(w.maxDropsPerHour),
});

const same = (a: OrderingState, b: OrderingState): boolean =>
  a.mode === b.mode &&
  a.preference.join('\n') === b.preference.join('\n') &&
  JSON.stringify(a.weights) === JSON.stringify(b.weights) &&
  JSON.stringify(a.failover) === JSON.stringify(b.failover) &&
  JSON.stringify(a.retention) === JSON.stringify(b.retention);

function failoverDraft(config: FailoverConfig): FailoverDraft {
  return { ...config, tolerancePercent: String(config.tolerancePercent) };
}

function retentionDraft(config: PrimaryRetentionConfig): RetentionDraft {
  return {
    enabled: config.enabled,
    improvementPercent: String(config.improvementPercent),
    observations: String(config.observations),
  };
}

/**
 * How channels are ranked and the order written back to Dispatcharr.
 *
 * The strategy lives in the top-level `ordering` block of rules.json (hot-reloaded
 * each pass), edited here through /api/ordering. The bitrate floor is intentionally
 * absent -- it is the "Minimum bitrate" field on the main settings form, and the
 * ranking falls back to it when no override is set here.
 */
export function OrderingView() {
  const [mode, setMode] = useState<Mode>('quality');
  const [preference, setPreference] = useState<string[]>([]);
  const [weights, setWeights] = useState<Weights>({
    resolution: '',
    bitrate: '',
    fps: '',
    codec: '',
    audio: '',
    hdr: '',
    stability: '',
    preferH265: true,
    hdrPreference: 'none',
    hevcBitrateFactor: '',
    uhdBitrateKbps: '',
    maxDropsPerHour: '',
  });
  const [defaults, setDefaults] = useState<Weights>(weights);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [failover, setFailover] = useState<FailoverDraft>(() => failoverDraft(DEFAULT_FAILOVER));
  const [retention, setRetention] = useState<RetentionDraft>(() =>
    retentionDraft(DEFAULT_PRIMARY_RETENTION),
  );

  const [saved, setSaved] = useState<OrderingState>({
    mode,
    preference,
    weights,
    failover,
    retention,
  });
  const [advanced, setAdvanced] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // Set by a successful save, cleared the moment the form is edited again.
  // Without it the confirmation could not tell "saved" from "the form happens
  // to agree with the server", which is also how it first loads.
  const [justSaved, setJustSaved] = useState(false);

  const apply = useCallback((body: Response) => {
    const w = toWeights(body.weights);
    setMode(body.mode);
    setPreference(body.providerPreference);
    setWeights(w);
    setDefaults(toWeights(body.defaults));
    setProviders(body.providers);
    const nextFailover = failoverDraft(body.failover);
    setFailover(nextFailover);
    const nextRetention = retentionDraft(body.primaryRetention ?? DEFAULT_PRIMARY_RETENTION);
    setRetention(nextRetention);
    setSaved({
      mode: body.mode,
      preference: body.providerPreference,
      weights: w,
      failover: nextFailover,
      retention: nextRetention,
    });
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetch('/api/ordering');
      const body = (await resp.json()) as Response & { error?: string };
      if (!resp.ok || body.error) {
        setError(String(body.error ?? `HTTP ${resp.status}`));
        return;
      }
      setError('');
      apply(body);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [apply]);

  useEffect(() => {
    void load();
  }, [load]);

  const current: OrderingState = { mode, preference, weights, failover, retention };
  const dirty = !same(current, saved);

  // The "Saved." confirmation is dismissed by the first edit after it, not
  // merely hidden while dirty: without this, untangling an edit -- or editing
  // away and back to the saved values -- would bring "Saved." back out of
  // nowhere, confirming a save that never happened.
  useEffect(() => {
    if (dirty) setJustSaved(false);
  }, [dirty]);

  const num = (s: string) => {
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  };
  const draft = JSON.stringify({
    mode,
    providerPreference: preference,
    failover: {
      ...failover,
      tolerancePercent: Number(failover.tolerancePercent),
    },
    primaryRetention: {
      enabled: retention.enabled,
      improvementPercent: Number(retention.improvementPercent),
      observations: Number(retention.observations),
    },
    weights: {
      resolution: num(weights.resolution),
      bitrate: num(weights.bitrate),
      fps: num(weights.fps),
      codec: num(weights.codec),
      audio: num(weights.audio),
      hdr: num(weights.hdr),
      stability: num(weights.stability),
      preferH265: weights.preferH265,
      hdrPreference: weights.hdrPreference,
      hevcBitrateFactor: num(weights.hevcBitrateFactor),
      uhdBitrateKbps: num(weights.uhdBitrateKbps),
      maxDropsPerHour: num(weights.maxDropsPerHour),
    },
  });

  const save = async () => {
    setSaving(true);
    try {
      const resp = await fetch('/api/ordering', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: draft,
      });
      const body = (await resp.json()) as { error?: string };
      if (!resp.ok || body.error) {
        setError(String(body.error ?? `HTTP ${resp.status}`));
        return;
      }
      setError('');
      // Reflect exactly what we sent as the new saved baseline.
      setSaved(current);
      setJustSaved(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= preference.length) return;
    const next = [...preference];
    [next[i], next[j]] = [next[j]!, next[i]!];
    setPreference(next);
  };

  const remaining = providers.filter((p) => !preference.includes(p.name));
  const providerLocked = mode !== 'provider';
  const activeHelp = MODES.find((m) => m.value === mode)?.help ?? '';
  const domainProviders = [
    ...providers,
    ...Object.keys(failover.failureDomains)
      .filter((id) => !providers.some((provider) => String(provider.id) === id))
      .map((id) => ({ id: Number(id), name: `Provider #${id} (not in catalogue)` })),
  ];
  const tolerance = Number(failover.tolerancePercent);
  const toleranceValid =
    failover.tolerancePercent.trim() !== '' &&
    Number.isInteger(tolerance) &&
    tolerance >= 0 &&
    tolerance <= 100;
  const improvement = Number(retention.improvementPercent);
  const observations = Number(retention.observations);
  const retentionValid =
    retention.improvementPercent.trim() !== '' &&
    Number.isInteger(improvement) &&
    improvement >= 0 &&
    improvement <= 100 &&
    Number.isInteger(observations) &&
    observations >= 1 &&
    observations <= 10;

  return (
    <div className={`${card} p-5`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]">
          Ranking
        </h3>
        <span className="text-sm text-[var(--color-muted)]">
          {loading ? 'loading…' : activeHelp}
        </span>
      </div>
      <p className="mt-1.5 text-sm text-[var(--color-muted)]">
        How channels are ranked before the order is written back to Dispatcharr. Unusable streams
        (dead, black, or below the bitrate floor) always sink regardless of mode.
      </p>

      {error && (
        <p className="mt-3 rounded-lg border border-[var(--color-warn)] px-3 py-2 text-sm text-[var(--color-warn)]">
          {error}
        </p>
      )}

      <label className="mt-4 block text-sm font-semibold" htmlFor="ordering-mode">
        Mode
      </label>
      <select
        id="ordering-mode"
        value={mode}
        onChange={(e) => setMode(e.target.value as Mode)}
        disabled={loading || saving}
        className={`${input} mt-1`}
      >
        {MODES.map((m) => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
      </select>

      {/* Provider preference -- only consulted in provider mode. */}
      <div className={`mt-4 ${providerLocked ? 'pointer-events-none opacity-50' : ''}`}>
        <div className="flex items-baseline justify-between">
          <span className="text-sm font-semibold">Preferred providers</span>
          <span className="text-xs text-[var(--color-muted)]">in order</span>
        </div>
        {providerLocked && (
          <p className="mt-1 text-xs text-[var(--color-muted)]">
            Only used in <span className="mono">provider</span> mode.
          </p>
        )}

        {preference.length > 0 && (
          <ul className="mt-2">
            {preference.map((name, i) => (
              <li
                key={name}
                className="flex items-center gap-2 border-b border-[var(--color-line)] py-1.5 last:border-0"
              >
                <span className="mono min-w-0 flex-1 truncate">{name}</span>
                <button
                  type="button"
                  className={iconBtn}
                  disabled={i === 0}
                  title="Move up"
                  onClick={() => move(i, -1)}
                >
                  ▲
                </button>
                <button
                  type="button"
                  className={iconBtn}
                  disabled={i === preference.length - 1}
                  title="Move down"
                  onClick={() => move(i, 1)}
                >
                  ▼
                </button>
                <button
                  type="button"
                  className={iconBtn}
                  title="Remove"
                  onClick={() => setPreference(preference.filter((n) => n !== name))}
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}

        {remaining.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {remaining.map((p) => (
              <button
                key={p.id}
                type="button"
                className="rounded-full border border-[var(--color-line)] px-2 py-0.5 text-xs hover:border-[var(--color-accent)]"
                title={`Prefer ${p.name}`}
                onClick={() => setPreference([...preference, p.name])}
              >
                + {p.name}
              </button>
            ))}
          </div>
        )}
        {!loading && providers.length === 0 && !error && (
          <p className="mt-2 text-sm text-[var(--color-muted)]">No providers found.</p>
        )}
      </div>

      <fieldset
        className="mt-4 border-t border-[var(--color-line)] pt-3"
        disabled={loading || saving}
      >
        <label htmlFor="failover-slots" className="block text-sm font-semibold">
          Provider-diverse backups
        </label>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Prefer backups from different upstreams. The first stream and explicit ordering rules stay
          in place.
        </p>
        <select
          id="failover-slots"
          value={failover.slots}
          onChange={(event) => {
            const slots = Number(event.target.value) as FailoverConfig['slots'];
            setFailover({
              ...failover,
              slots,
              tolerancePercent:
                slots === 0 && !toleranceValid
                  ? String(DEFAULT_FAILOVER.tolerancePercent)
                  : failover.tolerancePercent,
            });
          }}
          className={`${input} mt-1`}
        >
          <option value={0}>Off</option>
          <option value={2}>First backup</option>
          <option value={3}>First two backups</option>
        </select>
        {failover.slots !== 0 && (
          <div className="mt-3 space-y-3">
            <label className="block text-sm">
              Maximum quality score drop (%)
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                value={failover.tolerancePercent}
                aria-invalid={!toleranceValid}
                onChange={(event) =>
                  setFailover({ ...failover, tolerancePercent: event.target.value })
                }
                className={`${input} mt-1`}
              />
              <span className="mt-1 block text-xs text-[var(--color-muted)]">
                Relative to the stream that the backup displaces. At 0%, only equal or higher scores
                qualify.
              </span>
            </label>
            <details>
              <summary className="cursor-pointer text-sm font-medium">Shared upstreams</summary>
              <p className="mt-1 text-xs text-[var(--color-muted)]">
                Give providers the same name if one outage can affect them together. Podium ignores
                case when it compares names. Leave a field blank to treat that provider separately.
                These names do not set connection limits.
              </p>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {domainProviders.map((provider) => (
                  <label key={provider.id} className="block text-sm">
                    {provider.name}
                    <input
                      value={failover.failureDomains[provider.id] ?? ''}
                      onChange={(event) => {
                        const failureDomains = { ...failover.failureDomains };
                        if (event.target.value) failureDomains[provider.id] = event.target.value;
                        else delete failureDomains[provider.id];
                        setFailover({ ...failover, failureDomains });
                      }}
                      onBlur={(event) => {
                        const name = event.target.value.trim();
                        if (name === event.target.value) return;
                        const failureDomains = { ...failover.failureDomains };
                        if (name) failureDomains[provider.id] = name;
                        else delete failureDomains[provider.id];
                        setFailover({ ...failover, failureDomains });
                      }}
                      placeholder="Independent provider"
                      className={`${input} mt-1`}
                    />
                  </label>
                ))}
              </div>
            </details>
          </div>
        )}
        {!toleranceValid && (
          <p role="alert" className="mt-1 text-sm text-[var(--color-bad)]">
            Enter a whole percentage from 0 to 100.
          </p>
        )}
      </fieldset>

      <fieldset
        className="mt-4 border-t border-[var(--color-line)] pt-3"
        disabled={loading || saving}
      >
        <label className="flex items-center gap-2 text-sm font-semibold">
          <input
            type="checkbox"
            checked={retention.enabled}
            onChange={(event) =>
              setRetention({
                ...(retentionValid ? retention : retentionDraft(DEFAULT_PRIMARY_RETENTION)),
                enabled: event.target.checked,
              })
            }
          />
          Retain a healthy primary
        </label>
        <p className="mt-1 text-sm text-[var(--color-muted)]">
          Keep the first stream until a challenger shows enough improvement on fresh checks. An
          ineligible first stream can still be replaced immediately.
        </p>
        {retention.enabled && (
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              Required quality improvement (%)
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                value={retention.improvementPercent}
                onChange={(event) =>
                  setRetention({ ...retention, improvementPercent: event.target.value })
                }
                className={`${input} mt-1`}
              />
            </label>
            <label className="block text-sm">
              Consecutive fresh comparisons
              <input
                type="number"
                min={1}
                max={10}
                step={1}
                value={retention.observations}
                onChange={(event) =>
                  setRetention({ ...retention, observations: event.target.value })
                }
                className={`${input} mt-1`}
              />
            </label>
          </div>
        )}
        {!retentionValid && (
          <p role="alert" className="mt-1 text-sm text-[var(--color-bad)]">
            Enter a whole percentage from 0 to 100 and a whole number of comparisons from 1 to 10.
          </p>
        )}
      </fieldset>

      {/* Advanced: quality weights. */}
      <div className="mt-4">
        <button
          type="button"
          className="text-sm text-[var(--color-muted)] underline hover:text-[var(--color-accent)]"
          onClick={() => setAdvanced(!advanced)}
        >
          {advanced ? '▾' : '▸'} Advanced (quality weights)
        </button>
        {advanced && (
          <div className="mt-2">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
              {WEIGHT_FIELDS.map((f) => (
                <label key={f.key} className="block text-xs text-[var(--color-muted)]">
                  {f.label}
                  <input
                    value={weights[f.key]}
                    onChange={(e) => setWeights({ ...weights, [f.key]: e.target.value })}
                    inputMode="numeric"
                    className={`${input} mt-1`}
                  />
                </label>
              ))}
            </div>
            <label className="mt-3 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={weights.preferH265}
                onChange={(e) => setWeights({ ...weights, preferH265: e.target.checked })}
              />
              Prefer H.265 / HEVC over H.264
            </label>
            <label className="mt-3 block text-xs text-[var(--color-muted)]">
              Preferred HDR format
              <select
                value={weights.hdrPreference}
                onChange={(e) =>
                  setWeights({ ...weights, hdrPreference: e.target.value as HdrPreference })
                }
                className={`${input} mt-1`}
              >
                {HDR_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <span className="mt-1 block">
                Tilts the ranking toward one HDR flavour, using the HDR weight above. SDR and
                untagged streams sit halfway, so they can overtake the flavour you did not pick. New
                installs: no preference.
              </span>
            </label>
            <div className="mt-3 grid grid-cols-2 gap-3">
              <label className="block text-xs text-[var(--color-muted)]">
                HEVC bitrate factor
                <input
                  value={weights.hevcBitrateFactor}
                  onChange={(e) => setWeights({ ...weights, hevcBitrateFactor: e.target.value })}
                  inputMode="decimal"
                  className={`${input} mt-1`}
                />
                <span className="mt-1 block">
                  What one kbps of HEVC is worth in H.264 kbps. The codec checkbox adds a flat bonus
                  instead, which cannot scale with the bitrate. New installs: 1.6.
                </span>
              </label>
              <label className="block text-xs text-[var(--color-muted)]">
                UHD full-marks bitrate (kbps)
                <input
                  value={weights.uhdBitrateKbps}
                  onChange={(e) => setWeights({ ...weights, uhdBitrateKbps: e.target.value })}
                  inputMode="numeric"
                  className={`${input} mt-1`}
                />
                <span className="mt-1 block">
                  The bitrate that scores full marks above 1080p. The 12000 that suits 1080p leaves
                  most 4K streams tied at the ceiling. New installs: 24000.
                </span>
              </label>
              <label className="block text-xs text-[var(--color-muted)]">
                Max drops per hour
                <input
                  value={weights.maxDropsPerHour}
                  onChange={(e) => setWeights({ ...weights, maxDropsPerHour: e.target.value })}
                  inputMode="decimal"
                  className={`${input} mt-1`}
                />
                <span className="mt-1 block">
                  A stream measured dropping more often than this is ranked after every stream that
                  is not, whatever its picture looks like — and is never served first. Needs at
                  least two observed drops before it can fire. 0 turns it off, which is the default:
                  the Stability weight above handles the ordinary case without a cliff.
                </span>
              </label>
            </div>
            <p className="mt-2 text-xs text-[var(--color-muted)]">
              Relative weights for the quality score (higher = more important). They are normalised
              by their total, so only their size relative to each other matters. The HDR format and
              the two fields above are not weights.
            </p>
            <p className="mt-1 text-xs text-[var(--color-muted)]">
              Audio prefers surround where a channel is carried both with and without it. New
              installs: 0.1, which breaks a tie between streams whose video already matches without
              letting audio outrank resolution or bitrate.
            </p>
            {/* Said once. Each of these three settings used to carry its own
                copy of it, which is most of why this small print ran to a
                hundred words. */}
            <p className="mt-1 text-xs text-[var(--color-muted)]">
              Installs that predate any of these settings keep the old behaviour until you raise the
              value.
            </p>
            <button
              type="button"
              className="mt-2 text-xs text-[var(--color-muted)] underline hover:text-[var(--color-accent)]"
              onClick={() => setWeights(defaults)}
            >
              Reset to defaults
            </button>
          </div>
        )}
      </div>

      {!loading && dirty && (
        <div className="mt-4">
          <RankingPreview
            url="/api/ordering"
            body={draft}
            disabled={saving || !toleranceValid || !retentionValid}
          />
        </div>
      )}
      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          className={btn}
          disabled={loading || saving || !dirty || !toleranceValid || !retentionValid}
          onClick={save}
        >
          {saving ? 'Saving…' : 'Save ranking'}
        </button>
        {/* Saying it beats implying it. The button going grey was the only
            confirmation a save had happened, which reads identically to a
            save that silently did nothing. Hidden again the moment the form
            is dirty, so it cannot outlive the edit it confirmed. */}
        {!saving && !dirty && justSaved && (
          <span role="status" className="text-sm text-[var(--color-accent)]">
            Saved. The worker picks these up on its next pass.
          </span>
        )}
        {saving && (
          <span className="text-sm text-[var(--color-muted)]">Writing the ordering block…</span>
        )}
      </div>
    </div>
  );
}
