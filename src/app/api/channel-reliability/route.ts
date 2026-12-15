import { NextResponse } from 'next/server';
import type { ChannelReliabilityReport, PolicyState } from '@/lib/channel-reliability';
import { channelReliability } from '@/lib/classify-channel-reliability';
import { DispatcharrClient } from '@/lib/dispatcharr';
import {
  AFTER_EPG_START,
  assignmentIsRule,
  channelIsAudioOnly,
  currentProgrammes,
  Eligibility,
  type EpgRow,
  NEVER,
  nextProgrammeStarts,
} from '@/lib/eligibility';
import { EpgCache } from '@/lib/epg-cache';
import { resolveOrdering } from '@/lib/ordering';
import { channelResolutionCeiling, channelResolutionFloor } from '@/lib/resolution';
import {
  cachedCatalogue,
  channelCeilings,
  channelFloors,
  config,
  groupPatterns,
  matcher,
  ordering,
  policies,
} from '@/lib/server/state';
import { type CatalogueRow, Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

const epg = new EpgCache<EpgRow[]>();
const guideRequests = new Map<string, Promise<EpgRow[] | null>>();

async function refreshProgrammeGuide(cfg: ReturnType<typeof config>) {
  const url = cfg.DISPATCHARR_URL;
  try {
    const client = new DispatcharrClient(url, {
      apiKey: cfg.DISPATCHARR_API_KEY,
      username: cfg.DISPATCHARR_USERNAME,
      password: cfg.DISPATCHARR_PASSWORD,
    });
    await client.login();
    const rows = (await client.epgWindow()) as EpgRow[];
    // epgWindow can return an empty array when neither endpoint is readable.
    if (rows.length > 0) {
      epg.set(url, rows);
      return rows;
    }
  } catch {
    // Use the last good guide, as the worker does after a failed refresh.
  }
  return epg.stale(url);
}

function readProgrammeGuide(cfg: ReturnType<typeof config>) {
  if (!cfg.hasCredentials) return null;
  const url = cfg.DISPATCHARR_URL;
  const cached = epg.fresh(url, cfg.PODIUM_EPG_TTL_MS);
  if (cached) return cached;
  const pending = guideRequests.get(url);
  if (pending) return pending;
  const request = refreshProgrammeGuide(cfg).finally(() => guideRequests.delete(url));
  guideRequests.set(url, request);
  return request;
}

export async function GET() {
  let store: Store | null = null;
  try {
    const cfg = config();
    const snap = cachedCatalogue(cfg.cataloguePath);
    if (!snap) {
      return NextResponse.json(
        { error: 'Channel reliability will appear after Podium loads the channel list.' },
        { status: 503 },
      );
    }
    const eligibility = new Eligibility(policies(), undefined, groupPatterns());
    const rules = matcher().rules;
    const groupNames = new Map(snap.groups.map((g) => [g.id, g.name]));
    const channels = snap.channels.map((channel) => {
      const groupName = channel.groupId === null ? undefined : groupNames.get(channel.groupId);
      const policy = eligibility.policyFor(channel.groupId, groupName);
      const skipped =
        channel.hidden_from_output ||
        policy.mode === NEVER ||
        (!rules.has(channel.id) && !assignmentIsRule(policy.mode));
      return { channel, groupName, policy, skipped };
    });
    const scheduled = channels.some(
      ({ policy, skipped }) => !skipped && policy.mode === AFTER_EPG_START,
    );
    const guide = scheduled ? await readProgrammeGuide(cfg) : [];
    const now = new Date();
    const programmes = currentProgrammes(guide ?? [], now);
    const upcoming = nextProgrammeStarts(guide ?? [], now);
    const floors = channelFloors();
    const ceilings = channelCeilings();
    const weights = resolveOrdering(
      ordering(),
      new Map(snap.providers.map((provider) => [provider.id, provider.name])),
      cfg.PODIUM_MIN_BITRATE_KBPS,
    ).weights;
    const streamById = new Map(snap.streams.map((stream) => [stream.id, stream]));

    store = new Store(cfg.dbPath);
    const { rows, writtenAt } = store.catalogue();
    const assignments = new Map<number, CatalogueRow[]>();
    for (const row of rows) {
      const list = assignments.get(row.channelId);
      if (list) list.push(row);
      else assignments.set(row.channelId, [row]);
    }
    const ids = [
      ...new Set(
        channels.flatMap(({ channel, skipped }) =>
          skipped
            ? []
            : (assignments.get(channel.id)?.map(({ streamId }) => streamId) ?? channel.streams),
        ),
      ),
    ];
    const verdicts = store.verdicts(ids);
    const longChecks = store.soakResults(ids);

    const report: ChannelReliabilityReport = {
      catalogueFetchedAt: snap.fetchedAt,
      verdictCatalogueAt: writtenAt,
      freshnessMs: cfg.PODIUM_MAX_AGE_MS,
      longCheckMaxAgeMs: cfg.PODIUM_SOAK_MAX_AGE_MS,
      channels: channels.map(({ channel, groupName, policy, skipped }) => {
        let policyState: PolicyState | undefined;
        if (skipped) policyState = 'skipped';
        else if (policy.mode === AFTER_EPG_START) {
          if (!guide) policyState = 'schedule-unavailable';
          else {
            const access = eligibility.allows(
              channel.groupId,
              channel.tvgId,
              programmes,
              now,
              groupName,
              upcoming,
            );
            if (!access.allowed) {
              policyState =
                access.reason === 'no EPG data' && access.eligibleAt === undefined
                  ? 'missing-epg'
                  : 'waiting';
            }
          }
        }
        const assigned =
          assignments.get(channel.id)?.map(({ streamId }) => streamId) ?? channel.streams;
        const feeds = [...new Set(assigned)].map((id) => {
          const stream = streamById.get(id);
          return {
            provider: stream?.providerId,
            verdict: stream && !stream.is_stale ? verdicts.get(id) : undefined,
            longCheckAt: stream && !stream.is_stale ? longChecks.get(id)?.completedAt : undefined,
          };
        });
        return channelReliability(
          channel.id,
          feeds,
          {
            ...weights,
            minResolution: channelResolutionFloor(floors, channel.id, policy.minResolution),
            maxResolution: channelResolutionCeiling(ceilings, channel.id, policy.maxResolution),
          },
          channelIsAudioOnly(policy, channel),
          now.getTime() - cfg.PODIUM_MAX_AGE_MS,
          now.getTime() - cfg.PODIUM_SOAK_MAX_AGE_MS,
          policyState,
        );
      }),
    };
    return NextResponse.json(report);
  } catch {
    return NextResponse.json(
      { error: 'Cached channel reliability is unavailable.' },
      { status: 503 },
    );
  } finally {
    store?.close();
  }
}
