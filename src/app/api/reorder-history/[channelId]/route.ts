import { NextResponse } from 'next/server';
import { requireCredentials } from '@/lib/config';
import { DispatcharrClient } from '@/lib/dispatcharr';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { isReorderOnly, reorderChannelKey } from '@/lib/reorder-history';
import { catalogueRows, sameOrder } from '@/lib/runner';
import { cachedCatalogue, noteStreamOrder, config as serverConfig } from '@/lib/server/state';
import { REORDER_HISTORY_MS, REORDER_HISTORY_PER_CHANNEL, Store } from '@/lib/store';
import { wholeNumber } from '@/lib/whole-number';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ channelId: string }> };

function refuse(error: string, status: number) {
  return NextResponse.json({ error }, { status });
}

/** List local history; selecting an entry also checks the live restore target. */
export async function GET(request: Request, context: Context) {
  const { channelId } = await context.params;
  const id = wholeNumber(channelId);
  if (!id) return refuse('Invalid channel ID', 400);
  const candidate = new URL(request.url).searchParams.get('entry');
  if (candidate !== null) {
    const entryId = wholeNumber(candidate);
    if (!entryId) return refuse('Invalid history entry ID', 400);
    return restore(id, entryId, true);
  }

  let store: Store | null = null;
  try {
    store = new Store(serverConfig().dbPath);
    return NextResponse.json({
      entries: store.reorderHistory(id),
      retention: { perChannel: REORDER_HISTORY_PER_CHANNEL, maxAgeMs: REORDER_HISTORY_MS },
    });
  } catch (error) {
    return refuse(responseErrorText(error), 500);
  } finally {
    store?.close();
  }
}

export async function POST(request: Request, context: Context) {
  const id = wholeNumber((await context.params).channelId);
  if (!id) return refuse('Invalid channel ID', 400);
  const parsed = await readJson<{ entryId?: unknown }>(request);
  if (!parsed.ok) return refuse(parsed.message, parsed.status);
  const { entryId } = parsed.value;
  if (typeof entryId !== 'number' || !Number.isSafeInteger(entryId) || entryId < 1) {
    return refuse('Invalid history entry ID', 400);
  }
  return restore(id, entryId, false);
}

async function restore(channelId: number, entryId: number, preview: boolean) {
  let store: Store | null = null;
  let orderLock: ReturnType<Store['tryChannelOrderLock']> = null;
  try {
    const config = serverConfig();
    if (!preview && config.PODIUM_DRY_RUN)
      return refuse('Dry run is on; restore is disabled.', 409);
    store = new Store(config.dbPath);
    if (!preview) {
      orderLock = store.tryChannelOrderLock(channelId);
      if (!orderLock)
        return refuse('Another order change is in progress for this channel. Try again.', 409);
    }
    const entry = store.reorderHistoryEntry(channelId, entryId);
    if (!entry) return refuse('This history entry is no longer available for this channel.', 404);
    if (entry.restoredAt !== null) return refuse('This order has already been restored.', 409);
    if (!isReorderOnly(entry.before, entry.after))
      return refuse('This entry does not describe a reorder-only change.', 409);

    requireCredentials(config);
    const client = new DispatcharrClient(config.DISPATCHARR_URL, {
      apiKey: config.DISPATCHARR_API_KEY,
      username: config.DISPATCHARR_USERNAME,
      password: config.DISPATCHARR_PASSWORD,
    });
    await client.login();
    const channel = await client.channel(channelId);
    if (!channel) return refuse('Channel no longer exists in Dispatcharr.', 404);
    if (entry.channelKey !== reorderChannelKey(config.DISPATCHARR_URL, channel.uuid)) {
      return refuse('This history belongs to a different Dispatcharr channel.', 409);
    }
    if (!sameOrder(channel.streams, entry.after)) {
      return refuse(
        'The live stream order or membership changed after this reorder. Podium did not restore it.',
        409,
      );
    }
    if (preview) {
      return NextResponse.json({
        channelId,
        entryId,
        current: channel.streams,
        restore: entry.before,
        dryRun: config.PODIUM_DRY_RUN,
      });
    }

    // Dispatcharr takes a plain PATCH, so re-read immediately before writing.
    // The shared lease keeps other Podium writers out of this read/write window.
    if (!orderLock?.renew()) return refuse('The order change timed out. Try again.', 409);
    await client.setStreamOrder(channelId, entry.before);

    let historyUpdated = true;
    try {
      historyUpdated = store.markReorderRestored(channelId, entryId);
    } catch {
      historyUpdated = false;
      console.warn(`Could not mark reorder history as restored for channel ${channelId}`);
    }
    noteStreamOrder(channelId, entry.before, config.cataloguePath);
    try {
      const snap = cachedCatalogue(config.cataloguePath);
      if (snap) {
        store.updateChannelOrder(
          channelId,
          catalogueRows(
            channel,
            entry.before,
            new Map(snap.streams.map((stream) => [stream.id, stream])),
            new Map(snap.providers.map((provider) => [provider.id, provider.name])),
          ),
        );
      }
    } catch {
      console.warn(`Could not update the metrics catalogue after restoring channel ${channelId}`);
    }
    return NextResponse.json({
      status: 'restored',
      channelId,
      entryId,
      order: entry.before,
      historyUpdated,
    });
  } catch (error) {
    return refuse(responseErrorText(error), 500);
  } finally {
    orderLock?.release();
    store?.close();
  }
}
