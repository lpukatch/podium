import {
  contentScopes,
  contentStats,
  readPublishedContentStats,
  UNKNOWN_CONTENT,
} from './content-stats';
import { type DispatcharrClient, readJoinPrebufferSeconds } from './dispatcharr';
import { currentProgrammes, type Eligibility, type EpgRow } from './eligibility';
import { responseErrorText } from './error-text';
import { reorderChannelKey } from './reorder-history';
import { SOAK_CONTENT_EXPIRY_MS } from './soak-content';
import { eventContentContext } from './soak-eligibility';
import type { Store } from './store';

type ContentClient = Pick<
  DispatcharrClient,
  'channels' | 'groups' | 'epgWindow' | 'streamStats' | 'setStreamStats'
>;
type StatsClient = Pick<ContentClient, 'streamStats' | 'setStreamStats'>;

const CONTENT_CATALOGUE_TTL_MS = 60_000;
const CONTENT_BATCH_SIZE = 64;
type Catalogue = {
  checkedAt: number;
  channels: Awaited<ReturnType<ContentClient['channels']>>;
  groupNames: Map<number, string>;
  guide: EpgRow[] | null;
};
const catalogues = new WeakMap<ContentClient, Catalogue>();
const cursors = new WeakMap<Store, { source: string; after: number }>();

async function contentCatalogue(client: ContentClient): Promise<Catalogue> {
  const checkedAt = Date.now();
  const cached = catalogues.get(client);
  if (cached && checkedAt - cached.checkedAt < CONTENT_CATALOGUE_TTL_MS) return cached;
  const [channels, groups, guide] = await Promise.all([
    client.channels(),
    client.groups(),
    client.epgWindow().catch(() => null),
  ]);
  const catalogue = {
    checkedAt,
    channels,
    groupNames: new Map(groups.map(({ id, name }) => [id, name])),
    guide,
  };
  catalogues.set(client, catalogue);
  return catalogue;
}

/** Publish a replacement probe result while keeping current advisory and join measurements. */
export async function publishProbeStats(
  client: StatsClient,
  store: Store,
  source: string,
  id: number,
  streamHash: string | undefined,
  stats: Record<string, unknown>,
): Promise<void> {
  const sourceKey = reorderChannelKey(source, undefined);
  const deadline = performance.now() + 5_000;
  let release = store.tryStreamStatsLock(sourceKey, id);
  while (!release && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    release = store.tryStreamStatsLock(sourceKey, id);
  }
  if (!release) throw new Error('Timed out waiting for the stream stats writer');
  try {
    const row = await client.streamStats(id);
    if (!row?.streamHash || row.streamHash !== streamHash) return;
    const content = store.hasContentPublication(sourceKey, id)
      ? readPublishedContentStats(row.stats, streamHash, Date.now())
      : {};
    const joinPrebufferSeconds = readJoinPrebufferSeconds(row.stats);
    await client.setStreamStats(id, {
      ...stats,
      ...content,
      ...(joinPrebufferSeconds === undefined
        ? {}
        : { join_prebuffer_seconds: joinPrebufferSeconds }),
    });
  } finally {
    release();
  }
}

/** Reconcile independently of probes, using Dispatcharr's current identity, assignments and stats. */
export async function publishContentStats(
  connect: () => Promise<ContentClient>,
  store: Store,
  source: string,
  eligibility: Eligibility,
  enabled: boolean,
  canWrite: () => boolean,
  log: (message: string) => void,
): Promise<number> {
  const now = Date.now();
  const since = enabled ? now - SOAK_CONTENT_EXPIRY_MS : null;
  const sourceKey = reorderChannelKey(source, undefined);
  const cursor = cursors.get(store);
  const after = cursor?.source === sourceKey ? cursor.after : 0;
  const nextIds = store.contentPublicationIds(sourceKey, since, after, CONTENT_BATCH_SIZE);
  const ids =
    after && nextIds.length < CONTENT_BATCH_SIZE
      ? [
          ...nextIds,
          ...store.contentPublicationIds(
            sourceKey,
            since,
            0,
            CONTENT_BATCH_SIZE - nextIds.length,
            after,
          ),
        ]
      : nextIds;
  if (!ids.length || !canWrite()) return 0;
  const client = await connect();
  if (!enabled) catalogues.delete(client);
  const catalogue = enabled ? await contentCatalogue(client) : undefined;
  const programmes = currentProgrammes(catalogue?.guide ?? [], new Date(Date.now()));
  const scopeFor = catalogue
    ? contentScopes(
        source,
        catalogue.channels,
        catalogue.groupNames,
        eligibility,
        store.attentionHolds(Date.now()),
        (channel) => {
          if (channel.tvgId && catalogue.guide === null) return undefined;
          const programme = programmes.get(channel.tvgId);
          return programme?.isLive ? eventContentContext(programme) : null;
        },
      )
    : undefined;

  let failures = 0;
  for (let i = 0; i < ids.length && canWrite(); i += 4) {
    await Promise.all(
      ids.slice(i, i + 4).map(async (id) => {
        let release: (() => void) | null = null;
        try {
          if (!canWrite()) return;
          release = store.tryStreamStatsLock(sourceKey, id);
          if (!release) return; // A probe is publishing. Retry on the next heartbeat.
          const row = await client.streamStats(id);
          if (!canWrite()) return;
          const scope = row && scopeFor?.({ id, streamHash: row.streamHash });
          if (catalogue?.guide != null) {
            store.discardMismatchedContent(
              sourceKey,
              id,
              row?.streamHash ?? '',
              scope ?? null,
              catalogue.checkedAt,
            );
          }
          const at = Date.now();
          const evidence =
            scope && row
              ? store.scopedContent(sourceKey, id, row.streamHash, scope, at)
              : undefined;
          const next = contentStats(evidence, at, row?.streamHash);
          if (next.content_fault !== null) {
            // Record intent before sending: even a lost HTTP response or worker
            // restart leaves a row to clean up if eligibility changes.
            store.trackContentPublication(sourceKey, id, true);
          }
          if (
            row &&
            (next.content_fault !== null ||
              Object.keys(UNKNOWN_CONTENT).some((key) => key in row.stats)) &&
            Object.entries(next).some(([key, value]) => row.stats[key] !== value)
          ) {
            await client.setStreamStats(id, { ...row.stats, ...next });
          }
          if (next.content_fault === null && canWrite()) {
            store.trackContentPublication(sourceKey, id, false);
          }
        } catch (error) {
          failures++;
          log(`Advisory content stats sync failed for stream ${id}: ${responseErrorText(error)}`);
        } finally {
          release?.();
        }
      }),
    );
    cursors.set(store, { source: sourceKey, after: ids[Math.min(i + 3, ids.length - 1)]! });
  }
  return failures;
}
