import { NextResponse } from 'next/server';
import { requireCredentials } from '@/lib/config';
import { DispatcharrClient, DispatcharrError } from '@/lib/dispatcharr';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { catalogueRows, withoutStream } from '@/lib/runner';
import { noteStreamOrder, config as serverConfig, snapshot } from '@/lib/server/state';
import { Store } from '@/lib/store';
import { ResponseTooLargeError } from '@/lib/upstream-body';

export const dynamic = 'force-dynamic';

function catalogueRefreshFailureReason(error: unknown): string {
  // Even a JSON parser error can quote the response. Log only the HTTP status
  // or a fixed label, never the raw error message or cause.
  if (error instanceof DispatcharrError) {
    return error.status === undefined ? 'Dispatcharr error' : `HTTP ${error.status}`;
  }
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof ResponseTooLargeError) return 'response too large';
  if (error instanceof SyntaxError) return 'invalid JSON';
  if (error instanceof TypeError) {
    const cause = error.cause;
    if (typeof cause === 'object' && cause !== null && 'code' in cause) {
      switch (cause.code) {
        case 'ECONNREFUSED':
        case 'ECONNRESET':
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
        case 'ETIMEDOUT':
        case 'UND_ERR_CONNECT_TIMEOUT':
          return cause.code;
      }
    }
    return 'network error';
  }
  return 'unexpected error';
}

/**
 * Drop one stream from a channel, leaving the order of the rest alone.
 *
 * The ✕ in the channel editor is a one-stream edit, so it must not post back
 * the order the page happens to be showing: that comes from a snapshot up to
 * five minutes old, and writing it would quietly undo whatever the worker
 * ranked in between. Reading the channel first and filtering one id out of what
 * Dispatcharr holds *now* removes exactly what was asked and nothing else.
 *
 * Group policy is not consulted. It decides when podium may reorder a channel
 * on its own; this is somebody pointing at one stream and saying "not this
 * one", which is the same authority that sets the policy in the first place.
 * The consensus panel sets blockIfAbsent so the same instruction can cover
 * a candidate that has not been assigned yet.
 */
export async function POST(request: Request, context: { params: Promise<{ channelId: string }> }) {
  const { channelId } = await context.params;
  const id = Number(channelId);
  if (!Number.isInteger(id)) {
    return NextResponse.json({ error: 'bad channel id' }, { status: 400 });
  }

  let store: Store | null = null;
  let orderLock: ReturnType<Store['tryChannelOrderLock']> = null;
  try {
    const parsed = await readJson<{ streamId?: number; blockIfAbsent?: boolean }>(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.message }, { status: parsed.status });
    }
    const body = parsed.value;
    const streamId = Number(body.streamId);
    if (!Number.isInteger(streamId)) {
      return NextResponse.json({ error: 'streamId must be an integer' }, { status: 400 });
    }

    const config = serverConfig();
    requireCredentials(config);
    if (config.PODIUM_DRY_RUN) {
      return NextResponse.json(
        { error: 'PODIUM_DRY_RUN is set; refusing to write' },
        { status: 409 },
      );
    }

    const client = new DispatcharrClient(config.DISPATCHARR_URL, {
      apiKey: config.DISPATCHARR_API_KEY,
      username: config.DISPATCHARR_USERNAME,
      password: config.DISPATCHARR_PASSWORD,
    });
    await client.login();
    store = new Store(config.dbPath);
    orderLock = store.tryChannelOrderLock(id);
    if (!orderLock) {
      return NextResponse.json(
        { error: 'Another order change is in progress for this channel. Try again.' },
        { status: 409 },
      );
    }
    const channel = await client.channel(id);
    if (!channel) {
      return NextResponse.json({ error: 'unknown channel' }, { status: 404 });
    }

    const previous = channel.streams ?? [];
    const order = withoutStream(previous, streamId);
    // Already gone -- somebody else removed it, or the click landed twice. The
    // caller wanted it off the channel and it is off the channel, so this is a
    // success with nothing to write.
    if (order.length === previous.length) {
      if (body.blockIfAbsent === true) {
        store.blockAssignment(id, streamId);
      }
      noteStreamOrder(id, previous, config.cataloguePath);
      return NextResponse.json({ status: 'unchanged', channelId: id, streamId, order: previous });
    }

    if (!orderLock.renew()) {
      return NextResponse.json(
        { error: 'The order change timed out. Try again.' },
        { status: 409 },
      );
    }
    await client.setStreamOrder(id, order);
    noteStreamOrder(id, order, config.cataloguePath);
    // Taking a stream off a channel is an instruction, not a ranking outcome:
    // record it so a later pass with PODIUM_AUTO_ASSIGN on does not assign the
    // very stream that was just removed. Written before the catalogue patch so
    // a crash in between leaves the block, not the resurrection.
    store.blockAssignment(id, streamId);
    // A cold snapshot may require a Dispatcharr crawl. If that fails, the
    // next full pass can refresh the metrics catalogue; the removal and its
    // assignment block have already succeeded.
    const snap = await snapshot().catch((error: unknown) => {
      console.warn(
        `${new Date().toISOString()} unassign channel ${id}: catalogue refresh failed (${catalogueRefreshFailureReason(error)})`,
      );
      return null;
    });
    if (snap) {
      store.updateChannelOrder(
        id,
        catalogueRows(
          { id, name: channel.name },
          order,
          new Map(snap.streams.map((s) => [s.id, s])),
          new Map(snap.providers.map((p) => [p.id, p.name])),
        ),
      );
    }

    return NextResponse.json({ status: 'removed', channelId: id, streamId, previous, order });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  } finally {
    orderLock?.release();
    store?.close();
  }
}
