import { contentScopes, contentStats, UNKNOWN_CONTENT } from './content-stats';
import type { DispatcharrClient } from './dispatcharr';
import type { Eligibility } from './eligibility';
import { reorderChannelKey } from './reorder-history';
import { SOAK_CONTENT_EXPIRY_MS } from './soak-content';
import type { Store } from './store';

type ContentClient = Pick<
  DispatcharrClient,
  'channels' | 'groups' | 'streamStats' | 'setStreamStats'
>;

/** Reconcile independently of probes, using Dispatcharr's current identity, assignments and stats. */
export async function publishContentStats(
  connect: () => Promise<ContentClient>,
  store: Store,
  source: string,
  eligibility: Eligibility,
  enabled: boolean,
  canWrite: () => boolean,
): Promise<number> {
  const now = Date.now();
  const since = enabled ? now - SOAK_CONTENT_EXPIRY_MS : null;
  const sourceKey = reorderChannelKey(source, undefined);
  const ids = store.contentPublicationIds(sourceKey, since);
  if (!ids.length || !canWrite()) return 0;
  const client = await connect();
  const catalogueCheckedAt = Date.now();
  const scopeFor = enabled
    ? await Promise.all([client.channels(), client.groups()]).then(([channels, groups]) =>
        contentScopes(
          source,
          channels,
          new Map(groups.map(({ id, name }) => [id, name])),
          eligibility,
          store.attentionHolds(Date.now()),
        ),
      )
    : undefined;

  let failures = 0;
  for (let i = 0; i < ids.length && canWrite(); i += 4) {
    await Promise.all(
      ids.slice(i, i + 4).map(async (id) => {
        try {
          const row = await client.streamStats(id);
          if (!canWrite()) return;
          const scope = row && scopeFor?.({ id, streamHash: row.streamHash });
          if (enabled) {
            store.discardMismatchedContent(
              id,
              row?.streamHash ?? '',
              scope ?? null,
              catalogueCheckedAt,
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
        } catch {
          failures++;
        }
      }),
    );
  }
  return failures;
}
