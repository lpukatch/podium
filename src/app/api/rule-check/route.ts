import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { Eligibility } from '@/lib/eligibility';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { applyMatches, checkInputs, scoredChannelIds } from '@/lib/rule-check-inputs';
import { readProgrammeGuide } from '@/lib/server/programme-guide';
import { groupPatterns, policies, snapshot } from '@/lib/server/state';
import { resolveEnv } from '@/lib/settings';
import { Store } from '@/lib/store';
import { checkRules, type RuleInput } from '@/lib/teamarr';
import { TeamarrClient } from '@/lib/teamarr-client';
import { describeSkew, tryReadMatches } from '@/lib/teamarr-match';
import { previewTeamarrPenalties, teamarrPenaltyRestrictions } from '@/lib/teamarr-penalty-preview';

export const dynamic = 'force-dynamic';

/**
 * What the passes have found, and against which rules.
 *
 * The stored history is the half that survives a fixture: a live check can only
 * see channels whose streams still exist, and an event channel's do not outlast
 * the afternoon.
 */
export function GET() {
  let store: Store | null = null;
  try {
    store = new Store(loadConfig().dbPath);
    const stored = store.teamarrRules();
    const { history, latest } = store.ruleChecks();
    return NextResponse.json({
      rulesUploadedAt: stored?.uploadedAt ?? null,
      ruleCount: stored?.rules.length ?? 0,
      history,
      latest,
    });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  } finally {
    store?.close();
  }
}

/**
 * Score a Teamarr rule set against what Podium has measured.
 *
 * POST the file Teamarr's Export button produced -- a bare array or a
 * `{rules: [...]}` envelope, the same shape the quality-profile merge takes --
 * and get back, per channel, the stream those rules put first and the stream
 * the measurements say should be first.
 *
 * Probe-free: every verdict it reads is already cached. The submitted baseline
 * is saved for scheduled checks; the proposed penalties are response-only.
 */
export async function POST(request: Request) {
  let store: Store | null = null;
  try {
    // The bounded reader refuses arrays by default, but the Export file this
    // route promises is often a bare array -- allow it so the route's own
    // shape check below is what judges the body.
    const read = await readJson(request, undefined, { allowArray: true });
    if (!read.ok) {
      return NextResponse.json({ error: read.message }, { status: read.status });
    }
    const parsed = read.value as unknown;
    const container = parsed as { rules?: unknown };
    const raw = Array.isArray(parsed) ? parsed : container?.rules;
    if (!Array.isArray(raw)) {
      return NextResponse.json(
        { error: 'expected a rules array, or a {"rules": [...]} envelope' },
        { status: 400 },
      );
    }
    const rules = raw.filter(
      (rule): rule is RuleInput => Boolean(rule) && typeof rule === 'object',
    );

    const snap = await snapshot();
    const boot = loadConfig();
    store = new Store(boot.dbPath);
    // Stored settings on top of the environment: the Teamarr URL read below is
    // settable in the UI, and reading it from the environment alone meant a
    // check run against a URL entered there silently skipped the `epg_match`
    // and `stream_type` reads and reported itself approximate instead.
    const config = loadConfig(resolveEnv(process.env, store.settings()));
    // Shared with the Teamarr push, which scores two rule sets over this same
    // assembly -- see `checkInputs`. Two copies would compare two populations.
    const { channels, strategy } = checkInputs(snap, store);

    // `epg_match` and `stream_type` are Teamarr's own attach-time state. With a
    // URL configured they can be read and scored; without one the check runs
    // exactly as it always has, and says so through `approximate`. A rules file
    // posted here is often somebody else's, so this is also the case where the
    // two rule types are most likely to turn up.
    const url = config.PODIUM_TEAMARR_URL.trim();
    const client = url ? new TeamarrClient(url) : null;
    const [match, guide, restrictions] = await Promise.all([
      client ? tryReadMatches(client, scoredChannelIds(channels)) : null,
      readProgrammeGuide(config, { allowStale: false }),
      client
        ? Promise.all([client.orderingSettings(), client.hasNoScopedRules()])
            .then(([settings, noScopedRules]) =>
              teamarrPenaltyRestrictions(settings, noScopedRules),
            )
            .catch(() => null)
        : null,
    ]);
    if (match?.known) applyMatches(channels, match.index);

    const previewStore = store;
    const penaltyPreview = store.withReadSnapshot(() =>
      previewTeamarrPenalties({
        snap,
        store: previewStore,
        source: config.DISPATCHARR_URL,
        eligibility: new Eligibility(policies(), undefined, groupPatterns()),
        guide,
        channels,
        rules,
        match,
        restrictions,
        now: Date.now(),
      }),
    );
    const check = checkRules(channels, rules, strategy, { matchKnown: Boolean(match?.known) });
    // Scheduled checks use the supplied baseline, never the proposed penalties.
    store.saveTeamarrRules(rules);
    return NextResponse.json({
      ...check,
      penaltyPreview,
      coverage: match?.known ? match.coverage : undefined,
      skew: match?.known ? (describeSkew(match.coverage) ?? undefined) : undefined,
    });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  } finally {
    store?.close();
  }
}
