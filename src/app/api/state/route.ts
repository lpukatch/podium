import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { DISPATCHARR_SETUP } from '@/lib/dispatcharr-setup';
import { ALWAYS, assignmentIsRule, Eligibility, type GroupPolicy } from '@/lib/eligibility';
import { responseErrorText } from '@/lib/error-text';
import {
  channelCeilings,
  channelFloors,
  claims,
  config,
  groupPatterns,
  matcher,
  policies,
  snapshot,
  userGroups,
} from '@/lib/server/state';
import { NO_MARKS, type RefreshMarks, Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

/**
 * Everything the group-first view needs in one round trip: the user groups,
 * their policies, and per-channel rule/match counts.
 */
export async function GET(request: Request) {
  try {
    const refresh = new URL(request.url).searchParams.get('refresh') === '1';
    const snap = await snapshot(refresh);
    const m = matcher();
    const matched = await claims(snap);
    const policy = policies();
    const patterns = groupPatterns();
    const floors = channelFloors();
    const ceilings = channelCeilings();
    // Resolve through Eligibility so the UI shows exactly what the worker will
    // do, including policies that come from a name pattern rather than an id.
    const resolver = new Eligibility(policy, undefined, patterns);

    // Best-effort: a database this cannot open is a reason to draw the groups
    // without their re-check state, not a reason to fail the page that is the
    // only way to fix it.
    let marks: RefreshMarks = NO_MARKS;
    let pauses = new Map<number, number | null>();
    let store: Store | null = null;
    try {
      store = new Store(loadConfig().dbPath);
      marks = store.refreshMarks();
      pauses = store.channelPauses();
    } catch {
      // left as NO_MARKS
    } finally {
      store?.close();
    }

    const groups = userGroups(snap);
    const byGroup = new Map<number | null, typeof snap.channels>();
    for (const channel of snap.channels) {
      const bucket = byGroup.get(channel.groupId);
      if (bucket) bucket.push(channel);
      else byGroup.set(channel.groupId, [channel]);
    }

    const providerNames = Object.fromEntries(snap.providers.map((p) => [p.id, p.name]));
    const streamGroupIds = new Set(snap.streams.map((s) => s.groupId));

    const groupPayload = (group: { id: number | null; name: string }) => {
      const channels = byGroup.get(group.id) ?? [];
      const resolved = resolver.policyFor(group.id, group.id === null ? undefined : group.name);
      const mode: GroupPolicy['mode'] = resolved.mode ?? ALWAYS;
      // Anything a name rule decided for this group, not just its mode. A
      // pattern may now carry a floor while leaving the mode at `always`, and
      // reading only the mode would leave that group's settings looking local
      // and its menu snapping back to the pattern's answer with no explanation.
      const fromPattern =
        (group.id === null || !policy.has(group.id)) &&
        (resolved.mode !== ALWAYS ||
          Boolean(resolved.audioOnly) ||
          Boolean(resolved.measureOnly) ||
          resolved.minResolution != null ||
          resolved.maxResolution != null ||
          resolved.groupFilter?.includeGroups !== undefined ||
          resolved.groupFilter?.excludeGroups !== undefined);
      let ruled = 0;
      let matchedChannels = 0;
      let links = 0;

      const rows = channels.map((channel) => {
        const rule = m.rules.get(channel.id);
        // A rule-less channel in an `assigned` or after-kickoff group is ranked
        // off its own assignment by the worker, so showing it as "no rule, 0
        // matched" would describe the opposite of what happens to it.
        const assignmentOnly = !rule && assignmentIsRule(mode);
        const hits = matched.hitsByChannel.get(channel.id) ?? [];
        if (rule) ruled += 1;
        if (hits.length > 0) matchedChannels += 1;
        links += hits.length;
        return {
          id: channel.id,
          name: channel.name,
          tvgId: channel.tvgId,
          // Dispatcharr's own classification, not the group toggle: what the
          // row is *seen* as, so the dashboard can say why a channel probes
          // without video.
          radio: channel.isRadio === true,
          assigned: channel.streams.length,
          paused: pauses.has(channel.id),
          pausedUntil: pauses.get(channel.id) ?? null,
          matched: hits.length,
          aliases: rule?.aliases ?? [],
          contains: rule?.contains ?? [],
          exclude: rule?.exclude ?? [],
          providers: rule?.providers ? [...rule.providers] : null,
          groupFilter: rule?.groupFilter ?? null,
          aliasGroupFilters: rule?.aliasGroupFilters ?? {},
          aliasProviders: Object.fromEntries(
            Object.entries(rule?.aliasProviders ?? {}).map(([alias, ids]) => [alias, [...ids]]),
          ),
          aliasProviderGroupFilters: rule?.aliasProviderGroupFilters ?? {},
          containsGroupFilters: rule?.containsGroupFilters ?? {},
          // Surfaced, not hidden: a channel still carrying a legacy regex looks
          // unmanaged otherwise, and you cannot decide whether an alias has
          // replaced it without seeing what it actually says.
          patterns: (rule?.patterns ?? []).map((p) => p.regex.source),
          regexCount: rule?.patterns.length ?? 0,
          hasRule: Boolean(rule),
          assignmentOnly,
          // The channel's own floor as written: `null` takes the group's, and
          // `none` is an explicit opt-out of it.
          minResolution: floors.has(channel.id) ? (floors.get(channel.id) ?? 'none') : null,
          // The channel's own ceiling, same readings as the floor.
          maxResolution: ceilings.has(channel.id) ? (ceilings.get(channel.id) ?? 'none') : null,
        };
      });
      rows.sort((a, b) => a.name.localeCompare(b.name));

      return {
        id: group.id,
        name: group.name,
        mode,
        fromPattern,
        grace: resolved.graceMinutes,
        window: resolved.windowMinutes,
        audioOnly: resolved.audioOnly,
        measureOnly: resolved.measureOnly,
        minResolution: resolved.minResolution ?? null,
        maxResolution: resolved.maxResolution ?? null,
        preferredAudioLanguage: resolved.preferredAudioLanguage ?? null,
        groupFilter: resolved.groupFilter ?? {},
        channels: channels.length,
        ruled,
        matchedChannels,
        links,
        // When this group was last asked to re-check from scratch, if it still
        // is. The whole-catalogue mark is reported on its own below rather than
        // folded in here, so the UI can say which one is doing it -- cancelling
        // a group is not how you call off a catalogue-wide run.
        refreshQueuedAt: group.id === null ? null : (marks.byGroup.get(group.id) ?? null),
        rows,
      };
    };

    return NextResponse.json({
      groups: groups.map(groupPayload),
      ungrouped: groupPayload({ id: null, name: 'Ungrouped' }).rows,
      providers: snap.providers,
      providerGroups: snap.groups.filter((g) => streamGroupIds.has(g.id)),
      providerNames,
      patterns,
      streamCount: snap.streams.length,
      fetchedAt: snap.fetchedAt,
      refreshAllQueuedAt: marks.all,
    });
  } catch (error) {
    // "Cannot reach Dispatcharr" is the wrong thing to say to someone who has
    // simply not filled the credentials in yet, and it is the difference
    // between an outage and a first run. The client needs to tell them apart to
    // know whether to offer a retry or the settings form.
    const configured = config().hasCredentials;
    return NextResponse.json(
      {
        error: configured ? 'Cannot reach Dispatcharr' : DISPATCHARR_SETUP.error,
        detail: configured ? responseErrorText(error) : '',
        hint: configured
          ? 'Check Dispatcharr is up, and the port-forward if running locally.'
          : DISPATCHARR_SETUP.hint,
        needsSetup: !configured,
      },
      { status: configured ? 502 : 503 },
    );
  }
}
