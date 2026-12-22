import { NextResponse } from 'next/server';
import { readJson } from '@/lib/http-body';
import { sharedClaimKeys, sharedClaimSource } from '@/lib/server/shared-claim-acknowledgments';
import { claims, config, snapshot } from '@/lib/server/state';
import { Store } from '@/lib/store';

export async function PUT(request: Request) {
  const parsed = await readJson<{ streamId: number; key: string; intentional: boolean }>(request);
  if (!parsed.ok) return NextResponse.json({ error: parsed.message }, { status: parsed.status });
  const { streamId, key, intentional } = parsed.value ?? {};
  if (
    !Number.isSafeInteger(streamId) ||
    streamId <= 0 ||
    typeof key !== 'string' ||
    !/^[a-f0-9]{64}$/.test(key) ||
    typeof intentional !== 'boolean'
  ) {
    return NextResponse.json({ error: 'Invalid shared stream acknowledgment' }, { status: 400 });
  }
  try {
    const snap = await snapshot();
    const { claimedByStream } = await claims(snap);
    const settings = config();
    const source = sharedClaimSource(settings.DISPATCHARR_URL);
    const owners = claimedByStream.get(streamId) ?? [];
    if (sharedClaimKeys(source, snap, [{ id: streamId, owners }]).get(streamId) !== key) {
      return NextResponse.json(
        { error: 'This overlap has changed. Refresh to review the current claims.' },
        { status: 409 },
      );
    }
    const store = new Store(settings.dbPath);
    try {
      store.setSharedClaimAcknowledgment(source, streamId, key, intentional);
    } finally {
      store.close();
    }
    return NextResponse.json({ intentional });
  } catch {
    return NextResponse.json({ error: 'Could not update intentional sharing.' }, { status: 500 });
  }
}
