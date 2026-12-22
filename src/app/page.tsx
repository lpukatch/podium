'use client';

import { ChevronDown, ChevronUp, LoaderCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AttentionKind } from '@/lib/attention';
import {
  matchesReliability,
  RELIABILITY_METRICS,
  RELIABILITY_STATES,
} from '@/lib/channel-reliability';
import {
  CHANNEL_VIEW_KEYS,
  type ChannelView,
  countChannelOptions,
  DEFAULT_CHANNEL_VIEW,
  readChannelView,
  writeChannelView,
} from '@/lib/channel-view';
import { CONTENT_QUEUE_NOTE } from '@/lib/content-display';
import type { DeadResponse } from '@/lib/dead';
import { DISPATCHARR_SETUP } from '@/lib/dispatcharr-setup';
import { CHANNEL_ACTIONS, type ChannelAction, PALETTE_QUERY_LIMIT } from '@/lib/palette-search';
import type { ProviderGroupFilter } from '@/lib/provider-groups';
import { RESOLUTION_CHOICES } from '@/lib/resolution';
import type { SharedStreamClaim } from '@/lib/shared-claims';
import { describeSoakAudio } from '@/lib/soak-audio';
import { describeSoakBlackout } from '@/lib/soak-blackout';
import { describeSoakSamplerFailure } from '@/lib/soak-diagnostics';
import { describeSoakProgress } from '@/lib/soak-progress';
import { describeSoakVideoCoverage, describeSoakVisual } from '@/lib/soak-visual';
import type { StoredSoakResult } from '@/lib/store';
import { VERSION } from '@/lib/version';
import { AttentionInbox } from './attention-inbox';
import { BackupView } from './backup-view';
import { ChangeHistory } from './change-history';
import { ChannelPause } from './channel-pause';
import { ChannelReliabilityView, useChannelReliability } from './channel-reliability-view';
import { CheckPanel } from './check-panel';
import { CommandPalette } from './command-palette';
import { StreamContent, useContentClock } from './content-health';
import { DeadView } from './dead-view';
import { NameNoiseView } from './name-noise-view';
import { OrderingView } from './ordering-view';
import { PlaybackReports } from './playback-reports';
import { type ProbeProgress, probeChannels, probeNote } from './probe-loop';
import { ProgressView } from './progress-view';
import { ProviderGroupFilterEditor } from './provider-group-filter';
import { QualityView } from './quality-view';
import { RankingPreview } from './ranking-preview';
import { SavedChannelViews } from './saved-channel-views';
import { SettingsView } from './settings-view';
import { SharedStreamClaims } from './shared-stream-claims';
import { StatsView } from './stats-view';
import { StreamGroupsView } from './stream-groups-view';
import { StreamSearch } from './stream-search';
import { ThemeToggle } from './theme-toggle';
import { WorkerStatus } from './worker-status';

type Mode = 'always' | 'never' | 'after_epg_start' | 'assigned';
type Tab = keyof typeof TAB_LABELS;
type SettingsSection = 'general' | 'ordering' | 'stream-groups' | 'name-noise' | 'backup';

interface PolicyPatch {
  pattern?: string;
  mode?: Mode;
  audioOnly?: boolean;
  measureOnly?: boolean;
  groupFilter?: ProviderGroupFilter | null;
  minResolution?: string;
  maxResolution?: string;
  preferredAudioLanguage?: string;
  graceMinutes?: number;
}

interface PolicyDraft {
  url: string;
  label: string;
  patch?: PolicyPatch;
  createdPattern?: string;
}

interface ChannelRow {
  id: number;
  name: string;
  tvgId: string;
  assigned: number;
  paused?: boolean;
  pausedUntil?: number | null;
  matched: number;
  aliases: string[];
  contains: string[];
  exclude: string[];
  providers?: number[] | null;
  groupFilter?: ProviderGroupFilter | null;
  aliasGroupFilters?: Record<string, ProviderGroupFilter>;
  aliasProviders?: Record<string, number[]>;
  aliasProviderGroupFilters?: Record<string, Record<string, ProviderGroupFilter>>;
  containsGroupFilters?: Record<string, ProviderGroupFilter>;
  patterns: string[];
  regexCount: number;
  hasRule: boolean;
  /** No rule, but an `assigned`/after-kickoff group: ranked off what it carries. */
  assignmentOnly?: boolean;
  /**
   * Dispatcharr itself classifies this channel as radio: audio-only, no group
   * toggle involved. Read-only here -- the classification lives upstream.
   */
  radio?: boolean;
  /** This channel's own floor: `null` takes the group's, `none` opts out of it. */
  minResolution?: string | null;
  /** This channel's own ceiling, same readings as the floor. */
  maxResolution?: string | null;
}

interface PatternRule {
  pattern: string;
  mode: Mode;
  /**
   * Camel case because /api/state serves the *parsed* policy, not the rules
   * file. Read as `audio_only` here for as long as this row has existed, which
   * is why the audio pill has never once rendered.
   */
  audioOnly?: boolean;
  measureOnly?: boolean;
  minResolution?: string;
  maxResolution?: string;
  graceMinutes?: number;
}

interface GroupRow {
  id: number;
  name: string;
  mode: Mode;
  fromPattern: boolean;
  /** Minutes after kickoff before an after-kickoff group is probed. */
  grace?: number;
  audioOnly?: boolean;
  measureOnly?: boolean;
  /** Resolved, so a floor that comes from a name rule shows here too. */
  minResolution?: string | null;
  /** The ceiling, resolved the same way. */
  maxResolution?: string | null;
  preferredAudioLanguage?: string | null;
  groupFilter?: ProviderGroupFilter;
  channels: number;
  ruled: number;
  matchedChannels: number;
  links: number;
  /** When this group was asked to re-check from scratch, if it still is. */
  refreshQueuedAt: number | null;
  rows: ChannelRow[];
}

interface StreamRow {
  id: number;
  raw: string;
  normalized: string;
  prefixes: string[];
  quality: { tier: string; codec: string; fps: number };
  provider: string;
  providerGroup?: string | null;
  assigned: boolean;
  currentRank: number | null;
  lastProbedAt: number | null;
  lastAlive: boolean | null;
  lastHeight: number | null;
  lastBitrateKbps: number | null;
  joinPrebufferSeconds: number | null;
  lastBlack: boolean | null;
  lastSoak: StoredSoakResult | null;
  audioOnly?: boolean;
  intentionalLoop?: boolean;
  contentOrdering?: boolean;
  holdingScreenAt?: number;
}

interface Preview {
  total: number;
  matched: StreamRow[];
  orphaned: StreamRow[];
  assignedCount: number;
  newlyMatched: number;
  sharedStreamCount?: number;
  sharedStreams?: SharedStreamClaim[];
  currentOrder: StreamRow[];
  aliasSources?: Record<
    string,
    Array<{ id: number; name: string; groups: Array<{ name: string; count: number }> }>
  >;
  groupCounts?: Record<string, number>;
}

/** "3m ago" / "2h ago" / "never" -- the question is freshness, not the date. */
function since(ms: number | null): string {
  if (!ms) return 'never checked';
  const s = Math.max(Math.round((Date.now() - ms) / 1000), 0);
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

// The hint is the whole difference between "Always" and "Assigned", and picking
// the wrong one is silent -- a group set to Always where nothing has a rule
// simply never gets checked, which reads as podium being broken.
const MODES: Array<{ value: Mode; label: string; hint: string }> = [
  {
    value: 'always',
    label: 'Always',
    hint: 'Checks the channels you have given a rule, on the normal freshness schedule. Channels with no rule are left alone.',
  },
  { value: 'never', label: 'Never', hint: 'Never checked, and the order is left as it is.' },
  {
    value: 'after_epg_start',
    label: 'After kickoff',
    hint: 'For event channels: checked a set number of minutes after the live EPG programme starts. A channel with no rule is ranked off the streams it already carries.',
  },
  {
    value: 'assigned',
    label: 'Assigned',
    hint: 'Normal schedule, and a channel with no rule is ranked off the streams it already carries. For lineups you have already set by hand: Podium only reorders, it never assigns.',
  },
];

/** The short form, for a chip with no room to explain itself. */
const MODE_CHIP: Record<Mode, string> = {
  always: 'always',
  never: 'never',
  after_epg_start: 'kickoff',
  assigned: 'assigned',
};

/**
 * Minutes after kickoff to wait before probing. A menu rather than a free
 * field: it saves on change like the floor beside it, and a value set by hand
 * in the rules file is added to the list rather than shown as a blank.
 */
const GRACE_CHOICES = [0, 1, 2, 3, 5, 10, 15, 20, 30];
const graceChoices = (current: number): number[] =>
  [...new Set([...GRACE_CHOICES, current])].sort((a, b) => a - b);
const GRACE_TITLE =
  'How long after the live programme starts before its streams are checked. Too soon, and a feed that is about to come up is recorded as dead.';

/** Modes where a channel with no rule is still ranked, off its own assignment. */
const RANKS_ASSIGNED = new Set<Mode>(['after_epg_start', 'assigned']);

/**
 * Channels in a group that can be probed on-demand.
 * Under 'always', requires a rule.
 * Under 'assigned' or 'after_epg_start', includes ruleless channels with assigned streams.
 * Under 'never', none are probeable.
 */
export function probeableChannelsForGroup(group: Pick<GroupRow, 'mode' | 'rows'>): ChannelRow[] {
  if (group.mode === 'never') return [];
  return group.rows.filter(
    (c) =>
      c.hasRule || Boolean(c.assignmentOnly) || (RANKS_ASSIGNED.has(group.mode) && c.assigned > 0),
  );
}

export function resolveChannelSelection(
  groups: GroupRow[],
  ungrouped: ChannelRow[],
  groupId: number | null,
  channelId: number | null,
): { group: GroupRow | null; channel: ChannelRow | null } {
  const group = groups.find((row) => row.id === groupId) ?? null;
  if (channelId === null) return { group, channel: null };
  const channel = (groupId === null ? ungrouped : group?.rows)?.find((row) => row.id === channelId);
  if (channel) return { group, channel };
  for (const owner of groups) {
    if (owner === group) continue;
    const row = owner.rows.find((row) => row.id === channelId);
    if (row) return { group: owner, channel: row };
  }
  return { group, channel: null };
}

/**
 * How much of a group podium is actually working on.
 *
 * "0/40 ruled" is the wrong thing to say about a group whose rule-less channels
 * are ranked off their own assignment -- they are managed, and the count that
 * looks like nothing is happening is the one thing it must not imply.
 */
function coverage(g: GroupRow): string {
  return RANKS_ASSIGNED.has(g.mode)
    ? `${g.matchedChannels}/${g.channels} ranked`
    : `${g.ruled}/${g.channels} ruled`;
}

const card = 'rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)]';
const pill = 'inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap';
const btn =
  'rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-2 text-[15px] hover:border-[var(--color-accent)] disabled:opacity-50';
const rowCls =
  'flex w-full items-center justify-between gap-4 border-b border-[var(--color-line)] px-5 py-4 text-left hover:bg-[var(--color-accent-soft)] active:bg-[var(--color-accent-soft)]';
const chip = (on: boolean) =>
  `rounded-lg border px-3 py-1.5 text-sm ${
    on
      ? 'border-[var(--color-accent-solid)] bg-[var(--color-accent-solid)] text-[var(--color-on-accent)]'
      : 'border-[var(--color-line)] text-[var(--color-muted)]'
  }`;

const TAB_LABELS = {
  stats: 'Dashboard',
  dead: 'Needs attention',
  all: 'All channels',
  groups: 'Groups',
  rules: 'Rules',
  streams: 'Stream search',
  progress: 'Live progress',
  stability: 'Stability & loops',
  providers: 'Providers',
  history: 'Change history',
  ranking: 'Ranking',
  quality: 'Quality insights',
  matching: 'Name matching',
  settings: 'Settings',
};

const AREAS: Array<{ id: string; label: string; views: [Tab, ...Tab[]] }> = [
  { id: 'overview', label: 'Overview', views: ['stats', 'dead'] },
  { id: 'channels', label: 'Channels', views: ['all', 'groups', 'rules', 'streams'] },
  {
    id: 'reliability',
    label: 'Reliability',
    views: ['progress', 'stability', 'providers', 'history'],
  },
  {
    id: 'optimization',
    label: 'Optimization',
    views: ['ranking', 'quality', 'matching'],
  },
  { id: 'settings', label: 'Settings', views: ['settings'] },
];

const areaForTab = (tab: Tab) => AREAS.find((area) => area.views.includes(tab)) ?? AREAS[0]!;
const DEFAULT_TAB: Tab = 'stats';
const STABILITY_FINDINGS: ReadonlySet<AttentionKind> = new Set([
  'stall',
  'freeze',
  'loop',
  'holding-screen',
]);

const CHANNEL_ACTION_LABELS: Record<ChannelAction, string> = {
  check: 'Check',
  soak: 'Soak test',
  rules: 'Edit rules',
  history: 'Change history',
};

export function tabFromUrl(params: URLSearchParams): Tab {
  const tab = params.get('tab');
  if (tab && Object.hasOwn(TAB_LABELS, tab)) return tab as Tab;
  // Older links to a group or channel omitted the tab entirely.
  return ['group', 'channel'].some((key) => {
    const id = Number(params.get(key));
    return Number.isInteger(id) && id > 0;
  })
    ? 'groups'
    : DEFAULT_TAB;
}

/** Views backed entirely by their own API need no stream catalogue at mount. */
export function needsCatalogue(tab: Tab): boolean {
  return (
    tab === 'groups' || tab === 'all' || tab === 'rules' || tab === 'dead' || tab === 'quality'
  );
}

// Five views used to stack down one page, so Backup sat below 8,000 pixels of
// probe timers -- and the settings form's pinned Save bar let go of the screen
// halfway down, on a card it did not belong to.
const SETTINGS_SECTIONS: Array<[SettingsSection, string]> = [
  ['general', 'App settings'],
  ['ordering', 'Ranking'],
  ['stream-groups', 'Provider groups'],
  ['name-noise', 'Name cleanup'],
  ['backup', 'Backup & restore'],
];

const isSettingsSection = (s: string | null): s is SettingsSection =>
  SETTINGS_SECTIONS.some(([id]) => id === s);

const lines = (text: string) =>
  text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

// An alias input holds a draft until blur, so the blur decides: a draft left
// empty or colliding with another alias keeps the alias it started from.
// Deletion stays on the row's remove button -- a stray blur must not drop an
// alias along with the filters keyed to it.
export function commitAliasEdit(
  aliases: string,
  old: string,
  draft: string,
): { action: 'keep' } | { action: 'rename'; next: string } {
  const next = draft.trim();
  if (!next || (old !== next && aliases.split('\n').includes(next))) return { action: 'keep' };
  return { action: 'rename', next };
}

// A rename carries the per-alias filters to the new name; without this, the
// drawer's per-alias work would silently detach on the first rename.
export function renameFilterKey<T>(
  filters: Record<string, T>,
  from: string,
  to: string,
): Record<string, T> {
  if (!filters[from]) return filters;
  const next = { ...filters, [to]: filters[from]! };
  delete next[from];
  return next;
}

export default function Page() {
  const [groups, setGroups] = useState<GroupRow[]>([]);
  const [ungrouped, setUngrouped] = useState<ChannelRow[]>([]);
  const [patterns, setPatterns] = useState<PatternRule[]>([]);
  const [streamCount, setStreamCount] = useState(0);
  // When the channel/stream catalogue behind this page was crawled. With the
  // snapshot served stale while Dispatcharr is re-fetched in the background,
  // the age is the one thing that keeps that honest.
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  // A catalogue-wide re-check covers every group, so a group that has not been
  // asked for on its own is still being re-checked while this is set.
  const [refreshAllAt, setRefreshAllAt] = useState<number | null>(null);
  /**
   * One line under the soak button that was pressed, and only that one.
   *
   * Scoped rather than shared because a group can be expanded while a channel
   * inside it is open, so both buttons are on screen at once -- and an unscoped
   * note rendered "Queued 847 stream(s)" under the channel button after the
   * group button was pressed, which reads as a promise about the wrong thing.
   */
  const [soakNote, setSoakNote] = useState<{ scope: 'group' | 'channel'; text: string } | null>(
    null,
  );
  const [error, setError] = useState<{
    error: string;
    detail?: string;
    hint?: string;
    /** Not configured yet, as opposed to configured and unreachable. */
    needsSetup?: boolean;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [hasCredentials, setHasCredentials] = useState<boolean | null>(null);
  const [initialNavigationReady, setInitialNavigationReady] = useState(false);
  const catalogueRequest = useRef(false);
  const catalogueLoaded = useRef(false);

  const [tab, setTab] = useState<Tab>(DEFAULT_TAB);
  const [section, setSection] = useState<SettingsSection>('general');
  // Whether the settings form has ever been shown, so its keep-alive container
  // mounts lazily: a session that never opens Settings pays for neither the
  // fetch nor the DOM, and one that has keeps its unsaved edits.
  const [settingsEverOpened, setSettingsEverOpened] = useState(false);
  // The error screen mounts the form too -- setup failures are fixed by typing
  // credentials into it -- so it arms the keep-alive as well. Without this,
  // Retry succeeding unmounts the form (the flag is still false) and whatever
  // the operator typed there is dropped before they ever reach Settings.
  useEffect(() => {
    if (error) setSettingsEverOpened(true);
  }, [error]);
  const sectionRefs = useRef<Partial<Record<SettingsSection, HTMLButtonElement | null>>>({});
  const [groupId, setGroupId] = useState<number | null>(null);
  const [channelId, setChannelId] = useState<number | null>(null);
  const [paletteQuery, setPaletteQuery] = useState<string | null>(null);
  const [channelAction, setChannelAction] = useState<{ target: ChannelAction } | null>(null);
  const [filter, setFilter] = useState('');
  const [channelView, setChannelView] = useState<ChannelView | null>(DEFAULT_CHANNEL_VIEW);
  const [channelPanel, setChannelPanel] = useState<'filters' | 'views' | null>(null);
  const reliabilityFilter = channelView?.reliability ?? null;
  const { report: reliabilityReport, error: reliabilityError } = useChannelReliability(
    tab === 'all' && reliabilityFilter !== null,
  );
  const reliabilityIds = useMemo(
    () =>
      reliabilityFilter === null
        ? null
        : new Set(
            reliabilityReport?.channels
              .filter((row) => matchesReliability(row, reliabilityFilter))
              .map((row) => row.id),
          ),
    [reliabilityFilter, reliabilityReport],
  );
  const [showDisabled, setShowDisabled] = useState(false);
  // Dead streams with their channel attribution, for the Dead chip and the
  // Dead tab. Fetched on demand -- see the effect below -- because it joins
  // the probe cache against the catalogue and has no business sitting in the
  // critical path of /api/state.
  const [deadSummary, setDeadSummary] = useState<DeadResponse | null>(null);
  const [patternText, setPatternText] = useState('');
  const [groupFilter, setGroupFilter] = useState('');
  const [groupSettingsOpen, setGroupSettingsOpen] = useState(true);

  const [providersList, setProvidersList] = useState<Array<{ id: number; name: string }>>([]);
  const [providerGroups, setProviderGroups] = useState<Array<{ id: number; name: string }>>([]);
  const [selectedProviders, setSelectedProviders] = useState<number[] | null>(null);
  const [channelGroupFilter, setChannelGroupFilter] = useState<ProviderGroupFilter | null>(null);
  const [aliasGroupFilters, setAliasGroupFilters] = useState<Record<string, ProviderGroupFilter>>(
    {},
  );
  const [aliasProviders, setAliasProviders] = useState<Record<string, number[]>>({});
  const [aliasProviderGroupFilters, setAliasProviderGroupFilters] = useState<
    Record<string, Record<string, ProviderGroupFilter>>
  >({});
  const [containsGroupFilters, setContainsGroupFilters] = useState<
    Record<string, ProviderGroupFilter>
  >({});
  const [editingAlias, setEditingAlias] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState<{ position: number; text: string } | null>(null);
  const [sourceSearch, setSourceSearch] = useState('');
  const [containsSourceSearch, setContainsSourceSearch] = useState('');
  const [policyError, setPolicyError] = useState('');
  const [policyDraft, setPolicyDraft] = useState<PolicyDraft | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [showAllChannels, setShowAllChannels] = useState(false);
  const [aliases, setAliases] = useState('');
  const [draftAlias, setDraftAlias] = useState('');
  const [contains, setContains] = useState('');
  const [exclude, setExclude] = useState('');
  /** `inherit`, `none`, or a resolution -- what the rule route accepts. */
  const [minResolution, setMinResolution] = useState('inherit');
  const [maxResolution, setMaxResolution] = useState('inherit');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [reportRevision, setReportRevision] = useState(0);
  const previewRequest = useRef(0);
  const [saved, setSaved] = useState('');
  const [removing, setRemoving] = useState<number | null>(null);
  const [removeNote, setRemoveNote] = useState<{ text: string; bad: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [probingGroup, setProbingGroup] = useState(false);
  const [probeProgress, setProbeProgress] = useState<ProbeProgress | null>(null);
  const [probeResultNote, setProbeResultNote] = useState<{ text: string; bad: boolean } | null>(
    null,
  );
  const probeAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (refresh = false) => {
    if (refresh) setDeadSummary(null);
    if (catalogueRequest.current && !refresh) return;
    catalogueRequest.current = true;
    setLoading(true);
    try {
      const resp = await fetch(`/api/state${refresh ? '?refresh=1' : ''}`);
      const text = await resp.text();
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(text);
      } catch {
        setError({ error: 'Unreadable response', detail: text.slice(0, 200) });
        return;
      }
      if (!resp.ok || body.error) {
        setError(body as never);
        return;
      }
      setError(null);
      setGroups(body.groups as GroupRow[]);
      setUngrouped((body.ungrouped ?? []) as ChannelRow[]);
      setPatterns((body.patterns ?? []) as PatternRule[]);
      if (Array.isArray(body.providers)) {
        setProvidersList(body.providers as Array<{ id: number; name: string }>);
      }
      if (Array.isArray(body.providerGroups))
        setProviderGroups(body.providerGroups as Array<{ id: number; name: string }>);
      setStreamCount(body.streamCount as number);
      setFetchedAt((body.fetchedAt as number | null) ?? null);
      setRefreshAllAt((body.refreshAllQueuedAt as number | null) ?? null);
      catalogueLoaded.current = true;
    } catch (e) {
      setError({ error: 'Podium is not responding', detail: String(e) });
    } finally {
      catalogueRequest.current = false;
      setLoading(false);
    }
  }, []);

  // Deep links: every view is addressable, and Back does what it should.
  // Written with the History API rather than the router so that typing in the
  // alias box never triggers a Next navigation.
  const applyUrl = useCallback((params: URLSearchParams) => {
    const tab = tabFromUrl(params);
    const view = readChannelView(params);
    setTab(tab);
    setChannelView(view);
    setChannelPanel(tab === 'all' && view && countChannelOptions(view) > 0 ? 'filters' : null);
    setShowAllChannels(false);
    const s = params.get('section');
    setSection(isSettingsSection(s) ? s : 'general');
    const g = Number(params.get('group'));
    const c = Number(params.get('channel'));
    setGroupId(Number.isInteger(g) && g > 0 ? g : null);
    setChannelId(Number.isInteger(c) && c > 0 ? c : null);
    setPaletteQuery(params.get('search')?.slice(0, PALETTE_QUERY_LIMIT) ?? null);
    const target = CHANNEL_ACTIONS.find((action) => action === params.get('action'));
    setChannelAction(target ? { target } : null);
  }, []);

  useEffect(() => {
    applyUrl(new URLSearchParams(window.location.search));
    // Monitoring and Settings have their own endpoints. Defer the expensive
    // catalogue request until a catalogue-backed view is actually opened.
    setInitialNavigationReady(true);
    const onPop = () => applyUrl(new URLSearchParams(window.location.search));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [applyUrl]);

  useEffect(() => {
    if (!initialNavigationReady || tab !== DEFAULT_TAB) return;
    const controller = new AbortController();
    const checkSetup = async () => {
      try {
        const response = await fetch('/api/settings', { signal: controller.signal });
        if (!response.ok) return;
        const { effective } = await response.json();
        if (!controller.signal.aborted && typeof effective?.hasCredentials === 'boolean') {
          setHasCredentials(effective.hasCredentials);
          if (!effective.hasCredentials) setSettingsEverOpened(true);
        }
      } catch {
        // An unreadable settings response does not mean setup is required.
      }
    };
    void checkSetup();
    return () => controller.abort();
  }, [initialNavigationReady, tab]);

  useEffect(() => {
    if (initialNavigationReady && !catalogueLoaded.current && needsCatalogue(tab)) {
      void load();
    }
  }, [tab, initialNavigationReady, load]);

  const navigate = useCallback(
    (next: {
      tab?: Tab;
      section?: SettingsSection;
      group?: number | null;
      channel?: number | null;
      action?: ChannelAction;
    }) => {
      const params = new URLSearchParams();
      const t = next.tab ?? tab;
      if (t !== DEFAULT_TAB) params.set('tab', t);
      if (t === 'all' && tab === 'all') {
        const current = new URLSearchParams(window.location.search);
        for (const key of CHANNEL_VIEW_KEYS) {
          const value = current.get(key);
          if (value !== null) params.set(key, value);
        }
      }
      // Another tab starts Settings back at the top rather than wherever it
      // was left, which is what a link to ?tab=settings would do too.
      const s = next.section ?? (next.tab === undefined ? section : 'general');
      if (t === 'settings' && s !== 'general') params.set('section', s);
      const g = next.group === undefined ? groupId : next.group;
      const c = next.channel === undefined ? channelId : next.channel;
      if (g) params.set('group', String(g));
      if (c) params.set('channel', String(c));
      if (c && next.action) params.set('action', next.action);
      const qs = params.toString();
      window.history.pushState(null, '', qs ? `?${qs}` : window.location.pathname);
      if (next.tab !== undefined) setTab(next.tab);
      if (t === 'all' && tab !== 'all') {
        setChannelView(DEFAULT_CHANNEL_VIEW);
        setShowAllChannels(false);
      }
      setSection(s);
      if (next.group !== undefined) setGroupId(next.group);
      if (next.channel !== undefined) setChannelId(next.channel);
      setPaletteQuery(null);
      setChannelAction(next.action ? { target: next.action } : null);
    },
    [tab, section, groupId, channelId],
  );

  const changeChannelView = (view: ChannelView, replace = false) => {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', 'all');
    writeChannelView(url.searchParams, view);
    if (replace) window.history.replaceState(null, '', url);
    else window.history.pushState(null, '', url);
    setChannelView(view);
    setShowAllChannels(false);
  };

  // A deep link to Backup should not leave its selected tab outside the
  // narrow settings strip. Keep the page's vertical position unchanged.
  useEffect(() => {
    if (tab !== 'settings') return;
    setSettingsEverOpened(true);
    const selected = sectionRefs.current[section];
    const strip = selected?.parentElement;
    if (!selected || !strip) return;
    const start = selected.offsetLeft - strip.offsetLeft;
    if (start < strip.scrollLeft) strip.scrollLeft = start;
    else if (start + selected.offsetWidth > strip.scrollLeft + strip.clientWidth) {
      strip.scrollLeft = start + selected.offsetWidth - strip.clientWidth;
    }
  }, [tab, section]);

  const { group, channel } = useMemo(
    () => resolveChannelSelection(groups, ungrouped, groupId, channelId),
    [groups, ungrouped, groupId, channelId],
  );

  const resolvedGroupId = group?.id ?? null;
  const visibleChannelId = channel?.id;
  useEffect(() => {
    if (visibleChannelId === undefined || resolvedGroupId === groupId) return;
    // A channel can move since a link was copied or a palette result arrived.
    // Keep Back and any action/search parameters while correcting its group.
    const url = new URL(window.location.href);
    if (resolvedGroupId === null) url.searchParams.delete('group');
    else url.searchParams.set('group', String(resolvedGroupId));
    window.history.replaceState(window.history.state, '', url);
    setGroupId(resolvedGroupId);
  }, [visibleChannelId, resolvedGroupId, groupId]);

  const updatePalette = useCallback((query: string | null, opening = false) => {
    const url = new URL(window.location.href);
    if (query === null) url.searchParams.delete('search');
    else url.searchParams.set('search', query);
    if (opening) window.history.pushState(null, '', url);
    else window.history.replaceState(null, '', url);
    setPaletteQuery(query);
  }, []);

  useEffect(() => {
    if (visibleChannelId === undefined || !channelAction) return;
    const target = document.getElementById(`channel-action-${channelAction.target}`);
    if (channelAction.target === 'history') {
      const history = target?.closest('details');
      if (history) history.open = true;
    }
    target?.scrollIntoView({ block: 'center' });
    target?.focus({ preventScroll: true });
  }, [visibleChannelId, channelAction]);

  const probeableChannels = useMemo(() => {
    return group ? probeableChannelsForGroup(group) : [];
  }, [group]);

  const visibleGroups = useMemo(() => {
    const base = showDisabled ? groups : groups.filter((g) => g.mode !== 'never');
    const q = groupFilter.trim().toLowerCase();
    return q ? base.filter((g) => g.name.toLowerCase().includes(q)) : base;
  }, [groups, showDisabled, groupFilter]);

  /** Fill the rule boxes from a channel's saved rule. */
  const seededFor = useRef<number | null>(null);
  const seedRules = useCallback((c: ChannelRow) => {
    seededFor.current = c.id;
    setAliases(c.aliases.join('\n'));
    setDraftAlias('');
    setContains(c.contains.join('\n'));
    setExclude(c.exclude.join('\n'));
    setSelectedProviders(c.providers ? [...c.providers] : null);
    setChannelGroupFilter(c.groupFilter ?? null);
    setAliasGroupFilters(c.aliasGroupFilters ?? {});
    setAliasProviders(c.aliasProviders ?? {});
    setAliasProviderGroupFilters(c.aliasProviderGroupFilters ?? {});
    setEditingAlias(null);
    setAliasDraft(null);
    setContainsGroupFilters(c.containsGroupFilters ?? {});
    setMinResolution(c.minResolution ?? 'inherit');
    setMaxResolution(c.maxResolution ?? 'inherit');
    setPreview(null);
    setRemoveNote(null);
  }, []);

  // Arriving by URL rather than by click: the channel id comes from the query
  // string before the state fetch has the row to seed from, so seed as soon as
  // the row shows up. The ref keeps a later refresh -- saving reloads state --
  // from overwriting whatever is in the boxes.
  useEffect(() => {
    if (channelId === null) {
      seededFor.current = null;
      return;
    }
    if (seededFor.current === channelId || !channel) return;
    seedRules(channel);
  }, [channelId, channel, seedRules]);

  useEffect(() => {
    setProbeResultNote(null);
  }, [groupId]);

  // The Dead chip reads this, and a chip that silently filters to nothing is
  // worse than a chip that appears a second later, so it is fetched when the
  // All-channels tab first shows -- best-effort, because a failure there must
  // not take the channel list down with it. The Dead tab's own view fetches
  // and refreshes independently.
  useEffect(() => {
    if (tab !== 'all' || deadSummary !== null) return;
    let cancelled = false;
    void (async () => {
      try {
        const resp = await fetch('/api/dead');
        const body = (await resp.json()) as DeadResponse & { error?: string };
        if (!cancelled && resp.ok && !body.error) setDeadSummary(body);
      } catch {
        // Leave the chip absent; the Dead tab surfaces the error properly.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tab, deadSummary]);

  useEffect(() => {
    return () => {
      if (probeAbortRef.current) {
        probeAbortRef.current.abort();
      }
    };
  }, []);

  const openChannel = (c: ChannelRow, gid?: number, action?: ChannelAction) => {
    if (probeAbortRef.current) {
      probeAbortRef.current.abort();
    }
    navigate({ group: gid ?? groupId, channel: c.id, action });
    seedRules(c);
  };

  /** A dead-list channel chip: opens the editor as if the row were clicked. */
  const openDeadChannel = (id: number, gid: number | null, action?: ChannelAction) => {
    for (const g of groups) {
      const row = g.rows.find((c) => c.id === id);
      if (row) {
        openChannel(row, g.id, action);
        return;
      }
    }
    // Not in the loaded rows -- a disabled group's channel, or state has
    // refreshed since the dead data was fetched. Go straight there; the
    // editor seeds itself from the URL once the row arrives.
    navigate({ group: gid, channel: id, action });
  };

  const runPreview = useCallback(async () => {
    if (channelId === null) return;
    const requestId = ++previewRequest.current;
    setPreviewing(true);
    const allAllowed =
      selectedProviders === null ||
      (providersList.length > 0 && selectedProviders.length === providersList.length);
    try {
      const resp = await fetch('/api/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channelId,
          aliases: lines(aliases),
          contains: lines(contains),
          exclude: lines(exclude),
          providers: allAllowed ? null : selectedProviders,
          groupFilter: channelGroupFilter,
          aliasGroupFilters,
          aliasProviders,
          aliasProviderGroupFilters,
          containsGroupFilters,
        }),
      });
      if (resp.ok) {
        const body = (await resp.json()) as Preview;
        if (requestId === previewRequest.current) setPreview(body);
      } else if (requestId === previewRequest.current) {
        setRemoveNote({
          text: 'Could not preview this rule. Nothing has been removed.',
          bad: true,
        });
      }
    } catch (error) {
      if (requestId === previewRequest.current)
        setRemoveNote({ text: `Preview failed: ${String(error)}`, bad: true });
    } finally {
      if (requestId === previewRequest.current) setPreviewing(false);
    }
  }, [
    channelId,
    aliases,
    contains,
    exclude,
    selectedProviders,
    providersList.length,
    channelGroupFilter,
    aliasGroupFilters,
    aliasProviders,
    aliasProviderGroupFilters,
    containsGroupFilters,
  ]);

  useEffect(() => {
    if (channelId === null) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void runPreview(), 200);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [channelId, runPreview]);

  /**
   * Bring the channel editor back in step with a write that just landed.
   *
   * Both writers -- the ✕ here and the check panel's apply -- fold what they
   * wrote into the server's snapshot, so this reads the new lineup without the
   * forced refresh, which refetches every channel and stream from Dispatcharr
   * to learn one channel's order. Without re-running the preview the listing
   * above kept showing the streams the apply had already removed.
   */
  const resync = useCallback(async () => {
    await load();
    await runPreview();
  }, [load, runPreview]);

  /** Take one stream off the channel in Dispatcharr. */
  const removeStream = useCallback(
    async (streamId: number, name: string) => {
      if (channelId === null) return;
      setRemoving(streamId);
      setRemoveNote(null);
      try {
        const resp = await fetch(`/api/unassign/${channelId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ streamId }),
        });
        const body = await resp.json();
        if (!resp.ok || body.error) {
          setRemoveNote({ text: body.error ?? `HTTP ${resp.status}`, bad: true });
          return;
        }
        setRemoveNote({ text: `Removed ${name} from this channel.`, bad: false });
        await resync();
      } catch (e) {
        setRemoveNote({ text: String(e), bad: true });
      } finally {
        setRemoving(null);
      }
    },
    [channelId, resync],
  );

  const save = async () => {
    if (channelId === null) return;
    const allAllowed =
      selectedProviders === null ||
      (providersList.length > 0 && selectedProviders.length === providersList.length);
    const resp = await fetch(`/api/rules/${channelId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aliases: lines(aliases),
        contains: lines(contains),
        exclude: lines(exclude),
        providers: allAllowed ? null : selectedProviders,
        groupFilter: channelGroupFilter,
        aliasGroupFilters,
        aliasProviders,
        aliasProviderGroupFilters,
        containsGroupFilters,
        minResolution,
        maxResolution,
      }),
    });
    if (!resp.ok) {
      const body = await resp.json().catch(() => ({}));
      setSaved(body.error || `Save failed (HTTP ${resp.status})`);
      return;
    }
    setSaved('Saved');
    setTimeout(() => setSaved(''), 1800);
    if (resp.ok) {
      await load();
      try {
        const current = await fetch('/api/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channelId,
            aliases: lines(aliases),
            contains: lines(contains),
            exclude: lines(exclude),
            providers: allAllowed ? null : selectedProviders,
            groupFilter: channelGroupFilter,
            aliasGroupFilters,
            aliasProviders,
            aliasProviderGroupFilters,
            containsGroupFilters,
          }),
        });
        if (current.ok) {
          const next = (await current.json()) as Preview;
          previewRequest.current += 1;
          setPreview(next);
        }
      } catch {
        // Saving succeeded; the next preview will refresh the stream list.
      }
    }
  };

  const dropRegex = async () => {
    if (channelId === null) return;
    await fetch(`/api/rules/${channelId}/patterns`, { method: 'DELETE' });
    await load();
    void runPreview();
  };

  /**
   * Probe every probeable channel in this group on-demand. Measuring only --
   * applying what the checks imply is the Dead tab's loop, for channels that
   * are already serving a dead stream first.
   */
  const startProbeAll = useCallback(
    async (targetGroup: GroupRow) => {
      const targets = probeableChannelsForGroup(targetGroup);
      if (targets.length === 0) return;

      const controller = new AbortController();
      probeAbortRef.current = controller;
      setProbingGroup(true);
      setProbeResultNote(null);

      const outcome = await probeChannels(targets, {
        signal: controller.signal,
        onProgress: setProbeProgress,
      });
      setProbeResultNote(probeNote(outcome));

      setProbingGroup(false);
      setProbeProgress(null);
      probeAbortRef.current = null;
      await load();
    },
    [load],
  );

  const cancelProbeAll = useCallback(() => {
    if (probeAbortRef.current) {
      probeAbortRef.current.abort();
    }
  }, []);

  /**
   * Ask for this group to be re-checked whatever the cache says.
   *
   * Queues, rather than probes: the worker picks it up on its next pass, which
   * keeps the provider limits and the pause-while-watching rule in force. See
   * /api/refresh.
   */
  const queueRefresh = async (groupId: number) => {
    await fetch('/api/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'group', groupId }),
    });
    await load();
  };

  const cancelRefresh = async (groupId: number) => {
    await fetch(`/api/refresh?scope=group&groupId=${groupId}`, { method: 'DELETE' });
    await load();
  };

  /**
   * Ask for every stream in a group -- or on one channel -- to be soaked.
   *
   * Queues for the same reason `queueRefresh` does, and more so: a soak holds a
   * provider connection for minutes, and a group can be hundreds of channels.
   * The worker drains the queue at the provider limits and stops for viewers.
   */
  const queueSoak = async (scope: 'group' | 'channel', id: number) => {
    setSoakNote(null);
    const note = (text: string) => setSoakNote({ scope, text });
    try {
      const resp = await fetch('/api/soak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, id }),
      });
      const body = (await resp.json()) as {
        error?: string;
        queued?: number;
        requested?: number;
        total?: number;
        skippedDead?: number;
      };
      if (!resp.ok || body.error) {
        note(body.error ?? `HTTP ${resp.status}`);
        return;
      }
      const already = (body.requested ?? 0) - (body.queued ?? 0);
      note(
        `Queued ${body.queued} stream(s) to soak` +
          (already > 0 ? `; ${already} already waiting` : '') +
          ((body.skippedDead ?? 0) > 0
            ? `; left out ${body.skippedDead} that were dead at their last check`
            : '') +
          `. ${body.total} in the queue — the worker works through it at the provider limits.`,
      );
    } catch (e) {
      note(String(e));
    }
  };

  const stagePolicy = (next: PolicyDraft) => {
    if (savingPolicy) return;
    if (
      policyDraft &&
      (policyDraft.url !== next.url || policyDraft.patch?.pattern !== next.patch?.pattern)
    ) {
      setPolicyError(`Save or discard the pending change for ${policyDraft.label} first.`);
      return;
    }
    setPolicyError('');
    setPolicyDraft({
      ...next,
      patch: next.patch ? { ...policyDraft?.patch, ...next.patch } : undefined,
    });
  };

  const groupPatch = (id: number, patch: PolicyPatch) => {
    stagePolicy({ url: `/api/groups/${id}`, label: group?.name ?? `Group ${id}`, patch });
  };

  const patternPatch = (pattern: string, mode: Mode, patch: PolicyPatch = {}) => {
    stagePolicy({ url: '/api/group-patterns', label: pattern, patch: { pattern, mode, ...patch } });
  };

  const savePolicy = async () => {
    if (!policyDraft || savingPolicy) return;
    setSavingPolicy(true);
    setPolicyError('');
    try {
      const response = await fetch(policyDraft.url, {
        method: policyDraft.patch ? 'PUT' : 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: policyDraft.patch ? JSON.stringify(policyDraft.patch) : undefined,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        setPolicyError(body.error || `Save failed (HTTP ${response.status})`);
        return;
      }
      if (policyDraft.createdPattern) {
        setPatternText((text) => (text.trim() === policyDraft.createdPattern ? '' : text));
      }
      setPolicyDraft(null);
      await load();
    } catch (error) {
      setPolicyError(String(error));
    } finally {
      setSavingPolicy(false);
    }
  };

  const policyControls = policyDraft && (
    <div className="sticky top-0 z-10 space-y-2 border-b border-[var(--color-line)] bg-[var(--color-panel)] p-4">
      <p className="text-sm font-medium">
        {policyDraft.patch ? 'Unsaved policy for' : 'Proposed removal of'} {policyDraft.label}
      </p>
      <RankingPreview
        url={policyDraft.url}
        body={policyDraft.patch ? JSON.stringify(policyDraft.patch) : undefined}
        disabled={savingPolicy}
      />
      <div className="flex gap-2">
        <button
          type="button"
          className={btn}
          disabled={savingPolicy}
          onClick={() => void savePolicy()}
        >
          {savingPolicy ? 'Saving…' : policyDraft.patch ? 'Save policy' : 'Remove rule'}
        </button>
        <button
          type="button"
          className={btn}
          disabled={savingPolicy}
          onClick={() => {
            setPolicyDraft(null);
            setPolicyError('');
          }}
        >
          Discard
        </button>
      </div>
      {policyError && (
        <p role="alert" className="text-sm text-[var(--color-bad)]">
          {policyError}
        </p>
      )}
    </div>
  );

  /** One click from "this stream is unclaimed" to "this stream is an alias". */
  const addAlias = (name: string) => {
    const current = lines(aliases);
    if (!current.some((a) => a.toLowerCase() === name.toLowerCase())) {
      setAliases([...current, name].join('\n'));
      setEditingAlias(name);
    }
  };

  const addContains = (needle: string) => {
    const current = lines(contains);
    if (!current.some((c) => c.toLowerCase() === needle.toLowerCase())) {
      setContains([...current, needle].join('\n'));
    }
  };

  // Channels whose first-served stream is dead or black -- the viewer-impact
  // subset of the dead summary, and what the Dead chip filters to. A dead
  // stream ranked #3 is the ranking working, not an outage.
  const deadFirstIds = useMemo(
    () => new Set(deadSummary?.channels.filter((c) => c.servedFirstDead).map((c) => c.id) ?? []),
    [deadSummary],
  );

  const allChannels = useMemo(() => {
    if (!channelView) return [];
    const { query, filter, group, backups, sort, showDisabled } = channelView;
    const nameQuery = query.trim().toLowerCase();
    const out: Array<ChannelRow & { groupName: string; groupId: number | null; groupMode: Mode }> =
      [];
    for (const g of groups) {
      if (!showDisabled && g.mode === 'never') continue;
      if (group !== null && group !== g.id) continue;
      for (const c of g.rows) {
        out.push({ ...c, groupName: g.name, groupId: g.id, groupMode: g.mode });
      }
    }
    if (group === null || group === 'ungrouped') {
      for (const c of ungrouped)
        out.push({ ...c, groupName: 'Ungrouped', groupId: null, groupMode: 'always' });
    }
    return out
      .filter((c) => {
        if (nameQuery && !c.name.toLowerCase().includes(nameQuery)) return false;
        if (reliabilityIds !== null && !reliabilityIds.has(c.id)) return false;
        if (backups !== null && Math.max(0, c.assigned - 1) !== backups) return false;
        if (filter === 'regex') return c.regexCount > 0;
        if (filter === 'nomatch') return c.groupMode !== 'never' && c.hasRule && c.matched === 0;
        if (filter === 'dead') return deadFirstIds.has(c.id);
        return true;
      })
      .sort((a, b) => {
        if (sort === 'assigned-desc' && a.assigned !== b.assigned) return b.assigned - a.assigned;
        const byName = a.name.localeCompare(b.name);
        return (sort === 'name-desc' ? -byName : byName) || a.id - b.id;
      });
  }, [groups, ungrouped, channelView, deadFirstIds, reliabilityIds]);

  const viewGroup = channelView?.group;
  const missingViewGroup = typeof viewGroup === 'number' && !groups.some((g) => g.id === viewGroup);
  const channelOptionsCount = channelView ? countChannelOptions(channelView) : 0;

  const totals = useMemo(() => {
    const active = groups.filter((g) => g.mode !== 'never');
    return {
      managed: active.reduce((n, g) => n + g.ruled, 0),
      excluded: groups.filter((g) => g.mode === 'never').reduce((n, g) => n + g.channels, 0),
      gaps: active.reduce(
        (n, g) => n + g.rows.filter((c) => c.hasRule && c.matched === 0).length,
        0,
      ),
      regex: active.reduce((n, g) => n + g.rows.filter((c) => c.regexCount > 0).length, 0),
    };
  }, [groups]);

  // Built per render rather than inline in the JSX because two entries are
  // conditional. Legacy regex is a migration state, not a way to organise a
  // lineup, so it only shows while something is still on it. "Dead first" is
  // named for what it lists -- channels whose first stream is dead -- because
  // a bare "Dead" sat one row under the Dead tab and read as the same thing.
  const chanChips = useMemo(() => {
    const chips: Array<[ChannelView['filter'], string]> = [
      ['all', 'All'],
      ['nomatch', 'No match'],
    ];
    if (totals.regex > 0 || channelView?.filter === 'regex') {
      chips.push(['regex', `Legacy regex (${totals.regex})`]);
    }
    if (deadSummary || channelView?.filter === 'dead') {
      chips.push([
        'dead',
        deadFirstIds.size > 0 ? `Dead first (${deadFirstIds.size})` : 'Dead first',
      ]);
    }
    return chips;
  }, [deadSummary, deadFirstIds, totals.regex, channelView?.filter]);

  const unifiedRows = useMemo(() => {
    if (!preview) return [];
    const assigned = preview.currentOrder;
    const assignedIds = new Set(assigned.map((r) => r.id));
    const newStreams = preview.matched.filter((r) => !assignedIds.has(r.id));
    return [...assigned, ...newStreams];
  }, [preview]);

  // A channel with nothing in its rule matches nothing, so every stream it
  // carries came back "orphaned" -- and a channel ranked off its own assignment
  // lit every row red on the one page that says it is being managed. There is
  // no rule for those streams to have fallen out of, so nothing is flagged.
  const ruleIsEmpty =
    lines(aliases).length === 0 && lines(contains).length === 0 && !channel?.regexCount;
  const firstRuleDraft = !channel?.hasRule && !ruleIsEmpty;
  const orphanedIds = useMemo(() => {
    if (!preview || ruleIsEmpty) return new Set<number>();
    return new Set(preview.orphaned.map((r) => r.id));
  }, [preview, ruleIsEmpty]);

  const setAlias = (old: string, next: string) => {
    const commit = commitAliasEdit(aliases, old, next);
    if (commit.action === 'keep') return;
    const aliasesNow = aliases.split('\n');
    const position = aliasesNow.indexOf(old);
    if (position < 0) return;
    aliasesNow[position] = commit.next;
    setAliases(aliasesNow.join('\n'));
    if (old !== commit.next) {
      setAliasGroupFilters(renameFilterKey(aliasGroupFilters, old, commit.next));
      setAliasProviders(renameFilterKey(aliasProviders, old, commit.next));
      setAliasProviderGroupFilters(renameFilterKey(aliasProviderGroupFilters, old, commit.next));
      setEditingAlias((current) => (current === old ? commit.next : current));
    }
  };

  const removeAlias = (alias: string) => {
    setAliasDraft(null);
    setAliases(
      lines(aliases)
        .filter((line) => line !== alias)
        .join('\n'),
    );
    setAliasGroupFilters((previous) => {
      const next = { ...previous };
      delete next[alias];
      return next;
    });
    setAliasProviders((previous) => {
      const next = { ...previous };
      delete next[alias];
      return next;
    });
    setAliasProviderGroupFilters((previous) => {
      const next = { ...previous };
      delete next[alias];
      return next;
    });
    setEditingAlias(null);
  };

  // Catalogue-backed views fetch every channel and stream from Dispatcharr,
  // which takes seconds on a real install. Show a loading state rather than
  // rendering "0 managed, 0 groups" while that request is in flight.
  //
  // Progress and Settings read the database, not Dispatcharr, so they are held
  // up by nothing: making them wait on the channel list meant the page you
  // open to ask "is the worker alive" was the slowest one to appear.
  const loadingCatalogue = loading && !catalogueLoaded.current && needsCatalogue(tab);
  const dashboardNeedsSetup = tab === DEFAULT_TAB && hasCredentials === false;
  const catalogueError = dashboardNeedsSetup
    ? { ...DISPATCHARR_SETUP, detail: '' }
    : needsCatalogue(tab)
      ? error
      : null;
  const area = areaForTab(tab);
  const openTab = (next: Tab) => {
    probeAbortRef.current?.abort();
    navigate({ tab: next, group: null, channel: null });
  };

  return (
    <div className="mx-auto flex min-h-screen max-w-5xl flex-col">
      <header className="sticky top-0 z-10 border-b border-[var(--color-line)] bg-[var(--color-panel)] px-5 py-3">
        <div className="flex items-center gap-3">
          {/* Breadcrumb doubles as the back control -- no separate back button
              to miss on a phone. */}
          <nav className="flex min-w-0 flex-1 items-center gap-2 text-[15px]">
            <button
              type="button"
              onClick={() => openTab(DEFAULT_TAB)}
              className={groupId === null ? 'font-semibold' : 'text-[var(--color-accent)]'}
            >
              Podium
            </button>
            {/* With a channel open on a phone there is room for one name, not
                two stumps of both; the back link under the header names the
                group instead. */}
            {group && (
              <>
                <span className={`text-[var(--color-muted)] ${channel ? 'hidden sm:inline' : ''}`}>
                  /
                </span>
                <button
                  type="button"
                  onClick={() => navigate({ channel: null })}
                  className={`min-w-0 truncate ${
                    channel ? 'hidden text-[var(--color-accent)] sm:block' : 'font-semibold'
                  }`}
                >
                  {group.name}
                </button>
              </>
            )}
            {channel && (
              <>
                <span className="text-[var(--color-muted)]">/</span>
                <span className="min-w-0 truncate font-semibold">{channel.name}</span>
              </>
            )}
          </nav>
          {/* Not "Refresh": the Dead tab has its own, which re-reads the probe
              cache, and two identically named buttons a card apart invited
              the question of which did what. */}
          {!catalogueError && ((area.id === 'channels' && needsCatalogue(tab)) || group) && (
            <button
              type="button"
              className={`${btn} flex flex-none items-center gap-2`}
              disabled={loading}
              title="Fetch every channel and stream from Dispatcharr again"
              onClick={() => void load(true)}
            >
              {loading && <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />}
              <span>
                {loading ? 'Reloading' : 'Reload'}
                {!loading && <span className="hidden sm:inline"> from Dispatcharr</span>}
              </span>
            </button>
          )}
          {/* Always visible, on every tab -- the totals line below only renders
              on the channels root, and a version you can only find on one tab
              is a version nobody finds. */}
          <CommandPalette
            query={paletteQuery}
            currentChannel={
              channel
                ? {
                    id: channel.id,
                    name: channel.name,
                    groupId: resolvedGroupId,
                    group: group?.name ?? '',
                    backups: Math.max(0, channel.assigned - 1),
                  }
                : null
            }
            onOpen={() => updatePalette('', true)}
            onClose={() => updatePalette(null)}
            onQuery={updatePalette}
            onChannel={(target, action) => {
              probeAbortRef.current?.abort();
              const loaded = resolveChannelSelection(groups, ungrouped, null, target.id);
              navigate({
                tab: 'groups',
                group: loaded.channel ? (loaded.group?.id ?? null) : target.groupId,
                channel: target.id,
                action,
              });
            }}
          />
          <ThemeToggle />
          <span className="flex-none text-xs tabular-nums text-[var(--color-muted)]">
            v{VERSION}
          </span>
        </div>
        <WorkerStatus onOpen={() => openTab('progress')} />
        {!catalogueError &&
          !loadingCatalogue &&
          !group &&
          channelId === null &&
          area.id === 'channels' &&
          needsCatalogue(tab) && (
            <p className="mt-1.5 text-sm tabular-nums text-[var(--color-muted)]">
              {totals.managed} managed · {totals.excluded} excluded · {totals.gaps} with no match ·{' '}
              {totals.regex > 0 ? `${totals.regex} on legacy regex · ` : ''}
              {streamCount.toLocaleString()} streams
              {fetchedAt ? ` · catalogue ${since(fetchedAt)}` : ''}
            </p>
          )}
      </header>

      <main className="flex-1">
        <nav
          aria-label="Main navigation"
          className="flex flex-wrap border-b border-[var(--color-line)] bg-[var(--color-panel)] px-2 sm:px-5"
        >
          {AREAS.map(({ id, label, views }) => (
            <button
              type="button"
              key={id}
              aria-current={area.id === id ? 'true' : undefined}
              onClick={() => openTab(views[0])}
              className={`border-b-2 px-2 py-2.5 text-sm sm:px-3 ${
                area.id === id
                  ? 'border-[var(--color-accent)] font-semibold text-[var(--color-ink)]'
                  : 'border-transparent text-[var(--color-muted)] hover:text-[var(--color-ink)]'
              }`}
            >
              {label}
            </button>
          ))}
        </nav>
        {area.views.length > 1 && (
          <nav
            aria-label={`${area.label} views`}
            className="flex flex-wrap gap-2 border-b border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-2 sm:px-5"
          >
            {area.views.map((view) => (
              <button
                type="button"
                key={view}
                aria-current={tab === view && !group && channelId === null ? 'page' : undefined}
                onClick={() => openTab(view)}
                className={`${chip(tab === view)} whitespace-nowrap`}
              >
                {TAB_LABELS[view]}
              </button>
            ))}
          </nav>
        )}
        {loadingCatalogue && (
          <p
            role="status"
            className="flex items-center justify-center gap-3 p-8 text-[var(--color-muted)]"
          >
            <LoaderCircle
              className="h-6 w-6 animate-spin text-[var(--color-accent)]"
              aria-hidden="true"
            />
            Loading channels from Dispatcharr…
          </p>
        )}
        {!loading && !error && catalogueLoaded.current && channelId !== null && !channel && (
          <div className="space-y-3 p-5">
            <p>Channel {channelId} is no longer in this part of the catalogue.</p>
            <button
              type="button"
              className={btn}
              onClick={() => navigate({ tab: 'all', group: null, channel: null })}
            >
              Back to all channels
            </button>
          </div>
        )}
        {catalogueError && (
          <div className="mx-auto max-w-3xl p-8 pb-4">
            <div
              className={`${card} ${catalogueError.needsSetup ? '' : 'border-[var(--color-bad)]'} p-6`}
            >
              <h2
                className={`text-lg font-semibold ${catalogueError.needsSetup ? '' : 'text-[var(--color-bad)]'}`}
              >
                {catalogueError.error}
              </h2>
              <p className="mt-2 text-[var(--color-muted)]">
                {catalogueError.detail || catalogueError.hint}
              </p>
              {catalogueError.detail && catalogueError.hint && (
                <p className="mt-1 text-sm text-[var(--color-muted)]">{catalogueError.hint}</p>
              )}
              {!dashboardNeedsSetup && (
                <button type="button" className={`${btn} mt-4`} onClick={() => void load()}>
                  {catalogueError.needsSetup ? 'Continue' : 'Retry'}
                </button>
              )}
            </div>
          </div>
        )}

        {!catalogueError && !loadingCatalogue && !group && channelId === null && (
          <>
            {tab === 'progress' && <ProgressView />}

            {tab === 'stability' && (
              <section className="p-5">
                <h1 className="text-xl font-semibold">Stability &amp; loops</h1>
                <p className="mt-2 text-sm text-[var(--color-muted)]">
                  Review playback stalls, freezes, loops and reported holding screens. See{' '}
                  <a href="?tab=progress" className="underline">
                    Live progress
                  </a>{' '}
                  for the soak queue and running checks.
                </p>
                <AttentionInbox
                  revision={0}
                  kinds={STABILITY_FINDINGS}
                  onOpenChannel={(id, gid, action) =>
                    navigate({ tab: 'groups', group: gid, channel: id, action })
                  }
                  onOpenRanking={() => openTab('ranking')}
                />
              </section>
            )}

            {tab === 'history' && <ChangeHistory />}

            {tab === 'stats' && (
              <>
                <ChannelReliabilityView />
                <StatsView />
              </>
            )}

            {tab === 'dead' && (
              <DeadView
                onOpenChannel={openDeadChannel}
                onOpenRanking={() => openTab('ranking')}
                onChanged={async () => {
                  setDeadSummary(null);
                  await load();
                }}
              />
            )}

            {tab === 'quality' && <QualityView />}

            {tab === 'ranking' && (
              <div className="p-5">
                <OrderingView />
              </div>
            )}
            {tab === 'matching' && (
              <div className="p-5">
                <NameNoiseView />
              </div>
            )}
            {tab === 'providers' && (
              <div className="p-5">
                <StreamGroupsView />
              </div>
            )}
            {tab === 'streams' && (
              <section className="space-y-3 p-5">
                <h1 className="text-xl font-semibold">Stream search</h1>
                <StreamSearch />
              </section>
            )}
            {tab === 'settings' && (
              <>
                <nav
                  aria-label="Settings pages"
                  className="no-scrollbar flex gap-4 overflow-x-auto border-b border-[var(--color-line)] px-5"
                >
                  {SETTINGS_SECTIONS.map(([id, label]) => (
                    <button
                      type="button"
                      key={id}
                      ref={(el) => {
                        sectionRefs.current[id] = el;
                      }}
                      onClick={() => navigate({ section: id })}
                      aria-current={section === id ? 'page' : undefined}
                      className={`-mb-px flex-none whitespace-nowrap border-b-2 py-2.5 text-sm ${
                        section === id
                          ? 'border-[var(--color-accent)] font-semibold text-[var(--color-ink)]'
                          : 'border-transparent text-[var(--color-muted)] hover:text-[var(--color-ink)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </nav>
                {/* The general section's form is kept alive by the block above,
                    which un-hides it here and keeps it mounted on the other
                    sub-tabs. */}
                {section !== 'general' && (
                  <div className="p-5">
                    {section === 'ordering' && <OrderingView />}
                    {/* Which provider streams are candidates at all sits with
                        the rest of the global config, not on any one channel. */}
                    {section === 'stream-groups' && <StreamGroupsView />}
                    {/* Same altitude: what every rule in the file reads, rather
                        than what any one channel says. */}
                    {section === 'name-noise' && <NameNoiseView />}
                    {section === 'backup' && <BackupView />}
                  </div>
                )}
              </>
            )}

            {tab === 'groups' && (
              <>
                {policyControls}
                <div className="border-b border-[var(--color-line)] bg-[var(--color-panel)] p-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <input
                      value={groupFilter}
                      onChange={(e) => setGroupFilter(e.target.value)}
                      aria-label="Filter groups"
                      placeholder="Filter groups…"
                      className="min-w-[12rem] flex-1 rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 outline-none focus:border-[var(--color-accent)]"
                    />
                    <label className="flex cursor-pointer items-center gap-2 text-sm text-[var(--color-muted)]">
                      <input
                        type="checkbox"
                        checked={showDisabled}
                        onChange={(e) => setShowDisabled(e.target.checked)}
                        className="contrast-checkbox h-4 w-4 shrink-0"
                      />
                      Show disabled
                    </label>
                  </div>
                  <p className="mt-2 text-sm tabular-nums text-[var(--color-muted)]">
                    {visibleGroups.length} groups
                  </p>
                </div>
                <ul>
                  {visibleGroups.map((g) => (
                    <li key={g.id}>
                      <button
                        type="button"
                        className={rowCls}
                        onClick={() => navigate({ group: g.id, channel: null })}
                      >
                        <span className="min-w-0">
                          <span
                            className={`block truncate text-[16px] ${
                              g.mode === 'never' ? 'text-[var(--color-muted)] line-through' : ''
                            }`}
                          >
                            {g.name}
                          </span>
                          <span className="text-sm tabular-nums text-[var(--color-muted)]">
                            {coverage(g)} · {g.links} streams
                            {g.mode !== 'never' && g.ruled - g.matchedChannels > 0
                              ? ` · ${g.ruled - g.matchedChannels} no match`
                              : ''}
                          </span>
                        </span>
                        <span className="flex flex-none items-center gap-2">
                          {g.audioOnly && (
                            <span
                              className={`${pill} bg-[var(--color-accent-soft)] text-[var(--color-accent)]`}
                            >
                              audio
                            </span>
                          )}
                          {g.measureOnly && (
                            <span
                              className={`${pill} bg-[var(--color-accent-soft)] text-[var(--color-accent)]`}
                            >
                              measure
                            </span>
                          )}
                          {g.mode !== 'always' && (
                            <span
                              className={`${pill} ${
                                g.mode === 'never'
                                  ? 'bg-[var(--color-line)] text-[var(--color-muted)]'
                                  : 'bg-[var(--color-accent-soft)] text-[var(--color-accent)]'
                              }`}
                            >
                              {MODE_CHIP[g.mode]}
                              {g.fromPattern ? ' *' : ''}
                            </span>
                          )}
                          <span className="text-[var(--color-muted)]">›</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}

            {tab === 'rules' && (
              <div className="p-5">
                {policyControls}
                <div className={`${card} p-5`}>
                  <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]">
                    Name rules
                  </h3>
                  <p className="mt-1.5 text-sm text-[var(--color-muted)]">
                    Match group names with <code>*</code>, e.g. <code>Auto | *</code>. Also applies
                    to groups Dispatcharr creates later, which a fixed list would miss. An explicit
                    per-group setting always wins.
                  </p>
                  {patterns.length === 0 ? (
                    <p className="mt-4 text-sm text-[var(--color-muted)]">
                      No name rules yet. Add a pattern below to apply settings across matching
                      groups.
                    </p>
                  ) : (
                    <div className="mt-4 space-y-3">
                      {patterns.map((savedPattern) => {
                        const p =
                          policyDraft?.patch?.pattern === savedPattern.pattern
                            ? { ...savedPattern, ...policyDraft.patch }
                            : savedPattern;
                        return (
                          <div
                            key={p.pattern}
                            className="rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] p-3.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <code className="mono truncate text-[15px] font-medium">
                                  {p.pattern}
                                </code>
                                <span
                                  className={`${pill} ${
                                    p.mode === 'never'
                                      ? 'bg-[var(--color-line)] text-[var(--color-muted)]'
                                      : 'bg-[var(--color-accent-soft)] text-[var(--color-accent)]'
                                  }`}
                                >
                                  {MODE_CHIP[p.mode]}
                                </span>
                              </div>
                              <button
                                type="button"
                                className={`${btn} px-3 py-1.5 text-sm`}
                                onClick={() =>
                                  stagePolicy({
                                    url: `/api/group-patterns?pattern=${encodeURIComponent(p.pattern)}`,
                                    label: p.pattern,
                                  })
                                }
                              >
                                Remove
                              </button>
                            </div>
                            <div className="mt-3 flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                className={chip(Boolean(p.audioOnly))}
                                aria-pressed={Boolean(p.audioOnly)}
                                onClick={() =>
                                  patternPatch(p.pattern, p.mode, { audioOnly: !p.audioOnly })
                                }
                              >
                                {p.audioOnly ? '✓ Audio only' : 'Audio only'}
                              </button>
                              <button
                                type="button"
                                className={chip(Boolean(p.measureOnly))}
                                onClick={() =>
                                  patternPatch(p.pattern, p.mode, { measureOnly: !p.measureOnly })
                                }
                                title="Check these groups and record what is learned, but never write an order or assign a stream. For groups another app owns and rewrites — a Teamarr fixture group — where a write from here is overwritten anyway."
                              >
                                {p.measureOnly ? '✓ Check only' : 'Check only'}
                              </button>
                              {p.mode === 'after_epg_start' && (
                                <select
                                  aria-label={`Minutes after kickoff for ${p.pattern}`}
                                  title={GRACE_TITLE}
                                  value={p.graceMinutes ?? 5}
                                  onChange={(e) =>
                                    patternPatch(p.pattern, p.mode, {
                                      graceMinutes: Number(e.target.value),
                                    })
                                  }
                                  className="rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-2.5 py-1.5 text-sm"
                                >
                                  {graceChoices(p.graceMinutes ?? 5).map((n) => (
                                    <option key={n} value={n}>
                                      {n === 0 ? 'At kickoff' : `${n} min after kickoff`}
                                    </option>
                                  ))}
                                </select>
                              )}
                              <select
                                aria-label={`Minimum resolution for ${p.pattern}`}
                                value={p.minResolution === 'none' ? '' : (p.minResolution ?? '')}
                                onChange={(e) =>
                                  patternPatch(p.pattern, p.mode, {
                                    minResolution: e.target.value || 'none',
                                  })
                                }
                                className="rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-2.5 py-1.5 text-sm"
                              >
                                <option value="">Any min res</option>
                                {RESOLUTION_CHOICES.map((r) => (
                                  <option key={r} value={r}>
                                    {r} and up
                                  </option>
                                ))}
                              </select>
                              <select
                                aria-label={`Maximum resolution for ${p.pattern}`}
                                value={p.maxResolution === 'none' ? '' : (p.maxResolution ?? '')}
                                onChange={(e) =>
                                  patternPatch(p.pattern, p.mode, {
                                    maxResolution: e.target.value || 'none',
                                  })
                                }
                                className="rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-2.5 py-1.5 text-sm"
                              >
                                <option value="">No max res</option>
                                {RESOLUTION_CHOICES.map((r) => (
                                  <option key={r} value={r}>
                                    {r} and under
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  <div className="mt-5 border-t border-[var(--color-line)] pt-4">
                    <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--color-muted)]">
                      Add a name rule
                    </p>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <input
                        value={patternText}
                        onChange={(e) => setPatternText(e.target.value)}
                        placeholder="Auto | *"
                        aria-label="Group name pattern"
                        className="mono min-w-0 flex-1 rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 outline-none focus:border-[var(--color-accent)]"
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm text-[var(--color-muted)]">Draft as</span>
                        {(
                          [
                            ['never', 'Never'],
                            ['after_epg_start', 'After kickoff'],
                            ['assigned', 'Assigned'],
                          ] as const
                        ).map(([mode, label]) => (
                          <button
                            type="button"
                            key={mode}
                            className={btn}
                            disabled={!patternText.trim()}
                            title={MODES.find((m) => m.value === mode)?.hint}
                            onClick={() => {
                              const pattern = patternText.trim();
                              if (pattern)
                                stagePolicy({
                                  url: '/api/group-patterns',
                                  label: pattern,
                                  patch: { pattern, mode },
                                  createdPattern: pattern,
                                });
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {tab === 'all' && !channelView && (
              <div className="space-y-3 p-5">
                <p role="status">This link contains unsupported channel filters.</p>
                <button
                  type="button"
                  className={btn}
                  onClick={() => changeChannelView(DEFAULT_CHANNEL_VIEW)}
                >
                  Clear filters
                </button>
              </div>
            )}
            {tab === 'all' && channelView && (
              <>
                <div className="border-b border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                    <fieldset className="flex min-w-0 flex-wrap gap-2">
                      <legend className="sr-only">Channel status</legend>
                      {chanChips.map(([v, label]) => (
                        <button
                          type="button"
                          key={v}
                          onClick={() => changeChannelView({ ...channelView, filter: v })}
                          aria-pressed={channelView.filter === v}
                          className={chip(channelView.filter === v)}
                        >
                          {label}
                        </button>
                      ))}
                    </fieldset>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <p className="text-sm tabular-nums text-[var(--color-muted)]">
                        {allChannels.length > 500 && !showAllChannels
                          ? `500 of ${allChannels.length} channels`
                          : `${allChannels.length} ${allChannels.length === 1 ? 'channel' : 'channels'}`}
                        {allChannels.length > 500 && (
                          <>
                            {' · '}
                            <button
                              type="button"
                              className="underline"
                              onClick={() => setShowAllChannels(!showAllChannels)}
                            >
                              {showAllChannels ? 'Show fewer' : 'Show all'}
                            </button>
                          </>
                        )}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          aria-expanded={channelPanel === 'filters'}
                          aria-controls="channel-filters"
                          className={chip(channelPanel === 'filters')}
                          onClick={() =>
                            setChannelPanel(channelPanel === 'filters' ? null : 'filters')
                          }
                        >
                          Filters &amp; sort
                          {channelOptionsCount > 0 ? ` (${channelOptionsCount})` : ''}
                        </button>
                        <button
                          type="button"
                          aria-expanded={channelPanel === 'views'}
                          aria-controls="channel-saved-views"
                          className={chip(channelPanel === 'views')}
                          onClick={() => setChannelPanel(channelPanel === 'views' ? null : 'views')}
                        >
                          Saved views
                        </button>
                      </div>
                    </div>
                  </div>
                  <div
                    id="channel-filters"
                    hidden={channelPanel !== 'filters'}
                    className="mt-3 border-t border-[var(--color-line)] pt-3"
                  >
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                      <label className="flex min-w-0 flex-col gap-1 text-sm">
                        Channel name contains
                        <input
                          type="search"
                          className={`${btn} w-full`}
                          value={channelView.query}
                          onChange={(event) =>
                            changeChannelView({ ...channelView, query: event.target.value }, true)
                          }
                        />
                      </label>
                      <label className="flex min-w-0 flex-col gap-1 text-sm">
                        Group
                        <select
                          className={btn}
                          value={channelView.group ?? ''}
                          onChange={(event) => {
                            const value = event.target.value;
                            changeChannelView({
                              ...channelView,
                              group: value === 'ungrouped' ? value : value ? Number(value) : null,
                            });
                          }}
                        >
                          <option value="">All groups</option>
                          <option value="ungrouped">Ungrouped</option>
                          {missingViewGroup && (
                            <option value={viewGroup ?? ''}>Missing group #{viewGroup}</option>
                          )}
                          {groups.map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="flex min-w-0 flex-col gap-1 text-sm">
                        Assigned backups
                        <input
                          type="number"
                          min="0"
                          placeholder="Any"
                          className={`${btn} w-full`}
                          value={channelView.backups ?? ''}
                          onChange={(event) => {
                            const value = event.target.value;
                            const count = event.target.valueAsNumber;
                            if (value === '' || (Number.isSafeInteger(count) && count >= 0))
                              changeChannelView({
                                ...channelView,
                                backups: value === '' ? null : count,
                              });
                          }}
                        />
                      </label>
                      <label className="flex min-w-0 flex-col gap-1 text-sm">
                        Sort by
                        <select
                          className={btn}
                          value={channelView.sort}
                          onChange={(event) =>
                            changeChannelView({
                              ...channelView,
                              sort: event.target.value as ChannelView['sort'],
                            })
                          }
                        >
                          <option value="name">Name A–Z</option>
                          <option value="name-desc">Name Z–A</option>
                          <option value="assigned-desc">Most streams assigned</option>
                        </select>
                      </label>
                      <label className="flex min-w-0 flex-col gap-1 text-sm">
                        Reliability
                        <select
                          className={btn}
                          value={channelView.reliability ?? ''}
                          onChange={(event) =>
                            changeChannelView({
                              ...channelView,
                              reliability: (event.target.value ||
                                null) as ChannelView['reliability'],
                            })
                          }
                        >
                          <option value="">Any reliability state</option>
                          <optgroup label="Channel states">
                            {Object.entries(RELIABILITY_STATES).map(([value, label]) => (
                              <option key={value} value={value}>
                                {label}
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="Coverage and checks">
                            {Object.entries(RELIABILITY_METRICS).map(([value, label]) => (
                              <option key={value} value={value}>
                                {label}
                              </option>
                            ))}
                          </optgroup>
                        </select>
                      </label>
                    </div>
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                      <label className="flex cursor-pointer items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={channelView.showDisabled}
                          onChange={(e) =>
                            changeChannelView({ ...channelView, showDisabled: e.target.checked })
                          }
                          className="contrast-checkbox h-4 w-4 shrink-0"
                        />
                        Show disabled
                      </label>
                      {channelOptionsCount > 0 && (
                        <button
                          type="button"
                          className="text-sm text-[var(--color-accent)] underline"
                          onClick={() =>
                            changeChannelView({
                              ...DEFAULT_CHANNEL_VIEW,
                              filter: channelView.filter,
                            })
                          }
                        >
                          Reset filters and sort
                        </button>
                      )}
                    </div>
                  </div>
                  <div
                    id="channel-saved-views"
                    hidden={channelPanel !== 'views'}
                    className="mt-3 border-t border-[var(--color-line)] pt-3"
                  >
                    <SavedChannelViews
                      view={channelView}
                      onOpen={(view) => {
                        changeChannelView(view);
                        if (countChannelOptions(view) > 0) setChannelPanel('filters');
                      }}
                    />
                  </div>
                  {reliabilityFilter !== null && !reliabilityReport && (
                    <p role="status" className="mt-2">
                      {reliabilityError || 'Loading cached reliability for this filter…'}
                    </p>
                  )}
                  {missingViewGroup && (
                    <p role="status" className="mt-2">
                      The selected group no longer exists. Choose a group to change this filter.
                    </p>
                  )}
                  {channelView.filter === 'dead' && !deadSummary && (
                    <p role="status" className="mt-2">
                      The Dead first filter needs cached measurements. No channels are shown until
                      those measurements load.
                    </p>
                  )}
                </div>
                <ul>
                  {(showAllChannels ? allChannels : allChannels.slice(0, 500)).map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        className={rowCls}
                        onClick={() => openChannel(c, c.groupId ?? undefined)}
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-[16px]">
                            {c.name || '(unnamed)'}
                          </span>
                          <span className="text-sm tabular-nums text-[var(--color-muted)]">
                            {c.groupName} · {c.assigned} assigned · {c.matched} matched
                            {c.regexCount > 0 ? ` · ${c.regexCount} regex` : ''}
                          </span>
                        </span>
                        <span className="flex flex-none items-center gap-2">
                          {c.groupMode !== 'never' && c.hasRule && c.matched === 0 && (
                            <span
                              className={`${pill} bg-[var(--color-bad)] text-[var(--color-on-bad)]`}
                            >
                              0
                            </span>
                          )}
                          {c.regexCount > 0 && (
                            <span className={`${pill} text-[var(--color-warn)]`}>rx</span>
                          )}
                          <span className="text-[var(--color-muted)]">›</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}

        {group &&
          !channel &&
          (() => {
            const staged =
              policyDraft?.url === `/api/groups/${group.id}` ? policyDraft.patch : undefined;
            const draftGroup = { ...group, ...staged };
            const draftFilter =
              staged?.groupFilter === undefined
                ? group.groupFilter?.includeGroups !== undefined ||
                  group.groupFilter?.excludeGroups !== undefined
                  ? group.groupFilter
                  : null
                : staged.groupFilter;
            const filteredGroupRows = group.rows.filter(
              (c) => !filter || c.name.toLowerCase().includes(filter.toLowerCase()),
            );
            const groupFilterActive = Boolean(
              group.groupFilter &&
                (group.groupFilter.includeGroups !== undefined ||
                  (group.groupFilter.excludeGroups?.length ?? 0) > 0),
            );
            return (
              <>
                {policyControls}
                <div className="border-b border-[var(--color-line)] bg-[var(--color-accent-soft)] px-5 py-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <button
                        type="button"
                        onClick={() => navigate({ group: null, channel: null })}
                        className="text-sm text-[var(--color-accent)]"
                      >
                        ‹ All groups
                      </button>
                      <h2 className="mt-1 text-xl font-semibold">{group.name}</h2>
                      <p className="text-sm tabular-nums text-[var(--color-muted)]">
                        {coverage(group)} · {group.links} streams
                        {group.ruled - group.matchedChannels > 0
                          ? ` · ${group.ruled - group.matchedChannels} with no match`
                          : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setGroupSettingsOpen((open) => !open)}
                      className={`${btn} flex items-center gap-1.5 px-3 py-1.5 text-sm`}
                      aria-expanded={groupSettingsOpen}
                    >
                      {groupSettingsOpen ? (
                        <>
                          Hide settings <ChevronUp className="h-4 w-4" aria-hidden="true" />
                        </>
                      ) : (
                        <>
                          Group settings <ChevronDown className="h-4 w-4" aria-hidden="true" />
                        </>
                      )}
                    </button>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <span
                      className={`${pill} ${
                        group.mode === 'never'
                          ? 'bg-[var(--color-line)] text-[var(--color-muted)]'
                          : 'bg-[var(--color-panel)] text-[var(--color-accent)]'
                      }`}
                    >
                      {MODES.find((m) => m.value === group.mode)?.label}
                      {group.mode === 'after_epg_start' ? ` (+${group.grace ?? 5}m)` : ''}
                    </span>
                    {group.fromPattern && (
                      <span className={`${pill} bg-[var(--color-panel)] text-[var(--color-muted)]`}>
                        from name rule
                      </span>
                    )}
                    {group.audioOnly && (
                      <span
                        className={`${pill} bg-[var(--color-panel)] text-[var(--color-accent)]`}
                      >
                        audio only
                      </span>
                    )}
                    {group.measureOnly && (
                      <span
                        className={`${pill} bg-[var(--color-panel)] text-[var(--color-accent)]`}
                      >
                        check only
                      </span>
                    )}
                    {group.minResolution && (
                      <span className={`${pill} bg-[var(--color-panel)] text-[var(--color-muted)]`}>
                        min {group.minResolution}
                      </span>
                    )}
                    {group.maxResolution && (
                      <span className={`${pill} bg-[var(--color-panel)] text-[var(--color-muted)]`}>
                        max {group.maxResolution}
                      </span>
                    )}
                    {group.preferredAudioLanguage && (
                      <span className={`${pill} bg-[var(--color-panel)] text-[var(--color-muted)]`}>
                        audio: {group.preferredAudioLanguage}
                      </span>
                    )}
                    {groupFilterActive && (
                      <span className={`${pill} bg-[var(--color-panel)] text-[var(--color-muted)]`}>
                        provider groups filtered
                      </span>
                    )}
                  </div>
                </div>

                {groupSettingsOpen && (
                  <div className="space-y-4 border-b border-[var(--color-line)] bg-[var(--color-canvas)] p-5">
                    {/* Schedule */}
                    <div className={`${card} p-4`}>
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]">
                          Schedule
                        </h3>
                        {group.fromPattern && (
                          <span className="text-xs text-[var(--color-muted)]">
                            Inherited from a name rule — changing here pins this group.
                          </span>
                        )}
                      </div>
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                        <div className="flex flex-wrap gap-2">
                          {MODES.map((m) => (
                            <button
                              type="button"
                              key={m.value}
                              onClick={() => groupPatch(group.id, { mode: m.value })}
                              className={chip(draftGroup.mode === m.value)}
                            >
                              {m.label}
                            </button>
                          ))}
                        </div>
                        {draftGroup.mode === 'after_epg_start' && (
                          <label
                            className="flex items-center gap-2 text-sm text-[var(--color-muted)]"
                            title={GRACE_TITLE}
                          >
                            Check from
                            <select
                              value={staged?.graceMinutes ?? group.grace ?? 5}
                              onChange={(e) =>
                                groupPatch(group.id, { graceMinutes: Number(e.target.value) })
                              }
                              className="rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-2.5 py-1.5 text-sm text-[var(--color-ink)]"
                            >
                              {graceChoices(group.grace ?? 5).map((n) => (
                                <option key={n} value={n}>
                                  {n === 0 ? 'kickoff' : `kickoff + ${n} min`}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                      </div>
                      <p className="mt-2.5 text-sm text-[var(--color-muted)]">
                        {MODES.find((m) => m.value === draftGroup.mode)?.hint}
                      </p>
                      {draftGroup.mode === 'always' && group.ruled === 0 && group.channels > 0 && (
                        <p className="mt-2.5 rounded-lg border border-[var(--color-warn)] px-3 py-2 text-sm text-[var(--color-warn)]">
                          Nothing in this group has a rule, so nothing here is being checked. Add an
                          alias to a channel, or set the group to <strong>Assigned</strong> to rank
                          every channel off the streams Dispatcharr already has on it.
                        </p>
                      )}
                    </div>

                    {/* Stream rules */}
                    <div className={`${card} p-4`}>
                      <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]">
                        Stream rules
                      </h3>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => groupPatch(group.id, { audioOnly: !draftGroup.audioOnly })}
                          className={chip(Boolean(draftGroup.audioOnly))}
                          title="Treat streams in this group as audio-only radio/music feeds (skips video black detection and video bitrate floor)"
                        >
                          {draftGroup.audioOnly ? '✓ Audio only' : 'Audio only'}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            groupPatch(group.id, { measureOnly: !draftGroup.measureOnly })
                          }
                          className={chip(Boolean(draftGroup.measureOnly))}
                          title="Check this group's channels and record what it learns, but never write an order or assign a stream. For channels another app owns and rewrites -- a Teamarr fixture group -- where a reorder from here would be overwritten anyway."
                        >
                          {draftGroup.measureOnly ? '✓ Check only' : 'Check only'}
                        </button>
                      </div>
                      <div className="mt-4 grid gap-3 sm:grid-cols-3">
                        <label
                          className="block text-sm"
                          title="Streams below this sink under every stream that meets it and are never auto-assigned, but keep their order among themselves. A channel's own setting wins over this."
                        >
                          <span className="mb-1 block text-xs font-medium text-[var(--color-muted)]">
                            Min resolution
                          </span>
                          <select
                            value={
                              draftGroup.minResolution === 'none'
                                ? ''
                                : (draftGroup.minResolution ?? '')
                            }
                            onChange={(e) =>
                              groupPatch(group.id, { minResolution: e.target.value || 'none' })
                            }
                            className="w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-2.5 py-1.5 text-sm"
                          >
                            <option value="">Any</option>
                            {RESOLUTION_CHOICES.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label
                          className="block text-sm"
                          title="Streams over this sink under every stream under it and are never auto-assigned -- for a group whose provider also offers 4K. A channel's own setting wins over this."
                        >
                          <span className="mb-1 block text-xs font-medium text-[var(--color-muted)]">
                            Max resolution
                          </span>
                          <select
                            value={
                              draftGroup.maxResolution === 'none'
                                ? ''
                                : (draftGroup.maxResolution ?? '')
                            }
                            onChange={(e) =>
                              groupPatch(group.id, { maxResolution: e.target.value || 'none' })
                            }
                            className="w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-2.5 py-1.5 text-sm"
                          >
                            <option value="">Any</option>
                            {RESOLUTION_CHOICES.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label htmlFor={`group-audio-lang-${group.id}`} className="block text-sm">
                          <span className="mb-1 block text-xs font-medium text-[var(--color-muted)]">
                            Preferred audio language
                          </span>
                          <input
                            id={`group-audio-lang-${group.id}`}
                            value={draftGroup.preferredAudioLanguage ?? ''}
                            onChange={(event) =>
                              groupPatch(group.id, {
                                preferredAudioLanguage: event.target.value,
                              })
                            }
                            placeholder="Any (e.g. en, spa)"
                            className="w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-2.5 py-1.5 text-sm outline-none focus:border-[var(--color-accent)]"
                          />
                        </label>
                      </div>
                    </div>

                    {/* Provider stream groups */}
                    <div className={`${card} p-4`}>
                      <ProviderGroupFilterEditor
                        groups={providerGroups}
                        value={draftFilter}
                        onChange={(groupFilter) => groupPatch(group.id, { groupFilter })}
                        inheritLabel="All groups (default)"
                      />
                    </div>

                    {/* Actions */}
                    {group.mode !== 'never' && (
                      <div className={`${card} p-4`}>
                        <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]">
                          Actions
                        </h3>
                        <div className="mt-3 grid gap-3 md:grid-cols-3">
                          <div className="flex flex-col justify-between gap-2.5 rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] p-3">
                            <div>
                              <p className="text-sm font-medium">Check now</p>
                              <p className="mt-0.5 text-xs text-[var(--color-muted)]">
                                {probingGroup
                                  ? probeProgress
                                    ? `Channel ${probeProgress.current}/${probeProgress.total}: ${probeProgress.channelName} (${probeProgress.probed} checked${probeProgress.dead > 0 ? `, ${probeProgress.dead} dead` : ''})…`
                                    : 'Preparing to check…'
                                  : 'Checks every channel here now, from this page.'}
                              </p>
                            </div>
                            {probingGroup ? (
                              <button
                                type="button"
                                onClick={cancelProbeAll}
                                className={`${btn} flex items-center justify-center gap-1.5 border-[var(--color-bad)] px-3 py-1.5 text-sm text-[var(--color-bad)]`}
                              >
                                <LoaderCircle
                                  className="h-3.5 w-3.5 animate-spin"
                                  aria-hidden="true"
                                />
                                Cancel check
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void startProbeAll(group)}
                                disabled={probeableChannels.length === 0}
                                className={`${btn} px-3 py-1.5 text-sm`}
                                title={
                                  probeableChannels.length === 0
                                    ? 'No channels in this group have rules or assignments to check'
                                    : `Check all ${probeableChannels.length} channel(s) in this group now`
                                }
                              >
                                Check all
                              </button>
                            )}
                          </div>

                          <div className="flex flex-col justify-between gap-2.5 rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] p-3">
                            <div>
                              <p className="text-sm font-medium">Worker re-check</p>
                              <p className="mt-0.5 text-xs text-[var(--color-muted)]">
                                {refreshAllAt !== null
                                  ? 'Everything is queued for a re-check (manage on Progress).'
                                  : group.refreshQueuedAt !== null
                                    ? `Queued ${since(group.refreshQueuedAt)}. Runs at provider limits when idle.`
                                    : 'Queues every stream here, ignoring freshness.'}
                              </p>
                            </div>
                            {refreshAllAt !== null ? null : group.refreshQueuedAt !== null ? (
                              <button
                                type="button"
                                onClick={() => void cancelRefresh(group.id)}
                                className={`${btn} px-3 py-1.5 text-sm`}
                              >
                                Cancel re-check
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void queueRefresh(group.id)}
                                className={`${btn} px-3 py-1.5 text-sm`}
                                disabled={probingGroup}
                              >
                                Re-check this group
                              </button>
                            )}
                          </div>

                          <div className="flex flex-col justify-between gap-2.5 rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] p-3">
                            <div>
                              <p className="text-sm font-medium">Soak test</p>
                              <p
                                className="mt-0.5 text-xs text-[var(--color-muted)]"
                                title="Holds each stream open for a few minutes to find out how long it really lasts — the failure a check is too short to see. Runs at the provider limits and stops while anyone is watching, so a big group takes several nights."
                              >
                                Holds streams open for minutes to catch drops. Runs overnight when
                                idle.
                              </p>
                            </div>
                            <button
                              type="button"
                              onClick={() => void queueSoak('group', group.id)}
                              className={`${btn} px-3 py-1.5 text-sm`}
                            >
                              Soak every stream here
                            </button>
                          </div>
                        </div>
                        {probeResultNote && (
                          <p
                            className={`mt-3 text-sm ${
                              probeResultNote.bad
                                ? 'text-[var(--color-bad)]'
                                : 'text-[var(--color-accent)]'
                            }`}
                          >
                            {probeResultNote.text}
                          </p>
                        )}
                        {soakNote?.scope === 'group' && (
                          <p className="mt-3 text-sm text-[var(--color-accent)]">{soakNote.text}</p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="border-b border-[var(--color-line)] bg-[var(--color-panel)] px-5 py-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <input
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      placeholder="Filter channels…"
                      className="min-w-0 flex-1 rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2 outline-none focus:border-[var(--color-accent)]"
                    />
                    <span className="text-sm tabular-nums text-[var(--color-muted)]">
                      {filter
                        ? `${filteredGroupRows.length} of ${group.rows.length} channels`
                        : `${group.rows.length} channels`}
                    </span>
                  </div>
                </div>
                <ul>
                  {filteredGroupRows.map((c) => (
                    <li key={c.id}>
                      <button type="button" className={rowCls} onClick={() => openChannel(c)}>
                        <span className="min-w-0">
                          <span className="block truncate text-[16px]">
                            {c.name || '(unnamed)'}
                          </span>
                          <span className="text-sm tabular-nums text-[var(--color-muted)]">
                            {c.assigned} assigned · {c.matched} matched
                            {c.regexCount > 0 ? ` · ${c.regexCount} regex` : ''}
                            {c.groupFilter &&
                            (c.groupFilter.includeGroups !== undefined ||
                              (c.groupFilter.excludeGroups?.length ?? 0) > 0)
                              ? ' · provider groups filtered'
                              : ''}
                            {Object.values(c.aliasGroupFilters ?? {}).some(
                              (f) => (f.excludeGroups?.length ?? 0) > 0,
                            ) ||
                            Object.values(c.containsGroupFilters ?? {}).some(
                              (f) => (f.excludeGroups?.length ?? 0) > 0,
                            )
                              ? ' · alias group exclusions'
                              : ''}
                            {Object.keys(c.aliasProviders ?? {}).length > 0 ||
                            Object.values(c.aliasProviderGroupFilters ?? {}).some((providers) =>
                              Object.values(providers).some((scope) => scope.excludeGroups?.length),
                            )
                              ? ' · sources filtered'
                              : ''}
                            {c.assignmentOnly ? ' · assigned only' : !c.hasRule ? ' · no rule' : ''}
                            {c.radio ? ' · radio' : ''}
                          </span>
                        </span>
                        <span className="flex flex-none items-center gap-2">
                          {c.hasRule && c.matched === 0 && (
                            <span
                              className={`${pill} bg-[var(--color-bad)] text-[var(--color-on-bad)]`}
                            >
                              0
                            </span>
                          )}
                          {c.regexCount > 0 && (
                            <span className={`${pill} text-[var(--color-warn)]`}>rx</span>
                          )}
                          <span className="text-[var(--color-muted)]">›</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            );
          })()}

        {channel && (
          <div className="p-5">
            <button
              type="button"
              onClick={() => navigate({ tab: group ? undefined : 'all', channel: null })}
              className="mb-1 max-w-full truncate text-sm text-[var(--color-accent)]"
            >
              ‹ {group?.name ?? 'All channels'}
            </button>
            <p className="mb-4 text-sm text-[var(--color-muted)]">
              channel {channel.id}
              {channel.tvgId ? ` · ${channel.tvgId}` : ''} · {channel.assigned} assigned in
              Dispatcharr
              {group?.mode === 'never' ? ' · group excluded from checking' : ''}
              {channelGroupFilter
                ? ` · channel provider groups: ${channelGroupFilter.includeGroups?.join(', ') ?? 'all'}${channelGroupFilter.excludeGroups?.length ? ` (except ${channelGroupFilter.excludeGroups.join(', ')})` : ''}`
                : group?.groupFilter &&
                    (group.groupFilter.includeGroups !== undefined ||
                      group.groupFilter.excludeGroups?.length)
                  ? ` · inherits provider groups: ${group.groupFilter.includeGroups?.join(', ') ?? 'all'}${group.groupFilter.excludeGroups?.length ? ` (except ${group.groupFilter.excludeGroups.join(', ')})` : ''}`
                  : ''}
            </p>

            <nav aria-label="Channel actions" className="mb-4 flex flex-wrap gap-2">
              {CHANNEL_ACTIONS.map((action) => (
                <button
                  key={action}
                  type="button"
                  className={btn}
                  onClick={() => navigate({ action })}
                >
                  {CHANNEL_ACTION_LABELS[action]}
                </button>
              ))}
            </nav>

            <ChannelPause
              key={`pause-${channel.id}`}
              channelId={channel.id}
              paused={channel.paused ?? false}
              pausedUntil={channel.pausedUntil ?? null}
              buttonClass={btn}
              onChange={(paused, pausedUntil) => {
                const update = (row: ChannelRow) =>
                  row.id === channel.id ? { ...row, paused, pausedUntil } : row;
                setGroups((current) =>
                  current.map((owner) => ({ ...owner, rows: owner.rows.map(update) })),
                );
                setUngrouped((current) => current.map(update));
              }}
            />

            {/* Without this, an alias-less channel in one of these groups looks
                unmanaged in the one view that would say so. */}
            {!channel.hasRule && group && RANKS_ASSIGNED.has(group.mode) && (
              <p className="mb-4 text-sm text-[var(--color-muted)]">
                This group ranks channels with no rule off the streams they already carry, so this
                one is being checked without an alias. Saving a rule switches Podium to matching
                streams by that rule; streams it does not match stay assigned until you remove them.
              </p>
            )}

            {/* Aliases and their result sit together: leaving a row moves the
                match set where you are already looking. */}
            <div className={`${card} mt-4 p-5`}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3
                  id="channel-action-rules"
                  tabIndex={-1}
                  className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]"
                >
                  Aliases
                </h3>
                <span className="text-sm tabular-nums text-[var(--color-muted)]">
                  {previewing ? (
                    'matching…'
                  ) : preview ? (
                    <>
                      <b
                        className={
                          preview.total === 0
                            ? 'text-[var(--color-bad)]'
                            : 'text-[var(--color-accent)]'
                        }
                      >
                        {preview.total}
                      </b>{' '}
                      matched · {preview.newlyMatched} new · {orphanedIds.size} not in rule
                    </>
                  ) : (
                    '—'
                  )}
                </span>
              </div>
              <div className="mt-3 space-y-2">
                {aliases
                  .split('\n')
                  .filter((alias) => alias.length > 0)
                  .map((alias, position) => {
                    const sources = preview?.aliasSources?.[alias] ?? [];
                    const permitted = aliasProviders[alias];
                    const allPermitted =
                      permitted === undefined ||
                      (sources.length > 0 &&
                        permitted.length === sources.length &&
                        sources.every((source) => permitted.includes(source.id)));
                    const excluded = aliasGroupFilters[alias]?.excludeGroups ?? [];
                    const providerExclusions = aliasProviderGroupFilters[alias] ?? {};
                    const excludedCount = Object.values(providerExclusions).reduce(
                      (n, filter) => n + (filter.excludeGroups?.length ?? 0),
                      excluded.length,
                    );
                    const search = sourceSearch.trim().toLowerCase();
                    return (
                      <div
                        key={position}
                        className="rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] p-3"
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-xs tabular-nums text-[var(--color-muted)]">
                            {position + 1}
                          </span>
                          <input
                            aria-label={`Alias ${position + 1}`}
                            value={aliasDraft?.position === position ? aliasDraft.text : alias}
                            onChange={(e) => setAliasDraft({ position, text: e.target.value })}
                            onBlur={() => {
                              if (aliasDraft?.position !== position) return;
                              setAlias(alias, aliasDraft.text);
                              setAliasDraft(null);
                            }}
                            className="mono min-w-0 flex-1 bg-transparent outline-none focus:text-[var(--color-accent)]"
                          />
                          <button
                            type="button"
                            className="text-sm text-[var(--color-muted)] hover:text-[var(--color-accent)]"
                            onClick={() => {
                              setEditingAlias(editingAlias === alias ? null : alias);
                              setSourceSearch('');
                            }}
                          >
                            {editingAlias === alias
                              ? 'Hide sources'
                              : `Sources${excludedCount ? ` · ${excludedCount} excluded` : ''}${permitted ? ` · ${permitted.length} providers` : ''}`}
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove alias ${alias}`}
                            onPointerDown={(event) => event.preventDefault()}
                            className="text-[var(--color-muted)] hover:text-[var(--color-bad)]"
                            onClick={() => removeAlias(alias)}
                          >
                            ×
                          </button>
                        </div>
                        {editingAlias === alias && (
                          <div className="mt-3 border-t border-[var(--color-line)] pt-3 text-sm">
                            <p className="text-[var(--color-muted)]">
                              Only providers and groups carrying this alias are shown. Choose
                              providers first, then exclude unwanted groups for each provider. Other
                              aliases remain independent.
                            </p>
                            {excluded.length > 0 && (
                              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                <span>Shared exclusions:</span>
                                {excluded.map((name) => (
                                  <button
                                    key={name}
                                    type="button"
                                    className={`${pill} border border-[var(--color-line)]`}
                                    title="Remove this older exclusion from every provider"
                                    onClick={() =>
                                      setAliasGroupFilters((previous) => ({
                                        ...previous,
                                        [alias]: {
                                          excludeGroups: excluded.filter((group) => group !== name),
                                        },
                                      }))
                                    }
                                  >
                                    {name} ×
                                  </button>
                                ))}
                              </div>
                            )}
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                className={chip(allPermitted)}
                                onClick={() =>
                                  setAliasProviders((previous) => {
                                    const next = { ...previous };
                                    delete next[alias];
                                    return next;
                                  })
                                }
                              >
                                All providers
                              </button>
                              {sources.map((source) => (
                                <button
                                  key={source.id}
                                  type="button"
                                  title="Click to toggle. Alt-click to select only this provider."
                                  className={chip(
                                    allPermitted || Boolean(permitted?.includes(source.id)),
                                  )}
                                  onClick={(e) =>
                                    setAliasProviders((previous) => {
                                      if (e.altKey) return { ...previous, [alias]: [source.id] };
                                      const selected = previous[alias] ?? sources.map((s) => s.id);
                                      const nextSelected = selected.includes(source.id)
                                        ? selected.filter((id) => id !== source.id)
                                        : [...selected, source.id];
                                      if (
                                        nextSelected.length === sources.length &&
                                        sources.every((s) => nextSelected.includes(s.id))
                                      ) {
                                        const next = { ...previous };
                                        delete next[alias];
                                        return next;
                                      }
                                      return { ...previous, [alias]: nextSelected };
                                    })
                                  }
                                >
                                  {source.name}
                                </button>
                              ))}
                            </div>
                            {permitted?.length === 0 && (
                              <p className="mt-2 text-[var(--color-warn)]">
                                No providers selected for this alias; it cannot match any streams.
                              </p>
                            )}
                            {sources.some(
                              (source) => permitted === undefined || permitted.includes(source.id),
                            ) && (
                              <>
                                <p className="mt-3 text-xs text-[var(--color-muted)]">
                                  Click a group to exclude its streams from this alias. Counts show
                                  matching streams before exclusions.
                                </p>
                                <input
                                  aria-label={`Find groups for ${alias}`}
                                  placeholder="Filter matching groups…"
                                  value={sourceSearch}
                                  onChange={(e) => setSourceSearch(e.target.value)}
                                  className="mt-2 w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-2"
                                />
                              </>
                            )}
                            <div className="scroll-shadow mt-2 max-h-64 overflow-y-auto pr-4">
                              {Object.entries(providerExclusions).flatMap(([id, filter]) =>
                                (filter.excludeGroups ?? [])
                                  .filter(
                                    (name) =>
                                      !sources.some(
                                        (source) =>
                                          String(source.id) === id &&
                                          source.groups.some((group) => group.name === name),
                                      ),
                                  )
                                  .map((name) => (
                                    <button
                                      key={`stale-${id}-${name}`}
                                      type="button"
                                      className="mb-1 flex w-full items-center justify-between rounded-lg border border-[var(--color-line)] bg-[var(--color-accent-soft)] px-3 py-2 text-left hover:border-[var(--color-accent)]"
                                      onClick={() =>
                                        setAliasProviderGroupFilters((previous) => ({
                                          ...previous,
                                          [alias]: {
                                            ...previous[alias],
                                            [id]: {
                                              excludeGroups: (
                                                previous[alias]?.[id]?.excludeGroups ?? []
                                              ).filter((group) => group !== name),
                                            },
                                          },
                                        }))
                                      }
                                    >
                                      <span className="min-w-0 truncate">
                                        {providersList.find(
                                          (provider) => String(provider.id) === id,
                                        )?.name ?? id}{' '}
                                        / {name}
                                      </span>
                                      <span className="shrink-0 text-xs text-[var(--color-accent)]">
                                        Excluded ×
                                      </span>
                                    </button>
                                  )),
                              )}
                              {sources
                                .filter(
                                  (source) =>
                                    permitted === undefined || permitted.includes(source.id),
                                )
                                .map((source) => {
                                  const options = source.groups.filter(
                                    (g) =>
                                      g.name.toLowerCase().includes(search) ||
                                      excluded.includes(g.name) ||
                                      (
                                        providerExclusions[String(source.id)]?.excludeGroups ?? []
                                      ).includes(g.name),
                                  );
                                  return options.length ? (
                                    <div key={source.id} className="mb-3">
                                      <p className="mb-1 flex items-baseline justify-between font-medium">
                                        <span>{source.name}</span>
                                        <span className="text-xs tabular-nums text-[var(--color-muted)]">
                                          {source.groups.reduce((n, g) => n + g.count, 0)} matches
                                        </span>
                                      </p>
                                      <div className="space-y-1">
                                        {options.map((g) => {
                                          const shared = excluded.includes(g.name);
                                          const isExcluded =
                                            shared ||
                                            (
                                              providerExclusions[String(source.id)]
                                                ?.excludeGroups ?? []
                                            ).includes(g.name);
                                          return (
                                            <button
                                              key={`${source.id}:${g.name}`}
                                              type="button"
                                              className={`flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left hover:border-[var(--color-accent)] ${
                                                isExcluded
                                                  ? 'border-[var(--color-accent)] bg-[var(--color-accent-soft)]'
                                                  : 'border-[var(--color-line)] bg-[var(--color-canvas)]'
                                              } disabled:cursor-default disabled:opacity-70`}
                                              title={
                                                shared
                                                  ? 'Remove the shared exclusion above to allow this group'
                                                  : `${g.name}: ${isExcluded ? 'excluded' : 'allowed'}`
                                              }
                                              aria-pressed={isExcluded}
                                              disabled={shared}
                                              onClick={() => {
                                                const current =
                                                  providerExclusions[String(source.id)]
                                                    ?.excludeGroups ?? [];
                                                setAliasProviderGroupFilters((previous) => ({
                                                  ...previous,
                                                  [alias]: {
                                                    ...previous[alias],
                                                    [String(source.id)]: {
                                                      excludeGroups: current.includes(g.name)
                                                        ? current.filter((name) => name !== g.name)
                                                        : [...current, g.name],
                                                    },
                                                  },
                                                }));
                                              }}
                                            >
                                              <span className="min-w-0 flex-1 truncate">
                                                {g.name}
                                              </span>
                                              <span className="shrink-0 tabular-nums text-[var(--color-muted)]">
                                                {g.count}
                                              </span>
                                              <span
                                                className={`w-16 shrink-0 text-right text-xs ${isExcluded ? 'text-[var(--color-accent)]' : 'text-[var(--color-muted)]'}`}
                                              >
                                                {isExcluded ? 'Excluded' : 'Allowed'}
                                              </span>
                                            </button>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  ) : null;
                                })}
                            </div>
                            {sources.length === 0 && (
                              <p className="text-[var(--color-muted)]">
                                No matching provider streams for this alias. Group selections saved
                                in the rule remain in effect even when a provider's catalogue
                                changes.
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                <div className="flex flex-wrap gap-2">
                  <input
                    aria-label="New alias"
                    placeholder="Name for another alias"
                    value={draftAlias}
                    onChange={(e) => setDraftAlias(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const next = draftAlias.trim();
                        if (next && !lines(aliases).includes(next)) {
                          setAliases([...lines(aliases), next].join('\n'));
                          setEditingAlias(next);
                          setDraftAlias('');
                        }
                      }
                    }}
                    className="mono min-w-0 flex-1 rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2"
                  />
                  <button
                    type="button"
                    className={btn}
                    disabled={!draftAlias.trim() || lines(aliases).includes(draftAlias.trim())}
                    onClick={() => {
                      const next = draftAlias.trim();
                      setAliases([...lines(aliases), next].join('\n'));
                      setEditingAlias(next);
                      setDraftAlias('');
                    }}
                  >
                    + Add alias
                  </button>
                </div>
              </div>
              <p className="mt-2 text-sm text-[var(--color-muted)]">
                Each row is one alias, in preference order. Casing, accents, “USA:” prefixes and
                “FHD H265” suffixes are handled for you. Matches update when you leave a row.
              </p>
              {/* A reference, not an instruction: read once, then in the way of
                  the list it sits above every time after. */}
              <details className="mt-1.5 text-sm text-[var(--color-muted)]">
                <summary className="cursor-pointer select-none hover:text-[var(--color-accent)]">
                  Regions and variants
                </summary>
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
                  <dt>
                    <code className="mono">@AU CNN</code>
                  </dt>
                  <dd>only that region’s feed</dd>
                  <dt>
                    <code className="mono">@!Prime CNN</code>
                  </dt>
                  <dd>any region but that one</dd>
                  <dt>
                    <code className="mono">CNN ~4K</code>
                  </dt>
                  <dd>
                    only that variant — <code className="mono">~1080p</code>,{' '}
                    <code className="mono">~hevc</code>, <code className="mono">~60fps</code> and{' '}
                    <code className="mono">~raw</code> work the same
                  </dd>
                  <dt>
                    <code className="mono">CNN ~!4K</code>
                  </dt>
                  <dd>any variant but that one</dd>
                  <dt>
                    <code className="mono">FS1 ~!&quot;event only&quot;</code>
                  </dt>
                  <dd>keeps out bracketed text, like “FS1 4K (Event Only)”</dd>
                  <dt>
                    <code className="mono">@AU CNN ~4K</code>
                  </dt>
                  <dd>both ends combine</dd>
                </dl>
              </details>
              {lines(contains).map((line) => (
                <details key={`contains-${line}`} className="mt-2 text-sm">
                  <summary className="cursor-pointer mono" title={line}>
                    Contains: {line}{' '}
                    {containsGroupFilters[line]?.excludeGroups?.length
                      ? `· ${containsGroupFilters[line].excludeGroups!.length} group(s) excluded`
                      : '· all allowed groups'}
                  </summary>
                  <input
                    className="mt-2 w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 py-2"
                    placeholder="Filter provider groups…"
                    value={containsSourceSearch}
                    onChange={(e) => setContainsSourceSearch(e.target.value)}
                  />
                  <div className="scroll-shadow max-h-40 overflow-y-auto pr-3">
                    {providerGroups
                      .filter((g) =>
                        g.name.toLowerCase().includes(containsSourceSearch.toLowerCase()),
                      )
                      .map((g) => (
                        <button
                          key={g.id}
                          type="button"
                          className={`${chip(containsGroupFilters[line]?.excludeGroups?.includes(g.name) ?? false)} mr-1.5 mt-1.5`}
                          aria-pressed={
                            containsGroupFilters[line]?.excludeGroups?.includes(g.name) ?? false
                          }
                          onClick={() => {
                            const excluded = containsGroupFilters[line]?.excludeGroups ?? [];
                            setContainsGroupFilters({
                              ...containsGroupFilters,
                              [line]: {
                                excludeGroups: excluded.includes(g.name)
                                  ? excluded.filter((x) => x !== g.name)
                                  : [...excluded, g.name],
                              },
                            });
                          }}
                        >
                          Exclude {g.name}
                        </button>
                      ))}
                  </div>
                </details>
              ))}
              {removeNote && (
                <p
                  className={`mt-3 text-sm ${
                    removeNote.bad ? 'text-[var(--color-bad)]' : 'text-[var(--color-accent)]'
                  }`}
                >
                  {removeNote.text}
                </p>
              )}
              {firstRuleDraft && preview && !previewing && (
                <div className="mt-3 rounded-lg border border-[var(--color-warn)] p-3 text-sm">
                  <p className="font-medium">Before saving this first rule</p>
                  <p className="mt-1 text-[var(--color-muted)]">
                    {preview.assignedCount - preview.orphaned.length} of {preview.assignedCount}{' '}
                    assigned streams match. {preview.orphaned.length} will remain assigned in
                    Dispatcharr but will not be claimed by this rule. Podium will rank the matching
                    streams instead of using the channel’s assignment as its candidates. Nothing is
                    unassigned just by saving.
                  </p>
                  {preview.orphaned.length > 0 && (
                    <ul className="mt-2 max-h-32 list-inside list-disc overflow-y-auto text-[var(--color-muted)]">
                      {preview.orphaned.map((stream) => (
                        <li key={stream.id} className="break-all">
                          {stream.raw}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {firstRuleDraft && previewing && (
                <p className="mt-3 text-sm text-[var(--color-muted)]">
                  Checking which assigned streams this rule would claim…
                </p>
              )}
              {preview && !previewing && (
                <SharedStreamClaims
                  streams={preview.sharedStreams ?? []}
                  count={preview.sharedStreamCount ?? 0}
                  previewChannelId={channel.id}
                  previewLimited={preview.total > 300}
                />
              )}
              {preview && unifiedRows.length > 0 && (
                <StreamList
                  title={`Live ordering & Matched (${unifiedRows.length})`}
                  hint={
                    ruleIsEmpty
                      ? 'The current order in Dispatcharr. Use + alias to start a rule from an assigned stream.'
                      : 'The current order in Dispatcharr, then newly matched streams. “Not in rule” streams stay assigned until you remove them here or change the rule.'
                  }
                  rows={unifiedRows}
                  contentChannelId={channel.id}
                  onContentChanged={() => {
                    setReportRevision((value) => value + 1);
                    void runPreview();
                  }}
                  onRefreshContent={() => void runPreview()}
                  tone="normal"
                  flush
                  orphanedIds={orphanedIds}
                  offerAssignedAliases={!channel.hasRule && ruleIsEmpty}
                  onAdd={addAlias}
                  onRemove={removeStream}
                  removing={removing}
                />
              )}
            </div>

            <CheckPanel
              channelId={channel.id}
              streamNames={unifiedRows.map(({ id, raw }) => ({ id, name: raw }))}
              onApplied={() => {
                setDeadSummary(null);
                void resync();
              }}
              onSoakChannel={() => {
                if (window.confirm(`Queue a soak test for every stream on ${channel.name}?`))
                  void queueSoak('channel', channel.id);
              }}
              soakNote={soakNote?.scope === 'channel' ? soakNote.text : null}
            />

            <PlaybackReports
              key={`reports-${channel.id}`}
              channelId={channel.id}
              revision={reportRevision}
              onReferenceChanged={() => void runPreview()}
              streams={unifiedRows
                .filter((row) => row.assigned)
                .map(({ id, raw }) => ({ id, name: raw }))}
            />

            <div className="mt-4">
              <StreamSearch channelId={channel.id} onAdd={addAlias} onAddContains={addContains} />
            </div>

            {providersList.length > 0 &&
              (() => {
                const allAllowed =
                  selectedProviders === null || selectedProviders.length === providersList.length;
                const noneSelected = selectedProviders !== null && selectedProviders.length === 0;
                return (
                  <div className={`${card} mt-4 p-5`}>
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]">
                        Stream Sources
                      </h3>
                      <span className="text-sm tabular-nums text-[var(--color-muted)]">
                        {allAllowed
                          ? 'All providers allowed'
                          : noneSelected
                            ? 'No providers selected'
                            : `${selectedProviders.length} of ${providersList.length} providers selected`}
                      </span>
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <div className="flex gap-1.5 border-r border-[var(--color-line)] pr-2">
                        <button
                          type="button"
                          onClick={() => setSelectedProviders(null)}
                          className={chip(allAllowed)}
                        >
                          All
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedProviders([])}
                          className={chip(noneSelected)}
                        >
                          None
                        </button>
                      </div>
                      {providersList.map((p) => {
                        const isSelected = allAllowed || Boolean(selectedProviders?.includes(p.id));
                        return (
                          <button
                            type="button"
                            key={p.id}
                            title="Click to toggle. Alt-click to select only this provider."
                            onClick={(e) => {
                              if (e.altKey) {
                                setSelectedProviders([p.id]);
                                return;
                              }
                              if (allAllowed) {
                                const next = providersList
                                  .filter((x) => x.id !== p.id)
                                  .map((x) => x.id);
                                setSelectedProviders(next);
                              } else if (selectedProviders?.includes(p.id)) {
                                const next = selectedProviders.filter((id) => id !== p.id);
                                setSelectedProviders(next);
                              } else {
                                const next = [...(selectedProviders ?? []), p.id];
                                setSelectedProviders(
                                  next.length === providersList.length ? null : next,
                                );
                              }
                            }}
                            className={chip(isSelected)}
                          >
                            {p.name}
                          </button>
                        );
                      })}
                    </div>
                    <p className="mt-2 text-sm text-[var(--color-muted)]">
                      Restrict this channel to matching streams from specific providers. Click any
                      provider to toggle it, or use All / None. (Alt-click solos a provider.)
                    </p>
                  </div>
                );
              })()}

            <div className={`${card} mt-4 p-5`}>
              <ProviderGroupFilterEditor
                groups={providerGroups}
                value={channelGroupFilter}
                onChange={setChannelGroupFilter}
                counts={preview?.groupCounts}
              />
            </div>

            <div className={`${card} mt-4 p-5`}>
              <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]">
                Resolution limits
              </h3>
              <p className="mt-1.5 text-sm text-[var(--color-muted)]">
                Streams outside these bounds sink under matching streams and are never
                auto-assigned, while keeping their order among themselves. Saved with the rule.
              </p>
              <div className="mt-4 grid gap-6 sm:grid-cols-2">
                <div>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-sm font-medium">Minimum resolution</span>
                    <span className="text-xs text-[var(--color-muted)]">
                      {(() => {
                        const effective =
                          minResolution === 'inherit'
                            ? (group?.minResolution ?? null)
                            : minResolution === 'none'
                              ? null
                              : minResolution;
                        return effective ? `Leads with ${effective}+` : 'No floor';
                      })()}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setMinResolution('inherit')}
                      className={chip(minResolution === 'inherit')}
                    >
                      Group default ({group?.minResolution ?? 'any'})
                    </button>
                    <button
                      type="button"
                      onClick={() => setMinResolution('none')}
                      className={chip(minResolution === 'none')}
                    >
                      Any
                    </button>
                    {RESOLUTION_CHOICES.map((r) => (
                      <button
                        type="button"
                        key={r}
                        onClick={() => setMinResolution(r)}
                        className={chip(minResolution === r)}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-sm font-medium">Maximum resolution</span>
                    <span className="text-xs text-[var(--color-muted)]">
                      {(() => {
                        const effective =
                          maxResolution === 'inherit'
                            ? (group?.maxResolution ?? null)
                            : maxResolution === 'none'
                              ? null
                              : maxResolution;
                        return effective ? `Capped at ${effective}` : 'No ceiling';
                      })()}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setMaxResolution('inherit')}
                      className={chip(maxResolution === 'inherit')}
                    >
                      Group default ({group?.maxResolution ?? 'any'})
                    </button>
                    <button
                      type="button"
                      onClick={() => setMaxResolution('none')}
                      className={chip(maxResolution === 'none')}
                    >
                      Any
                    </button>
                    {RESOLUTION_CHOICES.map((r) => (
                      <button
                        type="button"
                        key={r}
                        onClick={() => setMaxResolution(r)}
                        className={chip(maxResolution === r)}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Editor
                title="Contains"
                hint="Whole-word substring, for a call sign buried in a longer name. Looser than an alias — prefer an alias when one works."
                value={contains}
                onChange={setContains}
              />
              <Editor
                title="Exclude"
                hint={
                  'Reject these even if an alias or contains matches. A name, whole-word substring ' +
                  '(e.g. nickname to drop), tail token — 4K, HEVC, 1080p, RAW — or ~"event only" for bracketed text. Plain text, not regex.'
                }
                value={exclude}
                onChange={setExclude}
              />
            </div>

            {channel.regexCount > 0 && (
              <div className={`${card} mt-4 border-[var(--color-warn)] p-5`}>
                <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-warn)]">
                  Legacy regex ({channel.regexCount})
                </h3>
                <p className="mt-1.5 text-sm text-[var(--color-muted)]">
                  Imported from an older rule set and still active. Once the aliases above cover the
                  same streams, remove it.
                </p>
                {channel.patterns.map((p) => (
                  <pre
                    key={p}
                    className="mono mt-3 overflow-x-auto rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-xs"
                  >
                    {p}
                  </pre>
                ))}
                <button type="button" className={`${btn} mt-3`} onClick={() => void dropRegex()}>
                  Remove regex
                </button>
              </div>
            )}

            <div className="sticky bottom-0 z-10 -mx-5 mt-4 flex flex-wrap items-center gap-4 border-t border-[var(--color-line)] bg-[var(--color-panel)] px-5 py-3 shadow-[0_-4px_16px_rgb(0_0_0_/_0.05)]">
              <button
                type="button"
                disabled={selectedProviders !== null && selectedProviders.length === 0}
                className={`${btn} !border-[var(--color-accent-solid)] !bg-[var(--color-accent-solid)] !text-[var(--color-on-accent)]`}
                onClick={() => void save()}
              >
                Save
              </button>
              {selectedProviders !== null && selectedProviders.length === 0 ? (
                <span className="text-sm text-[var(--color-muted)]">
                  Select at least one provider (or All) before saving.
                </span>
              ) : (
                <span className="text-[var(--color-accent)]">{saved}</span>
              )}
            </div>
          </div>
        )}

        {/* The settings form stays alive across the whole app: mounted on
            the first visit to Settings (or on error), then hidden rather than
            unmounted whenever the operator goes elsewhere -- including drilling
            into a group or channel. It holds unsaved edits that would otherwise
            be lost. */}
        {(settingsEverOpened || Boolean(catalogueError)) && (
          <div
            className={
              catalogueError
                ? 'mx-auto max-w-3xl px-8 pb-8'
                : !group && tab === 'settings' && section === 'general'
                  ? undefined
                  : 'hidden'
            }
          >
            <SettingsView
              onCredentialsChange={setHasCredentials}
              active={Boolean(
                catalogueError || (!group && tab === 'settings' && section === 'general'),
              )}
            />
          </div>
        )}
      </main>
    </div>
  );
}

function Editor({
  title,
  hint,
  value,
  onChange,
}: {
  title: string;
  hint: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className={`${card} p-5`}>
      <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-muted)]">
        {title}
      </h3>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={3}
        className="mono mt-3 w-full resize-y rounded-lg border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 outline-none focus:border-[var(--color-accent)]"
      />
      <p className="mt-2 text-sm text-[var(--color-muted)]">{hint}</p>
    </div>
  );
}

function StreamList({
  title,
  hint,
  rows,
  tone,
  onAdd,
  onRemove,
  removing,
  flush,
  orphanedIds,
  offerAssignedAliases,
  contentChannelId,
  onContentChanged,
  onRefreshContent,
}: {
  title: string;
  hint?: string;
  rows: StreamRow[];
  tone: 'normal' | 'warn';
  onAdd?: (name: string) => void;
  /** Take an unmatched stream off the channel. Only offered for those. */
  onRemove?: (id: number, name: string) => void;
  removing?: number | null;
  flush?: boolean;
  orphanedIds?: Set<number>;
  /** A ruleless channel has no orphans, but its assigned streams can seed a rule. */
  offerAssignedAliases?: boolean;
  contentChannelId?: number;
  onContentChanged?: () => void;
  onRefreshContent?: () => void;
}) {
  // Removing is a write to Dispatcharr with no undo, so it takes a second click
  // on the same row -- in place, rather than a browser dialog.
  const [confirming, setConfirming] = useState<number | null>(null);
  const now = useContentClock();
  return (
    <div
      className={
        flush
          ? 'mt-4 border-t border-[var(--color-line)] pt-3'
          : `${card} mt-4 p-5 ${tone === 'warn' ? 'border-[var(--color-warn)]' : ''}`
      }
    >
      <h3
        className={`text-sm font-semibold uppercase tracking-wide ${
          tone === 'warn' ? 'text-[var(--color-warn)]' : 'text-[var(--color-muted)]'
        }`}
      >
        {title}
      </h3>
      {hint && <p className="mt-1.5 text-sm text-[var(--color-muted)]">{hint}</p>}
      {rows.length > 0 && (
        <p className="mt-1.5 text-sm text-[var(--color-muted)]">
          Join prebuffer is how many seconds of media the provider sends ahead of real time when the
          stream opens. Dispatcharr measures this initial burst separately from tune-in latency.
        </p>
      )}
      {contentChannelId !== undefined && rows.some((row) => !row.audioOnly) && (
        <div className="mt-2 text-sm">
          <p>{CONTENT_QUEUE_NOTE}</p>
          <div className="mt-1 flex flex-wrap items-center gap-3">
            <a href="#channel-action-check" className="underline">
              Compare calculated rank and Dispatcharr order
            </a>
            <a href="#playback-reports" className="underline">
              View diagnostic queue status
            </a>
            <button type="button" className={btn} onClick={onRefreshContent}>
              Refresh content checks
            </button>
          </div>
        </div>
      )}
      <ul className="scroll-shadow mt-2 max-h-[420px] overflow-y-auto">
        {rows.length === 0 ? (
          <li className="py-3 text-[var(--color-muted)]">Nothing here yet.</li>
        ) : (
          rows.map((r) => {
            const orphaned = orphanedIds?.has(r.id);
            return (
              <li
                key={r.id}
                className="flex flex-wrap items-start gap-3 border-b border-[var(--color-line)] py-3 last:border-0"
              >
                <div className="min-w-0 flex-1">
                  <span className="mono block break-all text-sm">{r.raw}</span>
                  <span className="mt-1 block text-sm text-[var(--color-muted)]">
                    {r.prefixes.map((p) => (
                      <span key={p} className={`${pill} mr-1 border border-[var(--color-line)]`}>
                        {p}
                      </span>
                    ))}
                    <b className="text-[var(--color-ink)]">{r.normalized}</b> · {r.provider}
                    {r.providerGroup ? ` · group: ${r.providerGroup}` : ''}
                    {[r.quality.tier?.toUpperCase(), r.quality.codec, r.quality.fps || null]
                      .filter(Boolean)
                      .map((q) => ` · ${q}`)
                      .join('')}
                    {r.currentRank
                      ? ` · currently #${r.currentRank}`
                      : r.assigned
                        ? ' · assigned'
                        : ' · new'}
                    {/* Warn, not bad: the stream still plays. It is the rule that
                        needs a look, and the two buttons beside it are the answers. */}
                    {orphaned && (
                      <span
                        className={`${pill} ml-2 border border-[var(--color-warn)] text-[var(--color-warn)]`}
                      >
                        not in rule
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-sm">
                    {r.lastProbedAt ? (
                      <>
                        <span
                          className={
                            r.lastBlack
                              ? 'text-[var(--color-bad)]'
                              : r.lastAlive
                                ? 'text-[var(--color-accent)]'
                                : 'text-[var(--color-bad)]'
                          }
                        >
                          {r.lastBlack ? 'black screen' : r.lastAlive ? 'live' : 'dead'}
                        </span>
                        <span className="text-[var(--color-muted)]">
                          {r.lastAlive && !r.lastBlack && r.lastHeight
                            ? ` · ${r.lastHeight}p · ${
                                (r.lastBitrateKbps ?? 0) > 0
                                  ? `${Math.round(r.lastBitrateKbps as number)}kbps`
                                  : 'bitrate unknown'
                              }`
                            : ''}
                          {` · checked ${since(r.lastProbedAt)}`}
                        </span>
                      </>
                    ) : (
                      <span className="text-[var(--color-muted)]">never checked</span>
                    )}
                    <span className="mt-1 block text-[var(--color-muted)]">
                      Join prebuffer:{' '}
                      {r.joinPrebufferSeconds == null
                        ? 'unavailable'
                        : `${r.joinPrebufferSeconds.toLocaleString()} s`}
                    </span>
                    {r.lastSoak && (
                      <span className="mt-1 block text-[var(--color-muted)]">
                        {r.lastSoak.unreachable
                          ? 'soak would not connect'
                          : r.lastSoak.drops > 0
                            ? `soak ${r.lastSoak.drops} drop${r.lastSoak.drops === 1 ? '' : 's'} in ${Math.round(r.lastSoak.heldMs / 1000)}s`
                            : `soak held ${Math.round(r.lastSoak.heldMs / 1000)}s without a drop`}
                        {r.lastSoak.failedDials > 0
                          ? ` · ${r.lastSoak.failedDials} reconnect${r.lastSoak.failedDials === 1 ? '' : 's'} refused`
                          : ''}
                        {` · soaked ${since(r.lastSoak.completedAt)}`}
                        {r.lastSoak.diagnostics?.selection && (
                          <span className="block">
                            {r.lastSoak.diagnostics.selection.reason}
                            {' · '}
                            {r.lastSoak.diagnostics.selection.scheduledSeconds}s planned
                          </span>
                        )}
                        <span className="block">
                          {r.lastSoak.diagnostics?.progress
                            ? describeSoakProgress(r.lastSoak.diagnostics.progress)
                            : 'Media progress unavailable'}
                        </span>
                        {contentChannelId === undefined && r.lastSoak.diagnostics?.visual && (
                          <span className="block">
                            {describeSoakVisual(r.lastSoak.diagnostics.visual)}
                          </span>
                        )}
                        <span className="block">
                          {describeSoakVideoCoverage(
                            r.lastSoak.diagnostics?.videoCoverage,
                            r.lastSoak.diagnostics?.visual,
                          )}
                        </span>
                        {r.lastSoak.previousVideo && (
                          <span className="block">
                            Earlier video sample ({since(r.lastSoak.previousVideo.completedAt)}):{' '}
                            {r.lastSoak.previousVideo.visual &&
                              `${describeSoakVisual(r.lastSoak.previousVideo.visual)} · `}
                            {describeSoakVideoCoverage(
                              r.lastSoak.previousVideo.coverage,
                              r.lastSoak.previousVideo.visual,
                            )}
                          </span>
                        )}
                        {r.lastSoak.diagnostics?.audio && (
                          <span className="block">
                            {describeSoakAudio(r.lastSoak.diagnostics.audio)}
                          </span>
                        )}
                        {r.lastSoak.diagnostics?.blackout && (
                          <span className="block">
                            {describeSoakBlackout(
                              r.lastSoak.diagnostics.blackout,
                              r.lastSoak.heldMs,
                            )}
                          </span>
                        )}
                        {r.lastSoak.diagnostics?.samplerFailed && (
                          <span className="block">
                            {describeSoakSamplerFailure(r.lastSoak.diagnostics.samplerFailed)}
                          </span>
                        )}
                      </span>
                    )}
                  </span>
                  {contentChannelId !== undefined && onContentChanged && !r.audioOnly && (
                    <StreamContent
                      key={`${contentChannelId}:${r.id}`}
                      channelId={contentChannelId}
                      row={r}
                      now={now}
                      onChanged={onContentChanged}
                    />
                  )}
                </div>
                {onAdd && (orphaned || (offerAssignedAliases && r.assigned)) && (
                  <button
                    type="button"
                    className={`${btn} flex-none px-3 py-1.5 text-sm`}
                    onClick={() => onAdd(r.normalized)}
                  >
                    + alias
                  </button>
                )}
                {/* The two answers to an unmatched stream sit together: claim
                    it with an alias, or take it off the channel. */}
                {onRemove && orphaned && confirming !== r.id && (
                  <button
                    type="button"
                    title="Unassign this stream from the channel in Dispatcharr"
                    aria-label={`Remove ${r.raw} from this channel`}
                    className={`${btn} flex-none px-3 py-1.5 text-sm text-[var(--color-bad)] hover:border-[var(--color-bad)]`}
                    disabled={removing === r.id}
                    onClick={() => setConfirming(r.id)}
                  >
                    {removing === r.id ? 'Removing…' : 'Remove'}
                  </button>
                )}
                {onRemove && orphaned && confirming === r.id && (
                  <span className="flex w-full flex-wrap items-center justify-end gap-2 text-sm sm:w-auto">
                    <span className="text-[var(--color-muted)]">Unassign in Dispatcharr?</span>
                    <button
                      type="button"
                      className={`${btn} !border-[var(--color-bad)] !bg-[var(--color-bad)] px-3 py-1.5 text-sm !text-[var(--color-on-bad)]`}
                      onClick={() => {
                        setConfirming(null);
                        onRemove(r.id, r.normalized);
                      }}
                    >
                      Remove
                    </button>
                    <button
                      type="button"
                      className={`${btn} px-3 py-1.5 text-sm`}
                      onClick={() => setConfirming(null)}
                    >
                      Keep
                    </button>
                  </span>
                )}
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}
