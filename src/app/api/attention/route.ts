import { NextResponse } from 'next/server';
import {
  ATTENTION_KINDS,
  type AttentionChannel,
  type AttentionKind,
  attentionFindings,
} from '@/lib/attention';
import { describeContent, intentionalLoopKey } from '@/lib/content-display';
import { DispatcharrClient } from '@/lib/dispatcharr';
import {
  AFTER_EPG_START,
  channelIsAudioOnly,
  currentProgrammes,
  Eligibility,
  type EpgRow,
  nextProgrammeStarts,
  nextStartFor,
} from '@/lib/eligibility';
import { EpgCache } from '@/lib/epg-cache';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { resolveOrdering, withChannelRanking } from '@/lib/ordering';
import { reorderChannelKey } from '@/lib/reorder-history';
import { channelResolutionCeiling, channelResolutionFloor } from '@/lib/resolution';
import { isUsable } from '@/lib/scoring';
import {
  channelCeilings,
  channelFloors,
  claims,
  config,
  groupPatterns,
  ordering,
  policies,
  snapshot,
} from '@/lib/server/state';
import { SOAK_CONTENT_EXPIRY_MS } from '@/lib/soak-content';
import { eventContentContext } from '@/lib/soak-eligibility';
import { measuredSoakStalls } from '@/lib/soak-progress';
import { Store } from '@/lib/store';
import { verdictStatus } from '@/lib/variants';

export const dynamic = 'force-dynamic';

const epg = new EpgCache<EpgRow[]>();

async function guide() {
  const settings = config();
  const url = settings.DISPATCHARR_URL;
  const cached = epg.fresh(url, settings.PODIUM_EPG_TTL_MS);
  if (cached) return cached;
  try {
    const client = new DispatcharrClient(url, {
      apiKey: settings.DISPATCHARR_API_KEY,
      username: settings.DISPATCHARR_USERNAME,
      password: settings.DISPATCHARR_PASSWORD,
    });
    await client.login();
    const rows = (await client.epgWindow()) as unknown as EpgRow[];
    if (rows.length > 0) {
      epg.set(url, rows);
      return rows;
    }
  } catch {
    // Like the worker, use the last good guide after a failed refresh.
  }
  return epg.stale(url) ?? undefined;
}

function channelKey(channel: { id: number; uuid?: string }) {
  return reorderChannelKey(config().DISPATCHARR_URL, channel.uuid || `id:${channel.id}`);
}

export async function GET() {
  try {
    const [snap, rows] = await Promise.all([snapshot(), guide()]);
    const matched = await claims(snap);
    const now = new Date();
    const programmes = currentProgrammes(rows ?? [], now);
    const next = nextProgrammeStarts(rows ?? [], now);
    const eligibility = new Eligibility(policies(), undefined, groupPatterns());
    const names = new Map(snap.groups.map((group) => [group.id, group.name]));
    const byId = new Map(snap.streams.map((stream) => [stream.id, stream]));
    const assignedIds = [...new Set(snap.channels.flatMap((channel) => channel.streams))];
    const measuredIds = [...new Set([...assignedIds, ...matched.claimedIds])];
    const localContentOrdering = config().PODIUM_DEMOTE_CONTENT_FAULTS;
    const strategy = resolveOrdering(
      ordering(),
      new Map(snap.providers.map((provider) => [provider.id, provider.name])),
      config().PODIUM_MIN_BITRATE_KBPS,
    );
    const floors = channelFloors();
    const ceilings = channelCeilings();
    const store = new Store(config().dbPath);
    try {
      const verdicts = store.verdicts(measuredIds);
      const soaks = store.soakResults(assignedIds, byId, { includeLegacy: true });
      const holds = store.attentionHolds(now.getTime());
      const holdingScreens = store.recentHoldingScreens(now.getTime() - SOAK_CONTENT_EXPIRY_MS);
      const findings = snap.channels.flatMap((channel) => {
        if (channel.hidden_from_output) return [];
        const groupName = names.get(channel.groupId ?? -1);
        const policy = eligibility.policyFor(channel.groupId, groupName);
        if (policy.mode === 'never') return [];
        const gate = eligibility.allows(channel.groupId, channel.tvgId, programmes, now, groupName);
        const programme = programmes.get(channel.tvgId);
        const context =
          programme && (programme.isLive || policy.mode === AFTER_EPG_START)
            ? eventContentContext(programme)
            : null;
        const audioOnly = channelIsAudioOnly(policy, channel);
        const key = channelKey(channel);
        const { weights } = withChannelRanking(strategy, {
          minResolution: channelResolutionFloor(floors, channel.id, policy.minResolution),
          maxResolution: channelResolutionCeiling(ceilings, channel.id, policy.maxResolution),
        });
        const describe = (id: number): AttentionChannel['assigned'][number] => {
          const stream = byId.get(id);
          const provider = stream?.providerId;
          const shared = provider ? strategy.failover?.failureDomains[provider]?.toLowerCase() : '';
          const verdict = verdicts.get(id);
          const soak = soaks.get(id);
          const sampleContext = soak?.diagnostics?.contentContext;
          const contentSoak = (sampleContext ?? null) === context ? soak : undefined;
          return {
            id,
            name: stream?.name ?? `Stream #${id}`,
            domain: shared ? `upstream:${shared}` : provider ? `provider:${provider}` : undefined,
            status: !verdict
              ? 'unknown'
              : verdictStatus(verdict.result) !== 'live'
                ? 'down'
                : isUsable(verdict.result, weights, audioOnly)
                  ? 'usable'
                  : 'degraded',
            stalls: measuredSoakStalls(soak?.diagnostics?.progress),
            content: audioOnly
              ? undefined
              : describeContent(contentSoak, now.getTime(), holdingScreens.get(channel.id)?.get(id))
                  .findings,
            intentional: stream && holds.has(`${key}:${intentionalLoopKey(stream)}`),
          };
        };
        const assignedIds = new Set(channel.streams);
        const claimed = new Set((matched.hitsByChannel.get(channel.id) ?? []).map(([id]) => id));
        return attentionFindings({
          ...channel,
          held: !gate.allowed,
          epgGap: Boolean(rows && policy.mode === AFTER_EPG_START && gate.reason === 'no EPG data'),
          nextEventAt: nextStartFor(policy, next, channel.tvgId),
          assigned: channel.streams.map(describe),
          alternatives: (matched.hitsByChannel.get(channel.id) ?? [])
            .filter(([id]) => !assignedIds.has(id))
            .map(([id]) => describe(id)),
        }).map((finding) => {
          const hidden = finding.content?.intentional
            ? { until: null }
            : holds.get(`${key}:${finding.kind}`);
          return {
            ...finding,
            hidden,
            ...(localContentOrdering &&
            !policy.measureOnly &&
            !hidden &&
            finding.content?.confirmed &&
            claimed.has(finding.content.streamId) &&
            (rows || !channel.tvgId)
              ? { contentOrdering: true }
              : {}),
          };
        });
      });
      return NextResponse.json({ findings, guideUnavailable: !rows });
    } finally {
      store.close();
    }
  } catch (error) {
    return NextResponse.json(
      { error: 'Cannot read attention findings', detail: responseErrorText(error) },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  const parsed = await readJson<{
    channelId?: number;
    kind?: AttentionKind;
    streamId?: number;
    action?: 'snooze' | 'suppress' | 'restore' | 'exempt-loop' | 'remove-loop-exemption';
  }>(request);
  if (!parsed.ok) return NextResponse.json({ error: parsed.message }, { status: parsed.status });
  const { channelId, kind, action, streamId } = parsed.value ?? {};
  const exemption = action === 'exempt-loop' || action === 'remove-loop-exemption';
  if (
    !Number.isSafeInteger(channelId) ||
    typeof kind !== 'string' ||
    !Object.hasOwn(ATTENTION_KINDS, kind) ||
    (exemption
      ? kind !== 'loop' || !Number.isSafeInteger(streamId)
      : action !== 'snooze' && action !== 'suppress' && action !== 'restore')
  ) {
    return NextResponse.json({ error: 'Invalid attention action' }, { status: 400 });
  }
  try {
    const snap = await snapshot();
    const channel = snap.channels.find((candidate) => candidate.id === channelId);
    if (!channel) return NextResponse.json({ error: 'Unknown channel' }, { status: 404 });
    const stream = exemption
      ? snap.streams.find((candidate) => candidate.id === streamId)
      : undefined;
    if (exemption && (!stream || !channel.streams.includes(stream.id))) {
      return NextResponse.json({ error: 'Unknown assigned stream' }, { status: 404 });
    }
    let until: number | null | undefined = action === 'suppress' ? null : undefined;
    if (action === 'snooze') {
      const rows = await guide();
      const next = nextProgrammeStarts(rows ?? []);
      const names = new Map(snap.groups.map((group) => [group.id, group.name]));
      const eligibility = new Eligibility(policies(), undefined, groupPatterns());
      const policy = eligibility.policyFor(channel.groupId, names.get(channel.groupId ?? -1));
      until = nextStartFor(policy, next, channel.tvgId);
      if (until === undefined) {
        return NextResponse.json(
          { error: 'No next event in the programme guide' },
          { status: 409 },
        );
      }
    }
    const store = new Store(config().dbPath);
    try {
      store.updateAttentionHold(
        channelKey(channel),
        stream ? intentionalLoopKey(stream) : kind,
        action === 'exempt-loop' ? null : until,
      );
    } finally {
      store.close();
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json(
      { error: 'Cannot update attention finding', detail: responseErrorText(error) },
      { status: 500 },
    );
  }
}
