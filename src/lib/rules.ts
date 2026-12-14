/**
 * Loading and validating the rules file.
 *
 * Both schema 1 (the legacy all-regex export) and schema 2 (aliases) load here,
 * so a migration can be done incrementally -- convert the channels you care
 * about, leave the rest as regex.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { z } from 'zod';
import {
  type ChannelRule,
  type CompiledPattern,
  DEFAULT_GUARDS,
  type Guards,
  Matcher,
} from './matcher';
import { DEFAULT_ORDERING, type OrderingConfig } from './ordering';
import { DEFAULT_PRIMARY_RETENTION, parsePrimaryRetention } from './primary-retention-config';
import { DEFAULT_FAILOVER, parseFailover } from './provider-failover';
import { groupFilter } from './provider-groups';
import {
  invalidMaxResolution,
  invalidMinResolution,
  type MaxResolution,
  type MinResolution,
  parseMaxResolution,
  parseMinResolution,
} from './resolution';
import {
  NEW_INSTALL_AUDIO,
  NEW_INSTALL_HDR,
  NEW_INSTALL_HEVC_FACTOR,
  NEW_INSTALL_STABILITY,
  NEW_INSTALL_UHD_BITRATE_KBPS,
} from './scoring';

const patternSchema = z.object({
  pattern: z.string(),
  m3u_accounts: z.unknown().optional(),
  step_order: z.coerce.number().optional(),
});

const channelSchema = z.object({
  // Imported rule sets persist channel_id as TEXT. Dispatcharr's ids are
  // integers, so an uncoerced key silently matches nothing at all.
  channel_id: z.coerce.number(),
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  aliases: z.array(z.string()).optional(),
  contains: z.array(z.string()).optional(),
  exclude: z.array(z.string()).optional(),
  include_groups: z.array(z.string()).optional(),
  exclude_groups: z.array(z.string()).optional(),
  alias_group_filters: z.record(z.string(), z.unknown()).optional(),
  alias_providers: z.record(z.string(), z.array(z.number())).optional(),
  alias_provider_group_filters: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  contains_group_filters: z.record(z.string(), z.unknown()).optional(),
  providers: z.unknown().optional(),
  exclude_regions: z.array(z.string()).nullish(),
  exclude_fast: z.boolean().nullish(),
  step_order: z.coerce.number().optional(),
  patterns: z.array(patternSchema).nullish(),
  /** `720p`, `1080p`, `2160p`, or `none` to ignore the group's. See `parseMinResolution`. */
  min_resolution: z.unknown().optional(),
  /** The cap a channel ranks under, same readings as `min_resolution`. */
  max_resolution: z.unknown().optional(),
});

const defaultsSchema = z
  .object({
    exclude_regions: z.array(z.string()).optional(),
    exclude_timeshift: z.boolean().optional(),
    exclude_radio: z.boolean().optional(),
    exclude_fast: z.boolean().optional(),
    /** Provider group name globs whose streams nothing may claim. */
    exclude_groups: z.array(z.string()).optional(),
    /** Literal text deleted from every stream name. See `Guards.strip`. */
    strip: z.array(z.string()).optional(),
    max_prefix_segments: z.coerce.number().optional(),
    min_resolution: z.unknown().optional(),
    max_resolution: z.unknown().optional(),
    case_sensitive: z.boolean().optional(),
    require_exact_match: z.boolean().optional(),
  })
  .optional();

// Permissive on purpose: a typo'd mode or stray weight must not fail the whole
// rules file (and with it every channel's matching). Unknown values fall back to
// the defaults in `parseOrdering` rather than throwing the parse.
const orderingWeightsSchema = z
  .object({
    resolution: z.coerce.number().optional(),
    bitrate: z.coerce.number().optional(),
    fps: z.coerce.number().optional(),
    codec: z.coerce.number().optional(),
    audio: z.coerce.number().optional(),
    hdr: z.coerce.number().optional(),
    hdr_preference: z.string().optional(),
    prefer_h265: z.boolean().optional(),
    min_bitrate_kbps: z.coerce.number().optional(),
    hevc_bitrate_factor: z.coerce.number().optional(),
    uhd_bitrate_kbps: z.coerce.number().optional(),
    stability: z.coerce.number().optional(),
    max_drops_per_hour: z.coerce.number().optional(),
  })
  .optional();

const orderingSchema = z
  .object({
    mode: z.string().optional(),
    provider_preference: z.array(z.string()).optional(),
    failover: z.unknown().optional(),
    primary_retention: z.unknown().optional(),
    weights: orderingWeightsSchema,
  })
  .optional();

export const rulesDocSchema = z.object({
  schema: z.number().optional(),
  source: z.string().optional(),
  defaults: defaultsSchema,
  channels: z.array(channelSchema).default([]),
  groups: z.record(z.string(), z.unknown()).optional(),
  group_patterns: z.array(z.unknown()).optional(),
  ordering: orderingSchema,
  system_settings: z.record(z.string(), z.unknown()).optional(),
});

export type RulesDoc = z.infer<typeof rulesDocSchema>;

export interface LoadReport {
  matcher: Matcher;
  loaded: number;
  aliasBased: number;
  regexBased: number;
  skippedPatterns: string[];
  ordering: OrderingConfig;
  /**
   * Resolution floors set on individual channels, `null` for an explicit
   * `none`. Kept beside the matcher rather than on `ChannelRule`, because a
   * channel ranked off its own assignment has no rule to carry one -- and those
   * are exactly the channels most likely to want it.
   */
  channelFloors: Map<number, MinResolution | null>;
  /** Resolution ceilings set on individual channels, same shape as the floors. */
  channelCeilings: Map<number, MaxResolution | null>;
  /**
   * Floors or ceilings written in the file that could not be read, as
   * `where: text`.
   *
   * An unreadable bound is ignored rather than fatal -- one typo must not cost
   * every channel its matching -- but ignoring it in silence is how an operator
   * ends up certain they set one, watching a channel ranked without it.
   * Reported like `skippedPatterns`, and for the same reason.
   */
  invalidFloors: string[];
  invalidOrdering: string[];
}

/**
 * Compile a Python-flavoured regex for JavaScript.
 *
 * The exported patterns all begin with Python's inline `(?i)` flag, which JS
 * `RegExp` rejects outright -- every regex carried forward from an imported rule
 * set fails to compile without this translation, and the channels they belong to
 * silently stop matching.
 *
 * Only leading inline flags are handled. Python allows them mid-pattern; JS has
 * no equivalent, so anything else is left to fail loudly rather than be
 * quietly mistranslated.
 */
export function compilePattern(source: string, baseFlags: string): RegExp {
  let text = source;
  const flags = new Set(baseFlags);

  const inline = /^\(\?([imsx]+)\)/.exec(text);
  if (inline) {
    for (const flag of inline[1]!) {
      // 'x' (verbose) and 's' (dotall) have no direct JS equivalent worth
      // guessing at; 's' maps cleanly, 'x' is dropped and would change meaning
      // only for patterns with literal whitespace, which these do not have.
      if (flag === 'i') flags.add('i');
      else if (flag === 'm') flags.add('m');
      else if (flag === 's') flags.add('s');
    }
    text = text.slice(inline[0].length);
  }

  return new RegExp(text, [...flags].join(''));
}

/** Normalise a stored m3u_accounts value, which may be a JSON *string*. */
export function parseProviders(raw: unknown): Set<number> | null {
  if (raw === null || raw === undefined || raw === '' || raw === 'null') return null;
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (Array.isArray(value) && value.length > 0) {
    return new Set(value.map((x) => Number(x)).filter((x) => Number.isFinite(x)));
  }
  return null;
}

function globalSettings(doc: RulesDoc): Record<string, unknown> {
  const raw = doc.system_settings?.channel_regex_global_settings;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      /* fall through to defaults */
    }
  }
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  return (doc.defaults ?? {}) as Record<string, unknown>;
}

/**
 * Parse the top-level `ordering` block into an `OrderingConfig`.
 *
 * Snake-case weight keys map to the camelCase `Weights` shape the rest of the
 * code uses; an unrecognised `mode` falls back to `quality` so a typo degrades
 * to the default rather than failing the load.
 */
function parseOrdering(doc: RulesDoc, invalidOrdering: string[]): OrderingConfig {
  const o = doc.ordering;
  if (!o) return DEFAULT_ORDERING;
  const w = o.weights ?? {};
  const failover = parseFailover(o.failover);
  if (failover.error) invalidOrdering.push(`ordering.failover: ${failover.error}`);
  const retention = parsePrimaryRetention(o.primary_retention);
  if (retention.error) invalidOrdering.push(`ordering.primary_retention: ${retention.error}`);
  const mode: OrderingConfig['mode'] =
    o.mode === 'provider' || o.mode === 'alias' ? o.mode : 'quality';
  return {
    mode,
    providerPreference: o.provider_preference ?? [],
    failover: failover.config ?? DEFAULT_FAILOVER,
    primaryRetention: retention.config ?? DEFAULT_PRIMARY_RETENTION,
    weights: {
      ...(w.resolution !== undefined ? { resolution: w.resolution } : {}),
      ...(w.bitrate !== undefined ? { bitrate: w.bitrate } : {}),
      ...(w.fps !== undefined ? { fps: w.fps } : {}),
      ...(w.codec !== undefined ? { codec: w.codec } : {}),
      ...(w.audio !== undefined ? { audio: w.audio } : {}),
      ...(w.hdr !== undefined ? { hdr: w.hdr } : {}),
      // Same tolerance as `mode`: a value this code does not know degrades to
      // no preference rather than failing every channel's matching.
      ...(w.hdr_preference !== undefined
        ? {
            hdrPreference:
              w.hdr_preference === 'hlg' || w.hdr_preference === 'pq' ? w.hdr_preference : 'none',
          }
        : {}),
      ...(w.prefer_h265 !== undefined ? { preferH265: w.prefer_h265 } : {}),
      ...(w.min_bitrate_kbps !== undefined ? { minBitrateKbps: w.min_bitrate_kbps } : {}),
      ...(w.hevc_bitrate_factor !== undefined ? { hevcBitrateFactor: w.hevc_bitrate_factor } : {}),
      ...(w.uhd_bitrate_kbps !== undefined ? { uhdBitrateKbps: w.uhd_bitrate_kbps } : {}),
      ...(w.stability !== undefined ? { stability: w.stability } : {}),
      ...(w.max_drops_per_hour !== undefined ? { maxDropsPerHour: w.max_drops_per_hour } : {}),
    },
  };
}

/**
 * An empty ruleset. What a fresh install has before anything is imported.
 *
 * It carries the opinions Podium would hold freely: `audio`, and the two
 * bitrate corrections. Each defaults to an inert value in code so that an
 * existing rules file -- which cannot mention a term that did not exist when it
 * was written -- keeps the exact ordering it had. Seeding them here is what
 * makes "off for upgrades, on for new installs" expressible at all, since the
 * two are indistinguishable by the time the weights are read.
 */
export const EMPTY_RULES_DOC = {
  schema: 2,
  defaults: {},
  channels: [],
  ordering: {
    weights: {
      audio: NEW_INSTALL_AUDIO,
      hdr: NEW_INSTALL_HDR,
      hevc_bitrate_factor: NEW_INSTALL_HEVC_FACTOR,
      uhd_bitrate_kbps: NEW_INSTALL_UHD_BITRATE_KBPS,
      // Seeded; `max_drops_per_hour` deliberately is not. See
      // NEW_INSTALL_STABILITY for why the weight ships on and the cliff does not.
      stability: NEW_INSTALL_STABILITY,
    },
  },
};

/**
 * Read a rules file, tolerating its absence.
 *
 * A fresh Longhorn volume has no rules.json. Treating that as fatal would
 * CrashLoop the pod -- including the web container you would use to import
 * rules in the first place.
 */
export function readRulesFile(path: string): { doc: unknown; missing: boolean } {
  try {
    return { doc: JSON.parse(readFileSync(path, 'utf8')), missing: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { doc: EMPTY_RULES_DOC, missing: true };
    }
    throw error;
  }
}

/**
 * Create the rules file if it is not there, and report whether it was created.
 *
 * Self-initialising beats documenting a manual seeding step: a first run on an
 * empty volume should work, not require someone to copy a file in before the
 * app will do anything.
 */
export function ensureRulesFile(path: string): boolean {
  if (existsSync(path)) return false;
  mkdirSync(dirname(path), { recursive: true });
  // Written via a temp file for the same reason every other write here is: a
  // crash mid-write must not leave an unparseable rules file behind.
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(EMPTY_RULES_DOC, null, 1), 'utf8');
  renameSync(tmp, path);
  return true;
}

export function loadRules(raw: unknown): LoadReport {
  const doc = rulesDocSchema.parse(raw);
  const invalidOrdering: string[] = [];
  const ordering = parseOrdering(doc, invalidOrdering);
  const settings = globalSettings(doc);
  const caseSensitive = Boolean(settings.case_sensitive ?? false);
  const requireExactMatch = Boolean(settings.require_exact_match ?? false);

  const defaults = doc.defaults ?? {};
  const guards: Guards = {
    regions: new Set((defaults.exclude_regions ?? []).map((x) => x.toUpperCase())),
    timeshift: defaults.exclude_timeshift ?? DEFAULT_GUARDS.timeshift,
    radio: defaults.exclude_radio ?? DEFAULT_GUARDS.radio,
    fast: defaults.exclude_fast ?? DEFAULT_GUARDS.fast,
    maxPrefixSegments: defaults.max_prefix_segments ?? DEFAULT_GUARDS.maxPrefixSegments,
    excludeGroups: (defaults.exclude_groups ?? [])
      .map((glob) => glob.trim())
      .filter((glob) => glob.length > 0),
    strip: (defaults.strip ?? []).map((entry) => entry.trim()).filter((entry) => entry.length > 0),
  };

  const flags = caseSensitive ? '' : 'i';
  const rules = new Map<number, ChannelRule>();
  const skippedPatterns: string[] = [];
  const channelFloors = new Map<number, MinResolution | null>();
  const channelCeilings = new Map<number, MaxResolution | null>();
  const invalidFloors: string[] = [];

  const checkBounds = (
    label: string,
    bounds: { min_resolution?: unknown; max_resolution?: unknown },
  ) => {
    const floor = invalidMinResolution(bounds.min_resolution);
    if (floor) invalidFloors.push(`${label}: min_resolution "${floor}"`);
    const ceiling = invalidMaxResolution(bounds.max_resolution);
    if (ceiling) invalidFloors.push(`${label}: max_resolution "${ceiling}"`);
  };
  checkBounds('defaults', defaults);
  for (const [index, raw] of (doc.group_patterns ?? []).entries()) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    checkBounds(`group pattern ${index + 1}`, raw);
  }

  // Groups are read for their bounds only; `parsePolicies` owns the rest. A
  // typo here is as silent as one on a channel, and as worth saying out loud.
  for (const [groupId, raw] of Object.entries(doc.groups ?? {})) {
    const extra = raw as { min_resolution?: unknown; max_resolution?: unknown };
    const badFloor = invalidMinResolution(extra.min_resolution);
    if (badFloor) invalidFloors.push(`group ${groupId}: min_resolution "${badFloor}"`);
    const badCeiling = invalidMaxResolution(extra.max_resolution);
    if (badCeiling) invalidFloors.push(`group ${groupId}: max_resolution "${badCeiling}"`);
  }

  for (const entry of doc.channels) {
    if (entry.enabled === false) continue;
    // Read before the no-matchers bail-out below, which would otherwise throw
    // away the bounds on every assignment-only channel.
    const floor = parseMinResolution(entry.min_resolution);
    if (floor !== undefined) channelFloors.set(entry.channel_id, floor);
    const badFloor = invalidMinResolution(entry.min_resolution);
    if (badFloor) {
      invalidFloors.push(`channel ${entry.channel_id}: min_resolution "${badFloor}"`);
    }
    const ceiling = parseMaxResolution(entry.max_resolution);
    if (ceiling !== undefined) channelCeilings.set(entry.channel_id, ceiling);
    const badCeiling = invalidMaxResolution(entry.max_resolution);
    if (badCeiling) {
      invalidFloors.push(`channel ${entry.channel_id}: max_resolution "${badCeiling}"`);
    }

    const patterns: CompiledPattern[] = [];
    for (const spec of entry.patterns ?? []) {
      if (!spec.pattern) continue;
      try {
        patterns.push({
          regex: compilePattern(spec.pattern, flags),
          stepOrder: spec.step_order ?? 0,
          providers: parseProviders(spec.m3u_accounts),
        });
      } catch (error) {
        // An invalid pattern is an operator error worth surfacing, not a crash.
        skippedPatterns.push(`channel ${entry.channel_id}: ${String(error)}`);
      }
    }
    patterns.sort((a, b) => a.stepOrder - b.stepOrder);

    const rule: ChannelRule = {
      channelId: entry.channel_id,
      name: entry.name ?? '',
      aliases: entry.aliases ?? [],
      contains: entry.contains ?? [],
      exclude: entry.exclude ?? [],
      patterns,
      providers: parseProviders(entry.providers),
      stepOrder: entry.step_order ?? 0,
      excludeRegions:
        entry.exclude_regions === null || entry.exclude_regions === undefined
          ? null
          : new Set(entry.exclude_regions.map((x) => x.toUpperCase())),
      excludeFast: entry.exclude_fast ?? null,
      groupFilter:
        entry.include_groups !== undefined || entry.exclude_groups !== undefined
          ? groupFilter(entry)
          : undefined,
      aliasGroupFilters: Object.fromEntries(
        Object.entries(entry.alias_group_filters ?? {}).map(([key, value]) => [
          key,
          groupFilter(value),
        ]),
      ),
      aliasProviders: Object.fromEntries(
        Object.entries(entry.alias_providers ?? {}).map(([alias, ids]) => [alias, new Set(ids)]),
      ),
      aliasProviderGroupFilters: Object.fromEntries(
        Object.entries(entry.alias_provider_group_filters ?? {}).map(([alias, providers]) => [
          alias,
          Object.fromEntries(
            Object.entries(providers).map(([id, filter]) => [id, groupFilter(filter)]),
          ),
        ]),
      ),
      containsGroupFilters: Object.fromEntries(
        Object.entries(entry.contains_group_filters ?? {}).map(([key, value]) => [
          key,
          groupFilter(value),
        ]),
      ),
    };

    if (rule.aliases.length === 0 && rule.contains.length === 0 && rule.patterns.length === 0) {
      continue;
    }
    rules.set(rule.channelId, rule);
  }

  const aliasBased = [...rules.values()].filter((r) => r.aliases.length > 0).length;
  const regexBased = [...rules.values()].filter(
    (r) => r.patterns.length > 0 && r.aliases.length === 0,
  ).length;

  return {
    matcher: new Matcher(rules, guards, caseSensitive, requireExactMatch),
    loaded: rules.size,
    aliasBased,
    regexBased,
    skippedPatterns,
    ordering,
    channelFloors,
    channelCeilings,
    invalidFloors,
    invalidOrdering,
  };
}
