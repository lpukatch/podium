import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { Store } from '@/lib/store';

type Context = { params: Promise<{ channelId: string }> };

async function setPause(context: Context, minutes: number | null) {
  const { channelId } = await context.params;
  const id = Number(channelId);
  if (!/^\d+$/.test(channelId) || !Number.isSafeInteger(id) || id <= 0) {
    return NextResponse.json({ error: 'Invalid channel ID.' }, { status: 400 });
  }

  let store: Store | null = null;
  let lock: ReturnType<Store['tryChannelOrderLock']> = null;
  try {
    store = new Store(loadConfig().dbPath);
    if (minutes !== null) {
      // A successful pause must not race a write already in flight.
      lock = store.tryChannelOrderLock(id);
      if (!lock) {
        return NextResponse.json(
          { error: 'Podium is updating this channel. Try pausing again in a moment.' },
          { status: 409 },
        );
      }
    }
    const pausedUntil = minutes === null ? null : Date.now() + minutes * 60_000;
    store.setChannelPause(id, pausedUntil);
    return NextResponse.json({ channelId: id, pausedUntil });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  } finally {
    lock?.release();
    store?.close();
  }
}

export async function POST(request: Request, context: Context) {
  const body = await readJson<{ minutes?: unknown }>(request);
  if (!body.ok) return NextResponse.json({ error: body.message }, { status: body.status });
  const minutes = body.value?.minutes;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    return NextResponse.json(
      { error: 'Enter a pause duration from 1 to 1,440 minutes.' },
      { status: 400 },
    );
  }
  return setPause(context, minutes);
}

export function DELETE(_request: Request, context: Context) {
  return setPause(context, null);
}
