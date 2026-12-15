import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { responseErrorText } from '@/lib/error-text';
import { resolveEnv } from '@/lib/settings';
import { STALE_LOCK_MS, Store } from '@/lib/store';
import { VERSION } from '@/lib/version';

export const dynamic = 'force-dynamic';

/** Detailed worker heartbeat for operators. Do not use this route for probes. */
export function GET(request?: Request) {
  let store: Store | null = null;
  try {
    const boot = loadConfig();
    store = new Store(boot.dbPath);
    const lock = store.lockState();
    const heartbeatAge = lock ? Date.now() - lock.heartbeat : null;
    const workerEnabled = process.env.PODIUM_ENABLE_WORKER !== 'false';
    const includeActivity = request && new URL(request.url).searchParams.has('activity');

    return NextResponse.json({
      status: 'ok',
      version: VERSION,
      worker: !workerEnabled
        ? 'disabled'
        : heartbeatAge === null
          ? 'absent'
          : heartbeatAge < STALE_LOCK_MS
            ? 'active'
            : 'stale',
      heartbeatAgeSeconds: heartbeatAge === null ? null : Math.round(heartbeatAge / 1000),
      ...(includeActivity && {
        paused: store.getProgress().phase === 'paused',
        dryRun: loadConfig(resolveEnv(process.env, store.settings())).PODIUM_DRY_RUN,
      }),
    });
  } catch (error) {
    return NextResponse.json(
      {
        status: 'unknown',
        version: VERSION,
        worker: 'unknown',
        heartbeatAgeSeconds: null,
        detail: responseErrorText(error),
      },
      { status: 503 },
    );
  } finally {
    store?.close();
  }
}
