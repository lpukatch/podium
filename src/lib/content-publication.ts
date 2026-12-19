import { contentScopes, contentStats, UNKNOWN_CONTENT } from './content-stats';
import type { DispatcharrClient } from './dispatcharr';
import type { Eligibility } from './eligibility';
import { responseErrorText } from './error-text';
import { reorderChannelKey } from './reorder-history';
import { SOAK_CONTENT_EXPIRY_MS } from './soak-content';
import type { Store } from './store';

type ContentClient = Pick<
  DispatcharrClient,
  'channels' | 'groups' | 'streamStats' | 'setStreamStats'
>;
type StatsClient = Pick<ContentClient, 'streamStats' | 'setStreamStats'>;

const CONTENT_CATALOGUE_TTL_MS = 60_000;
type Catalogue = {
  checkedAt: number;
  channels: Awaited<ReturnType<ContentClient['channels']>>;
  groupNames: Map<number, string>;
};
const catalogues = new WeakMap<ContentClient, Catalogue>();

async function contentCatalogue(client: ContentClient): Promise<Catalogue> {
  const checkedAt = Date.now();
  const cached = catalogues.get(client);
  if (cached && checkedAt - cached.checkedAt < CONTENT_CATALOGUE_TTL_MS) return cached;
  const [channels, groups] = await Promise.all([client.channels(), client.groups()]);
  const catalogue = {
    checkedAt,
    channels,
    groupNames: new Map(groups.map(({ id, name }) => [id, name])),
  };
  catalogues.set(client, catalogue);
  return catalogue;
}

/** Publish a replacement probe result without dropping Podium's advisory fields. */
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
    if (store.hasContentPublication(sourceKey, id)) {
      const row = await client.streamStats(id);
      if (!row?.streamHash || row.streamHash !== streamHash) return;
      const content = Object.fromEntries(
        Object.entries(row.stats).filter(([key]) => Object.hasOwn(UNKNOWN_CONTENT, key)),
      );
      stats = { ...stats, ...content };
    }
    await client.setStreamStats(id, stats);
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
  const ids = store.contentPublicationIds(sourceKey, since);
  if (!ids.length || !canWrite()) return 0;
  const client = await connect();
  if (!enabled) catalogues.delete(client);
  const catalogue = enabled ? await contentCatalogue(client) : undefined;
  const scopeFor = catalogue
    ? contentScopes(
        source,
        catalogue.channels,
        catalogue.groupNames,
        eligibility,
        store.attentionHolds(Date.now()),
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
          if (catalogue) {
            store.discardMismatchedContent(
              id,
              row?.streamHash ?? '',
              scope ?? null,
              catalogue.checkedAt,
            );
          }
          const at = Date.now();
          const evidence =
            scope && row ? store.scopedContent(id, row.streamHash, scope, at) : undefined;
          const next = contentStats(evidence, at);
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
  }
  return failures;
}
