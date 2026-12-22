import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sharedClaimKeys,
  withSharedClaimAcknowledgments,
} from '@/lib/server/shared-claim-acknowledgments';
import type { Snapshot } from '@/lib/server/state';
import type { SharedStreamClaim } from '@/lib/shared-claims';
import { PUT } from './route';

const state = vi.hoisted(() => ({ snapshot: vi.fn(), claims: vi.fn(), config: vi.fn() }));
vi.mock('@/lib/server/state', () => state);

const source = 'http://dispatcharr.test';
const overlap: SharedStreamClaim = {
  id: 10,
  name: 'Local News',
  provider: 'Provider',
  providerGroup: null,
  owners: [
    { id: 1, name: 'News', term: { kind: 'alias', text: 'Local News' } },
    { id: 2, name: 'Events', term: { kind: 'assignment' } },
  ],
};

function update(key: string, intentional: boolean) {
  return PUT(
    new Request('http://podium.test/api/streams/shared-claim', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ streamId: overlap.id, key, intentional }),
    }),
  );
}

describe('intentional sharing', () => {
  let dir: string;
  let snap: Snapshot;
  let key: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-shared-claim-'));
    state.config.mockReturnValue({ DISPATCHARR_URL: source, dbPath: join(dir, 'podium.db') });
    snap = {
      fetchedAt: 1,
      orderRevision: 0,
      groups: [],
      providers: [],
      channels: overlap.owners.map((owner) => ({
        id: owner.id,
        uuid: `channel-${owner.id}`,
        name: owner.name,
        tvgId: '',
        groupId: null,
        isRadio: false,
        streams: [overlap.id],
      })),
      streams: [
        {
          id: overlap.id,
          name: overlap.name,
          providerId: 4,
          groupId: null,
          url: '',
          streamHash: 'first-source',
          currentViewers: 0,
        },
      ],
    };
    key = sharedClaimKeys(source, snap, [overlap]).get(overlap.id)!;
    state.snapshot.mockResolvedValue(snap);
    state.claims.mockResolvedValue({ claimedByStream: new Map([[overlap.id, overlap.owners]]) });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('persists a saved overlap and lets another view undo it without changing assignments', async () => {
    expect(withSharedClaimAcknowledgments(snap, [overlap])[0]?.acknowledgment).toEqual({
      intentional: false,
      key,
    });
    expect((await update(key, true)).status).toBe(200);
    const fromPreview = { ...overlap, owners: [...overlap.owners].reverse() };
    expect(
      withSharedClaimAcknowledgments(
        snap,
        [fromPreview],
        new Map([[overlap.id, overlap.owners]]),
      )[0]?.acknowledgment,
    ).toEqual({ intentional: true, key });
    expect((await update(key, false)).status).toBe(200);
    expect(withSharedClaimAcknowledgments(snap, [overlap])[0]?.acknowledgment?.intentional).toBe(
      false,
    );
    expect(snap.channels.map(({ streams }) => streams)).toEqual([[10], [10]]);
  });

  it('rejects a stale action after a stream is replaced and keeps the replacement independent', async () => {
    expect((await update(key, true)).status).toBe(200);
    snap.streams[0]!.streamHash = 'replacement-source';
    const replacement = withSharedClaimAcknowledgments(snap, [overlap])[0]?.acknowledgment;
    expect(replacement?.intentional).toBe(false);
    expect(replacement?.key).not.toBe(key);
    expect((await update(replacement!.key, true)).status).toBe(200);
    expect((await update(key, false)).status).toBe(409);
    expect(withSharedClaimAcknowledgments(snap, [overlap])[0]?.acknowledgment?.intentional).toBe(
      true,
    );
  });

  it('does not offer acknowledgments for unsaved claim changes or carry them to changed saved claims', async () => {
    expect((await update(key, true)).status).toBe(200);
    const changed: SharedStreamClaim = {
      ...overlap,
      owners: [
        { id: 1, name: 'News', term: { kind: 'contains', text: 'News' } },
        overlap.owners[1]!,
      ],
    };
    expect(
      withSharedClaimAcknowledgments(snap, [changed], new Map([[overlap.id, overlap.owners]]))[0]
        ?.acknowledgment,
    ).toBeUndefined();

    state.claims.mockResolvedValue({ claimedByStream: new Map([[overlap.id, changed.owners]]) });
    expect((await update(key, true)).status).toBe(409);
    expect(withSharedClaimAcknowledgments(snap, [changed])[0]?.acknowledgment?.intentional).toBe(
      false,
    );
  });
});
