import { NextResponse } from 'next/server';
import { requireCredentials } from '@/lib/config';
import {
  type ConsensusReport,
  checkStreamConsensus,
  describeConsensus,
  FEED_ALIGNMENT,
  FEED_SAMPLE_SECONDS,
  FEED_SAMPLE_TIMEOUT_MS,
} from '@/lib/consensus';
import { contentOrderPolicy, readContentOrderInputs } from '@/lib/content-order';
import { publishProbeStats } from '@/lib/content-publication';
import { DispatcharrClient } from '@/lib/dispatcharr';
import {
  assignmentIsRule,
  channelIsAudioOnly,
  currentProgrammes,
  describeVerdict,
  Eligibility,
} from '@/lib/eligibility';
import { errorText, responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { Mutex } from '@/lib/mutex';
import { resolveOrdering, withChannelRanking } from '@/lib/ordering';
import { primaryPolicyKey, primaryRulesKey } from '@/lib/primary-policy';
import { planPrimary } from '@/lib/primary-retention';
import { isInterlaced, type ProbeResult, probe } from '@/lib/probe';
import { activityOptions, probeProxyBase, probeUserAgent } from '@/lib/probe-routing';
import { diversifyBackups } from '@/lib/provider-failover';
import { reorderChannelKey } from '@/lib/reorder-history';
import { channelResolutionCeiling, channelResolutionFloor } from '@/lib/resolution';
import {
  assignedCandidates,
  composeOrder,
  deadRemovalPlan,
  dropDeadStreams,
  protectedFromRemoval,
  prunedByProvider,
  rankAssignment,
  splitAssigned,
  statsPayload,
} from '@/lib/runner';
import { laneKey, type ProbeJob, runLanes } from '@/lib/scheduler';
import { explainRanking, frameRate, type RankEntry } from '@/lib/scoring';
import {
  channelCeilings,
  channelFloors,
  groupPatterns,
  index,
  matcher,
  ordering,
  policies,
  config as serverConfig,
  snapshot,
} from '@/lib/server/state';
import {
  channelStability,
  describeStability,
  type StabilityRecord,
  TOLERATED_DROPS_PER_HOUR,
} from '@/lib/stability';
import { Store } from '@/lib/store';
import {
  buildVariants,
  checkLaneLimits,
  drawVariant,
  POOLED_VARIANT,
  type ProviderLogin,
  pickBestVariant,
  probeTargetUrl,
  providerLogins,
  type VariantVerdict,
} from '@/lib/variants';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// One on-demand probe at a time: two concurrent checks would each take a
// provider's spare slots and between them overshoot its max_streams, stealing a
// slot from a viewer. The instance is module-level, so it persists across
// requests in the single server process -- the same assumption the worker lock
// makes.
const onDemand = new Mutex();

/**
 * Probe one channel's streams right now and report the ordering it implies.
 *
 * This is the A/B tool: it never writes. It returns the order Dispatcharr
 * currently has alongside the order these probe results imply, so the two can
 * be compared directly against whatever put the current order there.
 *
 * Concurrency is deliberately conservative. The background worker may be
 * probing the same providers, and the two processes cannot see each other's
 * in-flight slots -- so when the worker is active this takes one slot per
 * provider rather than the provider's full limit. Overshooting would take
 * connections away from an actual viewer.
 *
 * A module-level mutex also serialises concurrent checks, so two on-demand
 * probes never stack their slots on top of each other.
 */
export async function POST(request: Request, context: { params: Promise<{ channelId: string }> }) {
  const { channelId } = await context.params;
  const id = Number(channelId);
  if (!Number.isInteger(id)) {
    return NextResponse.json({ error: 'bad channel id' }, { status: 400 });
  }

  let store: Store | null = null;
  const statsWrites: Promise<void>[] = [];
  try {
    const url = new URL(request.url);
    let force = url.searchParams.get('force') === 'true';
    let runConsensus = url.searchParams.get('consensus') === 'true';
    if (request.headers.get('content-type')?.includes('application/json')) {
      const parsed = await readJson<{ force?: boolean; consensus?: boolean }>(request);
      if (!parsed.ok && parsed.status === 413) {
        return NextResponse.json({ error: parsed.message }, { status: parsed.status });
      }
      const body = (parsed.ok ? parsed.value : {}) as { force?: boolean; consensus?: boolean };
      if (body.force) force = true;
      if (body.consensus) runConsensus = true;
    }

    const config = serverConfig();
    // Every settable knob here -- dry run, write stats, analyze seconds -- can
    // come from the settings table, so this must not read the environment alone.
    requireCredentials(config);
    const snap = await snapshot();
    const m = matcher();
    const idx = await index();

    // `current` must be live, not the 5-minute snapshot: this endpoint exists to
    // compare what Dispatcharr has now against what these probes imply, and a
    // reorder in the last five minutes would otherwise make the diff and the
    // `identical` flag quietly wrong. One client serves the live read and the
    // best-effort stats publish below.
    const client = new DispatcharrClient(config.DISPATCHARR_URL, {
      apiKey: config.DISPATCHARR_API_KEY,
      username: config.DISPATCHARR_USERNAME,
      password: config.DISPATCHARR_PASSWORD,
    });
    await client.login();
    const channel = await client.channel(id);
    if (!channel) return NextResponse.json({ error: 'unknown channel' }, { status: 404 });

    // Group Eligibility Check (Finding 03)
    const groupName =
      channel.groupId !== null
        ? snap.groups.find((g) => g.id === channel.groupId)?.name
        : undefined;
    const elig = new Eligibility(policies(), undefined, groupPatterns());
    const groupPolicy = elig.policyFor(channel.groupId, groupName);
    // Same answer the pass resolves: the group toggle, or Dispatcharr's own
    // radio classification of this channel. This endpoint previews what the
    // worker would do, so it cannot disagree with the worker about it.
    const audioOnly = channelIsAudioOnly(groupPolicy, channel);
    const epgRows = (await client.epgWindow().catch(() => [])) as never[];
    const programmes = currentProgrammes(epgRows);
    const verdict = elig.allows(channel.groupId, channel.tvgId, programmes, new Date(), groupName);

    const streamById = new Map(snap.streams.map((s) => [s.id, s]));
    const rule = m.rules.get(id);
    // The worker probes a rule-less channel in an `assigned` or
    // `after_epg_start` group off its own assignment (see
    // `assignedCandidates`), so this has to as well -- the endpoint exists to
    // preview what the worker would do, and refusing here would say "no rule"
    // about a channel the worker is actively ranking.
    const assignmentOnly = !rule && assignmentIsRule(groupPolicy.mode);
    if (!rule && !assignmentOnly) {
      return NextResponse.json({ error: 'channel has no rule yet' }, { status: 400 });
    }

    const hits = rule
      ? m.match(rule, idx, groupPolicy.groupFilter)
      : assignedCandidates(
          channel,
          streamById,
          idx.excludedGroups,
          idx.groupNames,
          groupPolicy.groupFilter,
        );
    if (hits.length === 0) {
      return NextResponse.json(
        {
          error: rule
            ? 'rule matches no streams'
            : 'channel has no streams assigned to rank; its group policy ranks what the channel already carries, and it carries nothing',
        },
        { status: 400 },
      );
    }

    store = new Store(config.dbPath);

    const current = channel.streams ?? [];
    const profileUserAgents =
      config.PODIUM_DIRECT_PROFILE_USER_AGENT && !config.PODIUM_PROBE_VIA_DISPATCHARR
        ? await client.streamProfileUserAgents().catch(() => new Map<number, string>())
        : new Map<number, string>();

    if (!verdict.allowed && !force) {
      const removeUnmatched = config.PODIUM_REMOVE_UNMATCHED;
      const workerOrder = composeOrder([], current, removeUnmatched);
      return NextResponse.json({
        channelId: id,
        channelName: channel.name,
        probed: 0,
        dead: 0,
        workerBusy: false,
        allowed: false,
        heldBack: describeVerdict(verdict),
        identical:
          workerOrder.length === current.length && workerOrder.every((s, i) => s === current[i]),
        current,
        proposed: [],
        kept: current,
        workerOrder,
        pruned: [],
        // No rows were ranked, so there is nothing for these to explain -- but
        // they are the floors the ranking would have used, not a second opinion
        // read out of the environment beside it.
        minBitrateKbps: resolveOrdering(ordering(), new Map(), config.PODIUM_MIN_BITRATE_KBPS)
          .weights.minBitrateKbps,
        minResolution:
          channelResolutionFloor(channelFloors(), id, groupPolicy.minResolution) ?? null,
        maxResolution:
          channelResolutionCeiling(channelCeilings(), id, groupPolicy.maxResolution) ?? null,
        preferredAudioLanguage: groupPolicy.preferredAudioLanguage ?? null,
        rows: [],
        unclaimed: [],
        unprobed: [],
      });
    }

    // Worker Busy & Staleness Guard (Finding 04)
    const progress = store.getProgress();
    const isStale = progress.updatedAt
      ? Date.now() - new Date(progress.updatedAt).getTime() > 300_000
      : true;
    const workerBusy = !isStale && progress.phase === 'probing';

    const providerNames = new Map(snap.providers.map((p) => [p.id, p.name]));
    // Same strategy the worker resolves, so the preview matches what it writes --
    // down to this channel's own resolution floor and ceiling.
    const strategy = withChannelRanking(
      resolveOrdering(ordering(), providerNames, config.PODIUM_MIN_BITRATE_KBPS),
      {
        minResolution: channelResolutionFloor(channelFloors(), id, groupPolicy.minResolution),
        maxResolution: channelResolutionCeiling(channelCeilings(), id, groupPolicy.maxResolution),
        preferredAudioLanguage: groupPolicy.preferredAudioLanguage,
      },
    );

    // The courtesy reserve, on the same rule the worker uses (Pacer.laneLimits):
    // hold a slot back for a human only when a human is actually watching, since
    // reserving while idle permanently starves any provider whose max_streams is
    // 1. Taking the full limit unconditionally -- which is what "worker busy or
    // not" alone amounts to -- means an on-demand check can take the last slot
    // out from under a viewer, which is the thing this endpoint is careful about
    // everywhere else.
    const uuidMap = new Map<string, number>(
      snap.channels.filter((c) => c.uuid).map((c) => [c.uuid as string, c.id]),
    );
    // Fail closed, as the worker does: unknown means assume somebody is there.
    const sessions = await client
      .activeSessions(uuidMap, activityOptions(config))
      .catch(() => null);
    const watching = sessions === null || sessions.length > 0;
    const loginsByProvider = new Map(snap.providers.map((p) => [p.id, providerLogins(p)]));
    const serverGroupOf = new Map(
      snap.providers.flatMap((provider) =>
        provider.serverGroupId === undefined ? [] : [[provider.id, provider.serverGroupId]],
      ),
    );
    const providerOfProfile = new Map<number, number>();
    const loginByProfile = new Map<number, { providerId: number; login: ProviderLogin }>();
    for (const [providerId, logins] of loginsByProvider) {
      for (const login of logins) {
        if (login.dispatcharrProfileId !== null) {
          providerOfProfile.set(login.dispatcharrProfileId, providerId);
          loginByProfile.set(login.dispatcharrProfileId, { providerId, login });
        }
      }
    }
    // The reserve is for the account somebody is on, not every account: one
    // viewer must not close a single-connection provider nobody is using. A
    // session that names no login we know could be on any of them, so then
    // every provider keeps it.
    const watchedProviders = sessions?.every(
      (s) => s.profileId !== null && providerOfProfile.has(s.profileId),
    )
      ? new Set(sessions.map((s) => providerOfProfile.get(s.profileId as number) as number))
      : null;
    const reserveFor = (providerId: number) =>
      !watching
        ? 0
        : watchedProviders === null || watchedProviders.has(providerId)
          ? config.PODIUM_MIN_FREE_SLOTS
          : 0;

    // Per-login lane limits, from the same reading of the account the worker
    // uses (see `checkLaneLimits`): live viewers charged to the lane
    // Dispatcharr named them on -- so a viewer occupying one of a two-login
    // account's connections leaves the other checkable -- the courtesy
    // reserve once per provider, and the pass's own in-flight probes charged
    // to the lanes it actually holds (the runner publishes them in the
    // progress row on every probe it starts and finishes), so a lane the pass
    // is working is not offered to this check at its paper cap. While a pass
    // is probing, one slot of surplus is still yielded to it: the holds are a
    // snapshot, and the pass will start more probes between this read and the
    // check finishing its draw. The old arithmetic took that yield per lane,
    // which closed every capped lane on a multi-login account for as long as
    // a pass ran.
    const viewersByLane = new Map<string, number>();
    for (const session of sessions ?? []) {
      if (session.profileId === null) continue;
      const lane = loginByProfile.get(session.profileId);
      if (!lane) continue;
      const key = laneKey(lane.providerId, lane.login.id);
      viewersByLane.set(key, (viewersByLane.get(key) ?? 0) + 1);
    }
    // Holds only describe a pass that is probing; on any other row they are
    // the tail of a finished pass, and reading them would charge lanes that
    // are free again.
    const holdsByLane = workerBusy
      ? new Map<string, number>(Object.entries(progress.laneHolds ?? {}))
      : new Map<string, number>();
    const maxCheckStreams = 50;
    const boundedHits = hits.slice(0, maxCheckStreams);
    const truncated = hits.length > boundedHits.length;
    const eligibleProviders = new Set(
      boundedHits.flatMap(([streamId]) => {
        const stream = streamById.get(streamId);
        return stream ? [stream.providerId] : [];
      }),
    );
    const limits = checkLaneLimits(
      loginsByProvider,
      viewersByLane,
      reserveFor,
      holdsByLane,
      workerBusy,
      {
        groupOf: serverGroupOf,
        eligibleProviders,
        // A pass can move between lanes in the group after the holds snapshot.
        block:
          (!isStale &&
            (workerBusy ||
              progress.phase === 'soaking' ||
              progress.phase === 'planning' ||
              progress.phase === 'fetching')) ||
          watchedProviders === null,
      },
    );

    const jobs: ProbeJob[] = [];

    const drawSeq = new Map<number, number>();
    for (const [streamId, stepOrder] of boundedHits) {
      const stream = streamById.get(streamId);
      if (!stream) continue;
      // One login draws each stream, weighted by the free connections each has
      // left -- the same pool the worker uses, so a check of a 40-stream
      // channel on a two-login account runs five wide instead of probing
      // twenty streams twice. A stream whose drawn lane has no room is simply
      // unprobed, feeding `unprobed` below exactly as a capacity-skipped
      // stream always did.
      const logins = loginsByProvider.get(stream.providerId);
      const menu = logins
        ? buildVariants(stream.url, logins)
        : [{ variantId: POOLED_VARIANT, profileId: 0, url: stream.url }];
      const seq = drawSeq.get(stream.providerId) ?? 0;
      drawSeq.set(stream.providerId, seq + 1);
      const variant = drawVariant(menu, stream.providerId, limits, seq);
      if ((limits.get(laneKey(stream.providerId, variant.profileId)) ?? 0) <= 0) continue;
      jobs.push({
        streamId,
        channelId: id,
        url: probeTargetUrl(variant, stream.streamHash, probeProxyBase(config)),
        providerId: stream.providerId,
        profileId: variant.profileId,
        userAgent:
          stream.streamProfileId === null || stream.streamProfileId === undefined
            ? undefined
            : profileUserAgents.get(stream.streamProfileId),
        stepOrder,
      });
    }

    if (jobs.length === 0 && boundedHits.length > 0) {
      return NextResponse.json(
        {
          error: watching
            ? 'Someone is watching and no provider has a spare slot; try again once the stream ends'
            : 'No spare provider capacity to probe these streams while the worker is probing',
        },
        { status: 503 },
      );
    }

    // Per stream, the verdict its drawn login returned -- one apiece under
    // pooling. Kept as a list, and folded through `pickBestVariant` below, so
    // a cache still holding per-login rows from before the pool combines
    // correctly instead of reporting an arbitrary one of them.
    const variantResults = new Map<number, VariantVerdict[]>();
    const probeOptions = {
      limits,
      // The same machine-level cap the worker probes under. Lane limits bound
      // what the account allows; this bounds what the container does -- each
      // probe in flight is an ffprobe and an ffmpeg decoding video, and
      // without it a many-provider channel could fan this check out to its
      // 50-stream bound in one go.
      maxConcurrent: config.PODIUM_MAX_CONCURRENT_PROBES,
      probe: async (job: ProbeJob) => {
        const result = await probe(job.url, {
          timeoutMs: config.PODIUM_PROBE_TIMEOUT_MS,
          analyzeSeconds: config.PODIUM_ANALYZE_SECONDS,
          userAgent: probeUserAgent(config, job.userAgent),
          measureBitrate: config.PODIUM_MEASURE_BITRATE,
          measureSeconds: config.PODIUM_MEASURE_SECONDS,
          detectBlack: config.PODIUM_DETECT_BLACK,
          blackRatio: config.PODIUM_BLACK_RATIO,
          audioOnly,
          // Debug context for failed checks, same as the worker's "probe
          // stderr" line. console is the route's only logger, and the stored
          // verdict keeps the last line alone either way.
          onStderrTail: config.PODIUM_DEBUG
            ? (tail) =>
                console.log(
                  `${new Date().toISOString()} channel ${id} (${channel.name}): check stderr: ${tail}`,
                )
            : undefined,
        });
        // Do not pollute shared cache if channel is held back by group policy
        if (verdict.allowed) {
          const stream = streamById.get(job.streamId);
          if (stream?.streamHash) {
            // Keyed on the stream, not the login that drew it -- see
            // `StreamVariant`, and the worker's matching write.
            store?.put(job.streamId, stream.streamHash, result, POOLED_VARIANT, audioOnly);
          }
        }
        const list = variantResults.get(job.streamId) ?? [];
        list.push({ variantId: POOLED_VARIANT, result });
        variantResults.set(job.streamId, list);
        return result;
      },
      onChannelComplete: async () => {},
    };
    // Hold the only on-demand slot for the whole probe so a second concurrent
    // check waits rather than stacking provider slots on top of this one.
    await onDemand.run(() => runLanes<ProbeResult>(jobs, probeOptions));

    // What the ledger has on these streams, read once -- before the publish
    // loop, so the stats written to Dispatcharr carry the same view of it the
    // ranking below scores against. The panel is where an operator goes to ask
    // why a stream sank, so a demotion this term caused has to be legible on
    // the row that moved -- a score that dropped for reasons the table does
    // not show is worse than no term at all.
    let stability = new Map<number, StabilityRecord>();
    try {
      stability = store.stabilityRecords();
    } catch {
      // As the runner does: an unreadable ledger ranks as no evidence rather
      // than failing the check.
    }

    const results = new Map<number, ProbeResult>();
    for (const [streamId, verdicts] of variantResults) {
      const best = pickBestVariant(verdicts, strategy.weights, audioOnly);
      if (!best) continue;
      results.set(streamId, best);
      // Published once per stream from the combined verdict, after the run --
      // per-probe publishing would have each login's stats overwrite the last,
      // and leave an arbitrary login's numbers standing.
      if (config.PODIUM_WRITE_STATS && !config.PODIUM_DRY_RUN) {
        statsWrites.push(
          publishProbeStats(
            client,
            store,
            config.DISPATCHARR_URL,
            streamId,
            streamById.get(streamId)?.streamHash,
            statsPayload(best, strategy.weights, stability.get(streamId)),
          ).catch(() => {}),
        );
      }
    }

    const jobMeta = new Map(jobs.map((job) => [job.streamId, job]));
    const entries: RankEntry[] = [...results.entries()]
      .map(([streamId, result]) => {
        const job = jobMeta.get(streamId);
        if (!job) return null;
        // Spread rather than assigned: the key must be absent, not present and
        // undefined, or the `satisfies` below reads it as a required field.
        const record = stability.get(streamId);
        return {
          streamId,
          stepOrder: job.stepOrder,
          providerId: job.providerId,
          result,
          ...(record ? { stability: record } : {}),
        } satisfies RankEntry;
      })
      .filter((entry): entry is RankEntry => entry !== null);
    const ranking = explainRanking(entries, strategy, audioOnly);
    const ranked = ranking.candidates.map((candidate) => candidate.streamId);
    const candidateById = new Map(
      ranking.candidates.map((candidate) => [candidate.streamId, candidate]),
    );
    const blocked = runConsensus || config.PODIUM_AUTO_ASSIGN ? store.assignBlocks(id) : undefined;

    let consensusReport: ConsensusReport | undefined;
    const outlierSet = new Set<number>();
    const outlierReasonMap = new Map<number, string>();
    const consensusMatchSet = new Set<number>();

    if (runConsensus) {
      const topCandidates = ranked
        .filter((sId) => !blocked?.has(sId) || current.includes(sId))
        .map((sId) => {
          const res = results.get(sId);
          const job = jobMeta.get(sId);
          const s = streamById.get(sId);
          if (!res?.alive || !job?.url) return null;
          return {
            id: sId,
            url: job.url,
            name: s?.name,
            userAgent: job.userAgent,
            providerId: job.providerId,
            profileId: job.profileId,
          };
        })
        .filter((c): c is NonNullable<typeof c> => c !== null)
        .slice(0, 4);

      // Consensus is a comparison, and fewer than two alive feeds have nothing
      // to compare against. Sampling the one feed anyway would spend a minute
      // of extraction to report an inconclusive the operator could have been
      // told for free, so the work is skipped outright and the report stays
      // absent from the response.
      if (topCandidates.length >= 2) {
        try {
          // Consensus opens provider connections too, so it takes the same
          // single on-demand slot as the probe phase: without the mutex a
          // second check's probes would start while this one samples, and the
          // two would stack slots on a provider exactly the way the mutex
          // exists to prevent. The captures also go through the same lane
          // limits the probe phase just computed, so a provider's spare
          // connections bound this phase as they bounded that one -- which
          // matters more here, since a capture holds its connection for a
          // minute. Every candidate is sampled at once: the comparison needs
          // the captures to overlap in time, and two at a time would leave
          // feeds three and four with no audio in common with one and two.
          consensusReport = await onDemand.run(() =>
            checkStreamConsensus(topCandidates, {
              sampleSeconds: FEED_SAMPLE_SECONDS,
              timeoutMs: FEED_SAMPLE_TIMEOUT_MS,
              maxConcurrent: topCandidates.length,
              userAgent: probeUserAgent(config),
              limits,
              alignment: FEED_ALIGNMENT,
            }),
          );
          for (const outlier of consensusReport.outliers) {
            outlierSet.add(outlier.streamId);
            outlierReasonMap.set(outlier.streamId, outlier.reason);
          }
          // A cluster exists whenever a majority agreed among the feeds that
          // could be sampled, but when a feed failed to extract the report's
          // status is `inconclusive` -- the agreement was not checked against
          // everything. Badging the cluster green while the response also
          // carries the inconclusive note ("agreement ... does not verify
          // those feeds") hands the operator two opposite answers to the same
          // question, so the badge is earned only by a verdict. `partial` is
          // one: it verifies exactly the cluster and the panel says so
          // outright, so the badge and the pill tell one story.
          if (
            consensusReport.status === 'confirmed' ||
            consensusReport.status === 'divergent' ||
            consensusReport.status === 'partial'
          ) {
            for (const cId of consensusReport.consensusCluster) {
              consensusMatchSet.add(cId);
            }
          }
        } catch (error) {
          // Consensus error is non-fatal: probe report proceeds. Swallowed
          // silently before, which made a broken run indistinguishable from a
          // skipped one.
          console.warn(
            `${new Date().toISOString()} channel ${id} (${channel.name}): audio consensus failed -- ${errorText(error)}`,
          );
        }
      }

      if (consensusReport) {
        // Nothing in the worker runs consensus, so absent a line here the
        // container logs carry no trace of it at all.
        console.log(
          `${new Date().toISOString()} channel ${id} (${channel.name}): audio consensus ${describeConsensus(consensusReport)}`,
        );
      }
    }

    // Whether the rule claims a stream is a question about the rule, so it is
    // answered from `hits` -- everything the rule matched -- and not from what
    // this check managed to probe. Those are different sets, and reading the
    // second as the first is how a stream ends up reported as unclaimed for
    // reasons that have nothing to do with the rule: its provider had no spare
    // slot (`limits`, above -- a provider with max_streams 1 has none at all
    // once a viewer is reserved for), or it fell past `maxCheckStreams`.
    const claimed = new Set(hits.map(([streamId]) => streamId));
    const { unclaimed: unclaimedIds, unprobed: unprobedIds } = splitAssigned(
      current,
      claimed,
      new Set(results.keys()),
    );
    // A claimed stream with no verdict takes the drop off the table entirely --
    // the same bargain the worker strikes when it refuses to reorder a channel
    // it has not got a verdict for every stream on.
    const removeUnmatched = config.PODIUM_REMOVE_UNMATCHED && unprobedIds.length === 0;
    const assign = config.PODIUM_AUTO_ASSIGN
      ? rankAssignment(config, entries, strategy, audioOnly, blocked ?? new Set())
      : undefined;
    // Read, never advanced: previewing a channel must not start anybody's
    // grace period. See `Store.unmatchedSince`.
    const graceMs = Math.max(0, config.PODIUM_REMOVE_UNMATCHED_AFTER_MS);
    const heldFromWorker = removeUnmatched
      ? protectedFromRemoval(
          current,
          ranked,
          streamById,
          store.unmatchedSince(id),
          Date.now(),
          graceMs,
        )
      : new Set<number>();
    // The worker's other removal rule, mirrored so this preview says what a
    // pass would actually write. Read-only, like the grace period above:
    // looking at a channel neither advances a streak nor excuses one. The
    // verdicts this check just wrote are already in the cache, so a stream this
    // probe found dead for the Nth time counts here exactly as it will there.
    //
    // The one thing this cannot mirror is *when*: the worker judges an outage
    // from the whole cache as it stood when its pass began, and a check run
    // between passes sees a cache the worker has not read yet. The streaks are
    // exact either way -- they are read here, now, for this channel's streams,
    // which is what the worker does too.
    const deadRemoval =
      config.PODIUM_REMOVE_DEAD_AFTER_CHECKS > 0
        ? deadRemovalPlan(
            config.PODIUM_REMOVE_DEAD_AFTER_CHECKS,
            store.deadStreams(),
            streamById,
            store.probedStreamIds(),
          )
        : undefined;
    const workerComposed = composeOrder(ranked, current, removeUnmatched, assign, heldFromWorker);
    const workerDropped = dropDeadStreams(
      workerComposed,
      streamById,
      deadRemoval,
      deadRemoval ? store.deadStreaks(workerComposed) : new Map(),
    ).order;
    const retention = strategy.primaryRetention?.enabled;
    const previousPrimary = retention ? store.primaryState(id) : null;
    const policyKey = retention
      ? primaryPolicyKey(primaryRulesKey(config, m, channel, groupPolicy), strategy, audioOnly)
      : '';
    const existingOrder = store.latestReorderForChannel(
      id,
      reorderChannelKey(config.DISPATCHARR_URL, channel.uuid),
    );
    let content: ReturnType<typeof contentOrderPolicy> | undefined;
    if (
      verdict.allowed &&
      (config.PODIUM_DEMOTE_CONTENT_FAULTS || existingOrder?.cause?.kind === 'content')
    ) {
      const live = await client.channel(id).catch(() => null);
      if (
        live &&
        live.uuid === channel.uuid &&
        live.groupId === channel.groupId &&
        live.tvgId === channel.tvgId &&
        live.streams.length === current.length &&
        live.streams.every((streamId, i) => streamId === current[i])
      ) {
        const inputs = await readContentOrderInputs(client, live, streamById, new Set(ranked));
        content = contentOrderPolicy({
          ...inputs,
          source: config.DISPATCHARR_URL,
          channel: live,
          eligibility: new Eligibility(policies(), undefined, groupPatterns()),
          groupName,
          store,
          enabled:
            serverConfig().PODIUM_DEMOTE_CONTENT_FAULTS &&
            !truncated &&
            unprobedIds.length === 0 &&
            live.streams.every(
              (streamId) => !candidateById.has(streamId) || inputs.identities.has(streamId),
            ),
          now: Date.now(),
        });
      }
    }
    const primaryFor = (order: number[]) =>
      planPrimary(
        order,
        content?.baseline ?? current,
        ranking,
        strategy,
        entries,
        policyKey,
        previousPrimary,
      );
    const workerPrimary = primaryFor(workerDropped);
    const workerContent = content?.apply(workerPrimary.order, ranking);
    const workerFailover = diversifyBackups(
      workerContent?.order ?? workerPrimary.order,
      ranking,
      strategy,
      audioOnly,
    );
    const workerOrder = workerFailover.order;
    // What the worker composition pruned, so the panel can hand it to the
    // apply: the apply restores the tail of everything its order leaves out,
    // and without this list it cannot tell a prune from a stream somebody
    // added since the check, so it would restore both.
    const pruned = prunedByProvider(current, workerOrder, ranked, assign?.eligible);
    const keptBase = primaryFor(composeOrder(ranked, current, false, assign)).order;
    const kept = diversifyBackups(
      content?.apply(keptBase, ranking).order ?? keptBase,
      ranking,
      strategy,
      audioOnly,
    ).order;
    // What the panel's drop tick asks for, composed here rather than left to
    // the apply. `proposed` below is the raw ranking -- every stream the rule
    // claims, dead ones included, because the table has to show them to explain
    // why they sank. Sending that as an order would assign the lot, cap and
    // block list and all, so the drop gets its own composition: the same one
    // the worker makes when remove-unmatched is on.
    //
    // The grace period deliberately does not apply here: ticking the box is a
    // person's instruction about this channel, not a pass acting on its own,
    // and making them wait a day for it would be answering a question nobody
    // asked. Streams the catalogue cannot rank are still held back, because
    // "this provider is down right now" is not a reason anyone ticked it.
    const dropComposed = composeOrder(
      ranked,
      current,
      true,
      assign,
      protectedFromRemoval(current, ranked, streamById, new Map(), Date.now(), 0),
    );
    const dropPrimary = primaryFor(dropComposed);
    const dropContent = content?.apply(dropPrimary.order, ranking);
    const dropFailover = diversifyBackups(
      dropContent?.order ?? dropPrimary.order,
      ranking,
      strategy,
      audioOnly,
    );
    const dropOrder = dropFailover.order;
    const proposed = ranked;

    const describe = (streamId: number) => {
      const stream = streamById.get(streamId);
      const result = results.get(streamId);
      const candidate = candidateById.get(streamId);
      return {
        id: streamId,
        name: stream?.name ?? String(streamId),
        provider: providerNames.get(stream?.providerId ?? -1) ?? '?',
        alive: result?.alive ?? null,
        width: result?.width ?? 0,
        height: result?.height ?? 0,
        // The rate the ranking actually used, not ffprobe's raw reading -- this
        // panel is where somebody goes to find out why a stream sank, so
        // showing it 50 while scoring it 25 answers that question wrongly.
        // `reportedFps` keeps the raw number so a row can say why they differ.
        fps: result ? frameRate(result) : 0,
        reportedFps: result?.fps ?? 0,
        interlaced: result ? isInterlaced(result) : false,
        bitrateKbps: result?.bitrateKbps ?? 0,
        videoCodec: result?.videoCodec ?? '',
        audioLanguageEvidence: candidate?.languageEvidence ?? undefined,
        error: result?.error ?? '',
        elapsedMs: result?.elapsedMs ?? 0,
        score: candidate?.qualityScore ?? 0,
        // One line, pre-rendered rather than shipped as counters: every reader
        // of it wants the same sentence, and rendering it here keeps the
        // wording in one place alongside the maths that produced it.
        stability: describeStability(stability.get(streamId)),
        /** True when `maxDropsPerHour` is sinking this stream. */
        unstable: candidate?.unstable ?? false,
        usable: candidate?.usable ?? false,
        // Separates "below the resolution floor" from "does not play", which
        // the panel explains differently and the ranking treats differently.
        healthy: candidate ? candidate.playbackProblem === null : false,
        playbackProblem: candidate?.playbackProblem,
        // And "over the resolution ceiling" from both: the third way a healthy
        // stream can be unusable, explained with its own bound.
        overResolution: candidate?.overResolution,
        black: result?.black ?? false,
        currentRank: current.indexOf(streamId) >= 0 ? current.indexOf(streamId) + 1 : null,
        proposedRank: proposed.indexOf(streamId) >= 0 ? proposed.indexOf(streamId) + 1 : null,
        outlier: outlierSet.has(streamId),
        outlierReason: outlierReasonMap.get(streamId),
        consensusMatch: consensusMatchSet.has(streamId),
        mostLive: consensusReport?.leading?.streamId === streamId,
      };
    };

    // The channel taken as a whole, which is a different question from any of
    // its rows. Reordering assumes there is a better stream somewhere in the
    // channel; when every stream on it has been measured and every one drops,
    // there is not, and the operator needs to hear that rather than watch the
    // order shuffle.
    const channelVerdict = channelStability(
      [...new Set([...current, ...proposed])],
      stability,
      strategy.weights.maxDropsPerHour > 0
        ? strategy.weights.maxDropsPerHour
        : TOLERATED_DROPS_PER_HOUR,
    );

    const rows = proposed.map(describe);
    // Streams Dispatcharr has on the channel that this rule does not claim.
    const unclaimed = unclaimedIds.map(describe);
    // Claimed, but never probed -- see above. Reported apart from `unclaimed`
    // because the two ask for opposite things: one is a rule that could be
    // tightened, the other is a check that should be run again with capacity.
    const unprobed = unprobedIds.map(describe);

    const identical =
      workerOrder.length === current.length && workerOrder.every((s, i) => s === current[i]);

    return NextResponse.json({
      channelId: id,
      channelName: channel.name,
      probed: results.size,
      dead: [...results.values()].filter((r) => !r.alive).length,
      workerBusy,
      allowed: verdict.allowed,
      heldBack: verdict.allowed ? null : describeVerdict(verdict),
      identical,
      current,
      proposed,
      ranking,
      failover: { worker: workerFailover.moves, drop: dropFailover.moves },
      primary: { worker: workerPrimary.decision, drop: dropPrimary.decision },
      content: { worker: workerContent?.decision, drop: dropContent?.decision },
      kept,
      workerOrder,
      // Sent so an apply skips these when restoring its tail; empty whenever
      // the prune is off, for the same reason the runner's prune log line is.
      pruned,
      dropOrder,
      // Surfaced rather than silent: a capped check has probed only part of what
      // the rule claims, so the ranking below is partial even though the
      // unclaimed list beside it is now complete.
      truncated,
      totalHits: hits.length,
      probeLimit: maxCheckStreams,
      // The floors this channel was actually ranked under, so the panel's reason
      // for a stream sinking quotes the number that sank it. The bitrate floor
      // used to be read from the environment here, which disagreed with the
      // ranking whenever the rules file overrode it.
      minBitrateKbps: strategy.weights.minBitrateKbps,
      minResolution: strategy.weights.minResolution ?? null,
      maxResolution: strategy.weights.maxResolution ?? null,
      preferredAudioLanguage: strategy.preferredAudioLanguage ?? null,
      channelStability: channelVerdict,
      consensus: consensusReport,
      rows,
      unclaimed,
      unprobed,
    });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  } finally {
    await Promise.all(statsWrites);
    store?.close();
  }
}
