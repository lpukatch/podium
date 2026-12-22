import { createHash } from 'crypto';
import { normaliseBaseUrl } from '../base-url';
import type { ClaimOwner, SharedStreamClaim } from '../shared-claims';
import { Store } from '../store';
import { config, type Snapshot } from './state';

export function sharedClaimSource(url: string): string {
  return normaliseBaseUrl(url, 'Dispatcharr');
}

/** A saved overlap must still refer to the same stream and the same effective claims. */
export function sharedClaimKeys(
  source: string,
  snap: Snapshot,
  overlaps: Array<Pick<SharedStreamClaim, 'id' | 'owners'>>,
): Map<number, string> {
  const streams = new Map(snap.streams.map((stream) => [stream.id, stream]));
  const channels = new Map(snap.channels.map((channel) => [channel.id, channel.uuid]));
  const keys = new Map<number, string>();
  for (const { id, owners } of overlaps) {
    const stream = streams.get(id);
    if (!stream?.streamHash || stream.is_stale || owners.length < 2) continue;
    if (owners.some((owner) => !owner.term || !channels.has(owner.id))) continue;
    const claims = [...owners]
      .sort((a, b) => a.id - b.id)
      .map(({ id, term }) => [
        id,
        channels.get(id) ?? null,
        term?.kind,
        term?.kind === 'assignment' ? null : term?.text,
      ]);
    const key = createHash('sha256')
      .update(
        JSON.stringify([source, id, stream.streamHash, stream.providerId, stream.groupId, claims]),
      )
      .digest('hex');
    keys.set(id, key);
  }
  return keys;
}

export function withSharedClaimAcknowledgments(
  snap: Snapshot,
  displayed: SharedStreamClaim[],
  savedOwners?: ReadonlyMap<number, ClaimOwner[]>,
): SharedStreamClaim[] {
  if (displayed.length === 0) return displayed;
  let store: Store | undefined;
  try {
    const settings = config();
    const source = sharedClaimSource(settings.DISPATCHARR_URL);
    const keys = sharedClaimKeys(source, snap, displayed);
    if (savedOwners) {
      // A preview can describe a draft claim. Only the same overlap in the
      // saved rules can be acknowledged, even when the draft matches this feed.
      const savedKeys = sharedClaimKeys(
        source,
        snap,
        displayed.map(({ id }) => ({ id, owners: savedOwners.get(id) ?? [] })),
      );
      for (const [id, key] of keys) {
        if (savedKeys.get(id) !== key) keys.delete(id);
      }
    }
    if (keys.size === 0) return displayed;
    store = new Store(settings.dbPath);
    const records = store.sharedClaimAcknowledgments(source, [...keys.keys()]);
    return displayed.map((stream) => {
      const key = keys.get(stream.id);
      return key
        ? { ...stream, acknowledgment: { key, intentional: records.get(stream.id) === key } }
        : stream;
    });
  } catch {
    // A storage failure should not stop rule editing or searching the catalogue.
    return displayed;
  } finally {
    store?.close();
  }
}
