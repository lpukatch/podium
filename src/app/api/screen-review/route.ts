import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { HOLDING_LABEL_LIMIT } from '@/lib/holding-screens';
import { readJson } from '@/lib/http-body';
import { resolveEnv } from '@/lib/settings';
import { Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

function screenList(store: Store) {
  return NextResponse.json(
    {
      enabled: loadConfig(resolveEnv(process.env, store.settings())).PODIUM_SOAK_SCREEN_REVIEW,
      groups: store.screenReview(),
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export function GET(request: Request) {
  const imageId = new URL(request.url).searchParams.get('image');
  const store = new Store(loadConfig().dbPath);
  try {
    if (imageId !== null) {
      const id = Number(imageId);
      const image = Number.isSafeInteger(id) && id > 0 ? store.screenReviewImage(id) : undefined;
      return new Response(image ? new Uint8Array(image) : null, {
        status: image ? 200 : 404,
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' },
      });
    }
    return screenList(store);
  } finally {
    store.close();
  }
}

export async function PATCH(request: Request) {
  const read = await readJson<{ id?: number; label?: unknown }>(request);
  if (!read.ok) return NextResponse.json({ error: read.message }, { status: read.status });
  const { id = 0, label } = read.value ?? {};
  const name = typeof label === 'string' ? label.trim() : '';
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    (label !== null && (!name || name.length > HOLDING_LABEL_LIMIT))
  ) {
    return NextResponse.json({ error: 'Invalid screen review.' }, { status: 400 });
  }
  const store = new Store(loadConfig().dbPath);
  try {
    const result = store.reviewScreen(id, label === null ? null : name);
    if (result !== 'reviewed') {
      return NextResponse.json(
        {
          error:
            result === 'full'
              ? 'The reference library is full. Delete a saved reference in Playback reports.'
              : 'This capture is no longer available. Refresh the list.',
        },
        { status: 409 },
      );
    }
    return screenList(store);
  } finally {
    store.close();
  }
}
