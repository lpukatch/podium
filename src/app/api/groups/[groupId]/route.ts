import { NextResponse } from 'next/server';
import { normalizeAudioLanguage } from '@/lib/audio-language';
import {
  ALWAYS,
  compileGlob,
  DEFAULT_POLICY,
  MAX_GRACE_MINUTES,
  parseGroupPatterns,
  VALID_MODES,
  validGraceMinutes,
} from '@/lib/eligibility';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { parseMaxResolution, parseMinResolution, RESOLUTION_CHOICES } from '@/lib/resolution';
import {
  rankingPreview,
  rankingPreviewCatalogue,
  rankingPreviewRules,
} from '@/lib/server/ranking-preview';
import {
  readRulesDoc,
  type Snapshot,
  snapshot,
  withRulesLock,
  writeRulesDoc,
} from '@/lib/server/state';

export const dynamic = 'force-dynamic';

export async function PUT(request: Request, context: { params: Promise<{ groupId: string }> }) {
  try {
    // Fetched before the lock: it is a read of Dispatcharr, not of the rules
    // file, and a cold cache costs a full crawl. Held inside, the crawl would
    // stall every other rules write in this process behind a fetch that has
    // nothing to do with them. Worst case from racing is a group name minutes
    // old, which is what the five-minute snapshot serves everywhere else.
    const snap = await snapshot().catch(() => null);
    return await withRulesLock(() => putGroupRule(request, context, snap));
  } catch (error) {
    // Same reason as the channel rule route: a rules-file failure is a 500
    // with a reason the settings page can show, not a bare framework error.
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}

export async function POST(request: Request, context: { params: Promise<{ groupId: string }> }) {
  try {
    return await putGroupRule(request, context, rankingPreviewCatalogue(), true);
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}

async function putGroupRule(
  request: Request,
  context: { params: Promise<{ groupId: string }> },
  snap: Snapshot | null,
  preview = false,
) {
  const { groupId } = await context.params;
  const id = Number(groupId);
  if (!Number.isInteger(id)) {
    return NextResponse.json({ error: 'bad group id' }, { status: 400 });
  }

  const parsed = await readJson<{
    mode?: string;
    graceMinutes?: number;
    windowMinutes?: number;
    audioOnly?: boolean;
    measureOnly?: boolean;
    groupFilter?: { includeGroups?: string[]; excludeGroups?: string[] } | null;
    /**
     * `720p`, `1080p`, `2160p`, or `none` to pin this group to no floor at all.
     * Absent keeps what is stored; `null` and `""` read as `none`.
     */
    minResolution?: string | null;
    /** The ceiling twin of `minResolution`, same readings. */
    maxResolution?: string | null;
    preferredAudioLanguage?: string | null;
  }>(request);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.message }, { status: parsed.status });
  }
  const body = parsed.value;
  if (body.mode !== undefined && !VALID_MODES.includes(body.mode as never)) {
    return NextResponse.json({ error: `unknown mode ${body.mode}` }, { status: 400 });
  }
  if (body.graceMinutes !== undefined && !validGraceMinutes(body.graceMinutes)) {
    return NextResponse.json(
      { error: `grace minutes must be a whole number from 0 to ${MAX_GRACE_MINUTES}` },
      { status: 400 },
    );
  }
  // `null` and `""` are how a client clears a floor, so only a value that was
  // written and could not be read is an error.
  const cleared = body.minResolution === null || body.minResolution === '';
  const requestedFloor = cleared ? null : parseMinResolution(body.minResolution);
  if (body.minResolution !== undefined && !cleared && requestedFloor === undefined) {
    return NextResponse.json(
      { error: `unknown resolution ${body.minResolution}` },
      { status: 400 },
    );
  }
  const clearedCap = body.maxResolution === null || body.maxResolution === '';
  const requestedCeiling = clearedCap ? null : parseMaxResolution(body.maxResolution);
  if (body.maxResolution !== undefined && !clearedCap && requestedCeiling === undefined) {
    return NextResponse.json(
      { error: `unknown resolution ${body.maxResolution}` },
      { status: 400 },
    );
  }
  const requestedLanguage = normalizeAudioLanguage(body.preferredAudioLanguage);
  const clearedLanguage =
    body.preferredAudioLanguage === null ||
    (typeof body.preferredAudioLanguage === 'string' && !body.preferredAudioLanguage.trim());
  if (body.preferredAudioLanguage !== undefined && !clearedLanguage && !requestedLanguage) {
    return NextResponse.json(
      { error: 'Enter a language code such as en, spa or pt-BR, or leave it blank.' },
      { status: 400 },
    );
  }

  const doc = preview ? rankingPreviewRules() : readRulesDoc();
  const groups = { ...((doc.groups ?? {}) as Record<string, unknown>) };
  const stored = groups[String(id)];
  const storedObj =
    typeof stored === 'string'
      ? { mode: stored }
      : stored && typeof stored === 'object'
        ? (stored as Record<string, unknown>)
        : undefined;
  const groupName = snap?.groups.find((group) => group.id === id)?.name;
  const matchedPattern = groupName
    ? parseGroupPatterns(doc.group_patterns).find((pattern) =>
        compileGlob(pattern.pattern).test(groupName),
      )
    : undefined;
  const baseline = storedObj ?? (matchedPattern as unknown as Record<string, unknown> | undefined);
  // Inherited like the flags below: every chip on the group posts only the one
  // thing it changes, and a chip on a group that a pattern holds in `never`
  // must not quietly flip it back to `always`. Hand-edited garbage falls back
  // to `always` rather than being written back, the same repair
  // `parseGroupPatterns` makes for a pattern it cannot read.
  const baselineMode =
    typeof baseline?.mode === 'string' && VALID_MODES.includes(baseline.mode as never)
      ? baseline.mode
      : undefined;
  const mode = body.mode ?? baselineMode ?? ALWAYS;
  const keptLive = baseline?.require_live ?? baseline?.requireLive;
  const audioOnly =
    body.audioOnly !== undefined
      ? body.audioOnly
      : Boolean(baseline?.audio_only ?? baseline?.audioOnly);
  const measureOnly =
    body.measureOnly !== undefined
      ? body.measureOnly
      : Boolean(baseline?.measure_only ?? baseline?.measureOnly);
  // Carried over like the flags above: every chip on the group posts only the
  // one thing it changes, and changing the mode must not quietly drop a floor.
  const storedFloor = parseMinResolution(baseline?.min_resolution ?? baseline?.minResolution);
  const minResolution = body.minResolution !== undefined ? requestedFloor : storedFloor;
  const storedCeiling = parseMaxResolution(baseline?.max_resolution ?? baseline?.maxResolution);
  const maxResolution = body.maxResolution !== undefined ? requestedCeiling : storedCeiling;
  const preferredAudioLanguage =
    body.preferredAudioLanguage !== undefined
      ? requestedLanguage
      : normalizeAudioLanguage(
          baseline?.preferred_audio_language ?? baseline?.preferredAudioLanguage,
        );
  const graceMinutes =
    body.graceMinutes ??
    baseline?.grace_minutes ??
    baseline?.graceMinutes ??
    DEFAULT_POLICY.graceMinutes;
  const windowMinutes =
    body.windowMinutes ??
    baseline?.window_minutes ??
    baseline?.windowMinutes ??
    DEFAULT_POLICY.windowMinutes;

  // A floor above a ceiling leaves nothing usable on any channel that inherits
  // both from this group; checked here rather than left to render as an empty
  // channel.
  if (minResolution && maxResolution) {
    const tiers = RESOLUTION_CHOICES as string[];
    if (tiers.indexOf(maxResolution) < tiers.indexOf(minResolution)) {
      return NextResponse.json(
        { error: `ceiling ${maxResolution} is below floor ${minResolution}` },
        { status: 400 },
      );
    }
  }

  // A group's "no floor" has to be written down, not inferred from an absent
  // entry. `Eligibility.policyFor` consults the name patterns only when a group
  // has no entry of its own, so deleting the entry is the one thing that hands
  // the group straight back to the pattern floor it was just told to ignore --
  // the menu would snap back to the pattern's answer and stay there. The same
  // holds for a cap, for the same reason.
  const pinnedToNoFloor = minResolution === null;
  const pinnedToNoCap = maxResolution === null;
  // `none` is written out, not dropped: that is the value that keeps the entry
  // here at all, and the entry is the override.
  const storedValue = pinnedToNoFloor ? 'none' : minResolution;
  const storedCapValue = pinnedToNoCap ? 'none' : maxResolution;
  const baselineFilter = baseline?.groupFilter as
    | { includeGroups?: string[]; excludeGroups?: string[] }
    | undefined;
  const filter =
    body.groupFilter === undefined
      ? {
          includeGroups: baseline?.include_groups ?? baselineFilter?.includeGroups,
          excludeGroups: baseline?.exclude_groups ?? baselineFilter?.excludeGroups,
        }
      : body.groupFilter;
  const isDefault =
    mode === ALWAYS &&
    !audioOnly &&
    !measureOnly &&
    !minResolution &&
    !maxResolution &&
    !preferredAudioLanguage &&
    Number(graceMinutes) === DEFAULT_POLICY.graceMinutes &&
    Number(windowMinutes) === DEFAULT_POLICY.windowMinutes &&
    keptLive === undefined &&
    !filter?.includeGroups &&
    !filter?.excludeGroups;

  if (isDefault && !pinnedToNoFloor && !pinnedToNoCap && !matchedPattern) {
    // Default mode with no custom settings: clean up entry
    delete groups[String(id)];
  } else {
    groups[String(id)] = {
      mode,
      // Read back before defaulted: these have no control in this UI, so a
      // value in the file was put there by hand, and a chip that changes the
      // floor must not reset the window an operator tuned.
      grace_minutes: graceMinutes,
      window_minutes: windowMinutes,
      ...(audioOnly ? { audio_only: true } : {}),
      ...(measureOnly ? { measure_only: true } : {}),
      ...(storedValue ? { min_resolution: storedValue } : {}),
      ...(storedCapValue ? { max_resolution: storedCapValue } : {}),
      ...(preferredAudioLanguage ? { preferred_audio_language: preferredAudioLanguage } : {}),
      ...(keptLive === undefined ? {} : { require_live: keptLive }),
      ...(filter?.includeGroups !== undefined ? { include_groups: filter.includeGroups } : {}),
      ...(filter?.excludeGroups !== undefined ? { exclude_groups: filter.excludeGroups } : {}),
    };
  }

  const proposed = { ...doc, groups };
  if (preview) return rankingPreview(doc, proposed, { scope: { groupId: id }, catalogue: snap });
  writeRulesDoc(proposed);
  return NextResponse.json({
    status: 'saved',
    mode,
    audioOnly,
    measureOnly,
    minResolution: minResolution ?? null,
    maxResolution: maxResolution ?? null,
    preferredAudioLanguage: preferredAudioLanguage ?? null,
  });
}
