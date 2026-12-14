import { NextResponse } from 'next/server';
import {
  ALWAYS,
  compileGlob,
  MAX_GRACE_MINUTES,
  VALID_MODES,
  validGraceMinutes,
} from '@/lib/eligibility';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { parseMaxResolution, parseMinResolution, RESOLUTION_CHOICES } from '@/lib/resolution';
import { rankingPreview, rankingPreviewRules } from '@/lib/server/ranking-preview';
import {
  readRulesDoc,
  snapshot,
  userGroups,
  withRulesLock,
  writeRulesDoc,
} from '@/lib/server/state';

export const dynamic = 'force-dynamic';

interface PatternRow {
  pattern: string;
  mode: string;
  grace_minutes?: number;
  window_minutes?: number;
  require_live?: boolean;
  audio_only?: boolean;
  measure_only?: boolean;
  min_resolution?: string;
  max_resolution?: string;
  include_groups?: string[];
  exclude_groups?: string[];
}

/** Add or replace a name-pattern rule, and report which groups it would hit. */
export async function PUT(request: Request) {
  try {
    return await withRulesLock(() => putGroupPattern(request));
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const removing = new URL(request.url).searchParams.has('pattern');
    return removing
      ? await deleteGroupPattern(request, true)
      : await putGroupPattern(request, true);
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}

async function putGroupPattern(request: Request, preview = false) {
  const parsed = await readJson<{
    pattern?: string;
    mode?: string;
    audioOnly?: boolean;
    audio_only?: boolean;
    measureOnly?: boolean;
    measure_only?: boolean;
    /** Minutes after kickoff before probing. Absent keeps what is stored. */
    graceMinutes?: number;
    /**
     * `720p`, `1080p`, `2160p`, or `none` to clear it. Absent keeps what is
     * stored; `null` and `""` read as `none`.
     */
    minResolution?: string | null;
    /** The ceiling twin of `minResolution`, same readings. */
    maxResolution?: string | null;
    groupFilter?: { includeGroups?: string[]; excludeGroups?: string[] } | null;
  }>(request);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.message }, { status: parsed.status });
  }
  const body = parsed.value;
  const pattern = typeof body.pattern === 'string' ? body.pattern.trim() : '';
  const mode = body.mode ?? ALWAYS;

  if (!pattern) return NextResponse.json({ error: 'pattern is required' }, { status: 400 });
  if (!VALID_MODES.includes(mode as never)) {
    return NextResponse.json({ error: `unknown mode ${mode}` }, { status: 400 });
  }
  if (body.graceMinutes !== undefined && !validGraceMinutes(body.graceMinutes)) {
    return NextResponse.json(
      { error: `grace minutes must be a whole number from 0 to ${MAX_GRACE_MINUTES}` },
      { status: 400 },
    );
  }
  // As in the group route: clearing a floor is not an error, so only a value
  // that was written and could not be read is.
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

  const doc = preview ? rankingPreviewRules() : readRulesDoc();
  const patterns = [...((doc.group_patterns ?? []) as PatternRow[])];
  const existing = patterns.findIndex((p) => p.pattern.toLowerCase() === pattern.toLowerCase());
  const audioOnly =
    body.audioOnly ??
    body.audio_only ??
    (existing >= 0 ? patterns[existing]?.audio_only : undefined);
  const measureOnly =
    body.measureOnly ??
    body.measure_only ??
    (existing >= 0 ? patterns[existing]?.measure_only : undefined);
  const minResolution =
    body.minResolution !== undefined
      ? (requestedFloor ?? undefined)
      : existing >= 0
        ? (parseMinResolution(patterns[existing]?.min_resolution) ?? undefined)
        : undefined;
  const maxResolution =
    body.maxResolution !== undefined
      ? (requestedCeiling ?? undefined)
      : existing >= 0
        ? (parseMaxResolution(patterns[existing]?.max_resolution) ?? undefined)
        : undefined;

  // As in the group route: a floor above a ceiling would leave every group the
  // pattern matches with nothing usable.
  if (minResolution && maxResolution) {
    const tiers = RESOLUTION_CHOICES as string[];
    if (tiers.indexOf(maxResolution) < tiers.indexOf(minResolution)) {
      return NextResponse.json(
        { error: `ceiling ${maxResolution} is below floor ${minResolution}` },
        { status: 400 },
      );
    }
  }

  const previous = existing >= 0 ? patterns[existing] : undefined;
  const filter =
    body.groupFilter === undefined
      ? { includeGroups: previous?.include_groups, excludeGroups: previous?.exclude_groups }
      : body.groupFilter;
  if (
    mode === ALWAYS &&
    !audioOnly &&
    !measureOnly &&
    !minResolution &&
    !maxResolution &&
    !filter?.includeGroups &&
    !filter?.excludeGroups
  ) {
    // `always` with no custom flags is the default; storing it would just be noise.
    if (existing >= 0) patterns.splice(existing, 1);
  } else {
    const prior = existing >= 0 ? patterns[existing] : undefined;
    const entry: PatternRow = {
      pattern,
      mode,
      // Carried over, as the group route does. Every control on a pattern row
      // posts only the one thing it changes, and these used to be written back
      // as 5 and 180 -- so flipping measure-only undid a hand-tuned wait.
      grace_minutes: body.graceMinutes ?? prior?.grace_minutes ?? 5,
      window_minutes: prior?.window_minutes ?? 180,
      ...(audioOnly ? { audio_only: true } : {}),
      ...(measureOnly ? { measure_only: true } : {}),
      ...(minResolution ? { min_resolution: minResolution } : {}),
      ...(maxResolution ? { max_resolution: maxResolution } : {}),
      ...(filter?.includeGroups !== undefined ? { include_groups: filter.includeGroups } : {}),
      ...(filter?.excludeGroups !== undefined ? { exclude_groups: filter.excludeGroups } : {}),
    };
    // Carried over rather than reset: `require_live` has no control in this UI,
    // so an operator who turned it off did it by hand in the rules file, and
    // silently switching the gate back on the next time they touch the mode
    // dropdown is the failure mode the setting exists to avoid.
    const kept = existing >= 0 ? patterns[existing]?.require_live : undefined;
    if (kept !== undefined) entry.require_live = kept;
    if (existing >= 0) patterns[existing] = entry;
    else patterns.push(entry);
  }

  const proposed = { ...doc, group_patterns: patterns };
  if (preview) return rankingPreview(doc, proposed, { scope: { pattern } });
  writeRulesDoc(proposed);

  const snap = await snapshot();
  const test = compileGlob(pattern);
  const affected = userGroups(snap)
    .filter((g) => test.test(g.name))
    .map((g) => ({ id: g.id, name: g.name, channels: g.channels }));

  return NextResponse.json({ status: 'saved', pattern, mode, affected });
}

export async function DELETE(request: Request) {
  try {
    return await withRulesLock(() => deleteGroupPattern(request));
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}

async function deleteGroupPattern(request: Request, preview = false) {
  const pattern = new URL(request.url).searchParams.get('pattern') ?? '';
  const doc = preview ? rankingPreviewRules() : readRulesDoc();
  const patterns = (doc.group_patterns ?? []) as PatternRow[];
  const proposed = {
    ...doc,
    group_patterns: patterns.filter((p) => p.pattern.toLowerCase() !== pattern.toLowerCase()),
  };
  if (preview) return rankingPreview(doc, proposed, { scope: { pattern } });
  writeRulesDoc(proposed);
  return NextResponse.json({ status: 'removed' });
}
