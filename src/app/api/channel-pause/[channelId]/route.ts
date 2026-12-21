import { NextResponse } from 'next/server';
import { MAX_CHANNEL_PAUSE_MINUTES } from '@/lib/channel-pause';
import { loadConfig } from '@/lib/config';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { Store } from '@/lib/store';

type Context = { params: Promise<{ channelId: string }> };

async function setPause(context: Context, pause: { minutes?: number } | null) {
  const { channelId } = await context.params;
  const id = Number(channelId);
  if (!/^\d+$/.test(channelId) || !Number.isSafeInteger(id) || id <= 0) {
    return NextResponse.json({ error: 'Invalid channel ID.' }, { status: 400 });
  }

  let store: Store | null = null;
  let lock: ReturnType<Store['tryChannelOrderLock']> = null;
  try {
    store = new Store(loadConfig().dbPath);
    const paused = pause !== null;
    if (paused) {
      // A successful pause must not race a write already in flight.
      lock = store.tryChannelOrderLock(id);
      if (!lock) {
        return NextResponse.json(
          { error: 'Podium is updating this channel. Try pausing again in a moment.' },
          { status: 409 },
        );
      }
    }
    const pausedUntil = pause?.minutes === undefined ? null : Date.now() + pause.minutes * 60_000;
    if (paused) store.setChannelPause(id, pausedUntil);
    else store.clearChannelPause(id);
    return NextResponse.json({ channelId: id, paused, pausedUntil });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  } finally {
    lock?.release();
    store?.close();
  }
}

export async function POST(request: Request, context: Context) {
  const body = await readJson<{ minutes?: unknown }>(request, undefined, { allowEmpty: true });
  if (!body.ok) return NextResponse.json({ error: body.message }, { status: body.status });
  const minutes = body.value?.minutes;
  if (minutes === undefined) return setPause(context, {});
  if (
    typeof minutes !== 'number' ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > MAX_CHANNEL_PAUSE_MINUTES
  ) {
    return NextResponse.json(
      { error: 'Enter a pause duration from 1 minute to 30 days.' },
      { status: 400 },
    );
  }
  return setPause(context, { minutes });
}

export function DELETE(_request: Request, context: Context) {
  return setPause(context, null);
}
