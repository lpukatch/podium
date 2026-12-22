import { createHash } from 'crypto';
import { normaliseBaseUrl } from './base-url';
import type { ContentOrderDecision } from './content-display';
import type { PrimaryDecision } from './primary-retention';
import type { FailoverMove } from './provider-failover';
import type { RankingDecision } from './scoring';

export type ReorderCause =
  | { kind: 'ranking'; decision: RankingDecision }
  | { kind: 'primary'; decision: PrimaryDecision }
  | { kind: 'content'; decision: ContentOrderDecision; resolved?: true }
  | { kind: 'failover'; move: FailoverMove }
  | { kind: 'failover'; moves: FailoverMove[] }
  | { kind: 'matched-first'; winnerId: number; otherId: number };

export interface ReorderHistoryEntry {
  id: number;
  source: 'worker' | 'apply';
  at: number;
  before: number[];
  after: number[];
  cause: ReorderCause | null;
  restoredAt: number | null;
}

export interface RecentReorder
  extends Pick<ReorderHistoryEntry, 'id' | 'source' | 'at' | 'restoredAt'> {
  channelId: number;
  beforePrimary: number;
  afterPrimary: number;
}

/** Only a change in order of the same distinct stream IDs can be restored. */
export function isReorderOnly(before: number[], after: number[]): boolean {
  if (before.length !== after.length || !before.some((id, i) => id !== after[i])) return false;
  const ids = new Set(before);
  return (
    ids.size === before.length &&
    new Set(after).size === after.length &&
    after.every((id) => Number.isSafeInteger(id) && id > 0 && ids.has(id))
  );
}

/** Bind the history to the Dispatcharr installation and channel identity. */
export function reorderChannelKey(url: string, uuid: string | undefined): string {
  return createHash('sha256')
    .update(JSON.stringify([normaliseBaseUrl(url, 'Dispatcharr'), uuid ?? '']))
    .digest('hex');
}
