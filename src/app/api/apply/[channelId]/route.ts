import { NextResponse } from 'next/server';
import { requireCredentials } from '@/lib/config';
import type { ContentOrderDecision } from '@/lib/content-display';
import { contentOrderPolicy, readContentOrderInputs } from '@/lib/content-order';
import { DispatcharrClient } from '@/lib/dispatcharr';
import {
  assignmentIsRule,
  currentProgrammes,
  describeVerdict,
  Eligibility,
} from '@/lib/eligibility';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { resolveOrdering, withChannelRanking } from '@/lib/ordering';
import { isReorderOnly, reorderChannelKey } from '@/lib/reorder-history';
import { channelResolutionCeiling, channelResolutionFloor } from '@/lib/resolution';
import { catalogueRows, composeApplyOrder, sameOrder } from '@/lib/runner';
import { explainRanking } from '@/lib/scoring';
import {
  channelCeilings,
  channelFloors,
  groupPatterns,
  matcher,
  noteStreamOrder,
  ordering,
  policies,
  config as serverConfig,
  snapshot,
} from '@/lib/server/state';
import { Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

/**
 * Write one channel's stream order to Dispatcharr.
 *
 * Separated from the check endpoint on purpose: checking is safe and
 * repeatable. A successful order-only change is available in channel history.
 */
export async function POST(request: Request, context: { params: Promise<{ channelId: string }> }) {
  const { channelId } = await context.params;
  const id = Number(channelId);
  if (!Number.isInteger(id)) {
    return NextResponse.json({ error: 'bad channel id' }, { status: 400 });
  }

  let store: Store | null = null;
  let orderLock: ReturnType<Store['tryChannelOrderLock']> = null;
  try {
    const parsed = await readJson<{
      order?: number[];
      removeUnmatched?: boolean;
      force?: boolean;
      allowAssign?: boolean;
      pruned?: number[];
      content?: ContentOrderDecision;
      checkedOrder?: number[];
    }>(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.message }, { status: parsed.status });
    }
    const body = parsed.value;
    const order = body.order ?? [];
    if (!Array.isArray(order) || order.length === 0 || order.some((n) => !Number.isInteger(n))) {
      return NextResponse.json({ error: 'order must be a non-empty list of ids' }, { status: 400 });
    }
    // The check's per-provider prune, sent so the tail restore below can tell
    // it from a stream somebody added between the check and the apply.
    const pruned = body.pruned ?? [];
    if (!Array.isArray(pruned) || pruned.some((n) => !Number.isInteger(n))) {
      return NextResponse.json({ error: 'pruned must be a list of ids' }, { status: 400 });
    }

    const config = serverConfig();
    // Every settable knob here -- dry run, write stats, analyze seconds -- can
    // come from the settings table, so this must not read the environment alone.
    requireCredentials(config);
    if (config.PODIUM_DRY_RUN) {
      return NextResponse.json(
        { error: 'PODIUM_DRY_RUN is set; refusing to write' },
        { status: 409 },
      );
    }

    const client = new DispatcharrClient(config.DISPATCHARR_URL, {
      apiKey: config.DISPATCHARR_API_KEY,
      username: config.DISPATCHARR_USERNAME,
      password: config.DISPATCHARR_PASSWORD,
    });
    await client.login();
    const snap = await snapshot();
    const epgRows = (await client.epgWindow().catch(() => [])) as never[];
    const programmes = currentProgrammes(epgRows);
    store = new Store(config.dbPath);
    orderLock = store.tryChannelOrderLock(id);
    if (!orderLock) {
      return NextResponse.json(
        { error: 'Another order change is in progress for this channel. Try again.' },
        { status: 409 },
      );
    }
    // `previous` is the undo safety-net for a destructive write, so it must be
    // what Dispatcharr holds right now -- not the five-minute snapshot the UI
    // pages share, which could already be stale.
    const channel = await client.channel(id);
    if (!channel) {
      return NextResponse.json({ error: 'unknown channel' }, { status: 404 });
    }

    const groupName =
      channel.groupId !== null
        ? snap.groups.find((g) => g.id === channel.groupId)?.name
        : undefined;
    const elig = new Eligibility(policies(), undefined, groupPatterns());
    const verdict = elig.allows(channel.groupId, channel.tvgId, programmes, new Date(), groupName);

    if (!verdict.allowed && !body.force) {
      return NextResponse.json(
        {
          error: `Group policy prevents apply: ${describeVerdict(verdict)}`,
          heldBack: describeVerdict(verdict),
        },
        { status: 409 },
      );
    }

    const previous = channel.streams ?? [];
    const removeUnmatched = body.removeUnmatched ?? config.PODIUM_REMOVE_UNMATCHED;
    // `allowAssign` says the caller composed this order itself -- the check
    // panel sends what the check composed, assignments included -- so
    // re-composing here would strip every addition back out again, since
    // composeOrder keeps only what the channel already carries. The tail is
    // still restored -- a stream added between the check and the apply comes
    // back rather than being silently unassigned -- except the ids the check
    // pruned, which it sends along because this route has no verdicts of its
    // own. See `composeApplyOrder`.
    const targetOrder = composeApplyOrder(order, previous, {
      allowAssign: body.allowAssign ?? false,
      removeUnmatched,
      pruned: new Set(pruned),
    });

    if (targetOrder.length === 0) {
      return NextResponse.json({ error: 'composed order is empty' }, { status: 400 });
    }

    let contentDecision: ContentOrderDecision | undefined;
    const contentChanged = () =>
      NextResponse.json(
        { error: 'The content decision is no longer current. Run the channel check again.' },
        { status: 409 },
      );
    if (body.content !== undefined) {
      const proposed = body.content;
      const policy = elig.policyFor(channel.groupId, groupName);
      if (
        !proposed ||
        !Number.isSafeInteger(proposed.expiresAt) ||
        proposed.expiresAt <= Date.now() ||
        !config.PODIUM_DEMOTE_CONTENT_FAULTS ||
        (!assignmentIsRule(policy.mode) && !matcher().rules.has(id)) ||
        !Array.isArray(body.checkedOrder) ||
        !sameOrder(body.checkedOrder, previous) ||
        proposed.preferredId !== targetOrder[0] ||
        proposed.demotedId === proposed.preferredId ||
        !previous.includes(proposed.demotedId) ||
        (!sameOrder(previous, targetOrder) && !isReorderOnly(previous, targetOrder))
      )
        return contentChanged();

      const streamIds = [proposed.demotedId, proposed.preferredId];
      const inputs = await readContentOrderInputs(
        client,
        channel,
        new Map(snap.streams.map((stream) => [stream.id, stream])),
        new Set(streamIds),
      );
      const latest = await client.channel(id);
      if (
        !latest ||
        latest.uuid !== channel.uuid ||
        latest.groupId !== channel.groupId ||
        latest.tvgId !== channel.tvgId ||
        latest.isRadio !== channel.isRadio ||
        latest.hidden_from_output ||
        !sameOrder(latest.streams, previous) ||
        inputs.identities.size !== 2
      )
        return contentChanged();
      const liveConfig = serverConfig();
      const liveEligibility = new Eligibility(policies(), undefined, groupPatterns());
      const livePolicy = liveEligibility.policyFor(latest.groupId, groupName);
      const providers = new Map(snap.providers.map((p) => [p.id, p.name]));
      const strategy = withChannelRanking(
        resolveOrdering(ordering(), providers, liveConfig.PODIUM_MIN_BITRATE_KBPS),
        {
          minResolution: channelResolutionFloor(channelFloors(), id, livePolicy.minResolution),
          maxResolution: channelResolutionCeiling(channelCeilings(), id, livePolicy.maxResolution),
          preferredAudioLanguage: livePolicy.preferredAudioLanguage,
        },
      );
      const verdict = store
        .verdicts([proposed.preferredId], inputs.identities)
        .get(proposed.preferredId);
      if (
        !verdict ||
        verdict.audioOnly ||
        liveConfig.PODIUM_DRY_RUN ||
        liveConfig.DISPATCHARR_URL !== config.DISPATCHARR_URL ||
        (!assignmentIsRule(livePolicy.mode) && !matcher().rules.has(id))
      )
        return contentChanged();
      const ranking = explainRanking(
        [
          {
            streamId: proposed.preferredId,
            stepOrder: 0,
            providerId: inputs.identities.get(proposed.preferredId)!.providerId,
            result: verdict.result,
            stability: store.stabilityRecords().get(proposed.preferredId),
          },
        ],
        strategy,
      );
      const { decision } = contentOrderPolicy({
        ...inputs,
        source: config.DISPATCHARR_URL,
        channel: latest,
        eligibility: liveEligibility,
        groupName,
        store,
        enabled: liveConfig.PODIUM_DEMOTE_CONTENT_FAULTS,
        now: Date.now(),
      }).apply(
        [proposed.demotedId, ...targetOrder.filter((streamId) => streamId !== proposed.demotedId)],
        ranking,
      );
      if (!decision || decision.kind !== proposed.kind) {
        return contentChanged();
      }
      contentDecision = decision;
    }

    if (!orderLock.renew()) {
      return NextResponse.json(
        { error: 'The order change timed out. Try again.' },
        { status: 409 },
      );
    }
    if (
      contentDecision &&
      body.content &&
      Math.min(contentDecision.expiresAt, body.content.expiresAt) <= Date.now()
    )
      return contentChanged();
    await client.setStreamOrder(id, targetOrder);
    try {
      store.rememberReorder(
        id,
        reorderChannelKey(config.DISPATCHARR_URL, channel.uuid),
        'apply',
        previous,
        targetOrder,
        contentDecision ? { kind: 'content', decision: contentDecision } : undefined,
      );
    } catch {
      console.warn(`Could not save reorder history for channel ${id}`);
    }
    // So the page that applied can redraw from the shared snapshot instead of
    // forcing a full refetch of every channel and stream just to see its own
    // write -- which is what made an applied removal look like it had not
    // happened until Refresh.
    noteStreamOrder(id, targetOrder, config.cataloguePath);
    // Keep the persisted catalogue honest about what was just written: it is
    // the worker's snapshot until the next pass, and an apply the worker did
    // not make would otherwise not show up in the metrics until a full pass
    // later. The web snapshot's stream/provider maps are minutes stale at
    // worst, which provider attribution does not care about.
    try {
      store.updateChannelOrder(
        id,
        catalogueRows(
          { id, name: channel.name },
          targetOrder,
          new Map(snap.streams.map((s) => [s.id, s])),
          new Map(snap.providers.map((p) => [p.id, p.name])),
        ),
      );
    } catch {
      console.warn(`Could not update the metrics catalogue after applying order for channel ${id}`);
    }

    return NextResponse.json({
      status: 'applied',
      channelId: id,
      previous,
      order: targetOrder,
      heldBack: verdict.allowed ? null : describeVerdict(verdict),
    });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  } finally {
    orderLock?.release();
    store?.close();
  }
}
