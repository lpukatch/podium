import { NextResponse } from 'next/server';
import { reorderChannelKey } from '@/lib/reorder-history';
import { cachedCatalogue, config } from '@/lib/server/state';
import { RECENT_REORDERS_LIMIT, Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

export function GET() {
  let store: Store | undefined;
  try {
    const cfg = config();
    const catalogue = cachedCatalogue(cfg.cataloguePath);
    if (!catalogue) {
      return NextResponse.json(
        { error: 'Change history will appear after Podium loads the channel list.' },
        { status: 503 },
      );
    }

    const channels = new Map(catalogue.channels.map((channel) => [channel.id, channel]));
    const channelKeys = new Map(
      catalogue.channels.map(({ id, uuid }) => [id, reorderChannelKey(cfg.DISPATCHARR_URL, uuid)]),
    );
    store = new Store(cfg.dbPath);
    return NextResponse.json({
      entries: store.recentReorders(channelKeys).map((entry) => ({
        ...entry,
        channelName: channels.get(entry.channelId)?.name || `Channel #${entry.channelId}`,
      })),
      limit: RECENT_REORDERS_LIMIT,
      catalogueAt: catalogue.fetchedAt,
    });
  } catch {
    return NextResponse.json({ error: 'Change history is unavailable.' }, { status: 503 });
  } finally {
    store?.close();
  }
}
