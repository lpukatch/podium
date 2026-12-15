import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { type ConnectStatusResponse, connectStatus } from '@/lib/connect-status';
import { resolveEnv } from '@/lib/settings';
import { parseSoakWindow } from '@/lib/soak-plan';
import { Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

export function GET() {
  let store: Store | null = null;
  try {
    store = new Store(loadConfig().dbPath);
    const config = loadConfig(resolveEnv(process.env, store.settings()));
    const activity = store.connectActivity();
    const state = connectStatus(config, activity.summary);
    const lastMatchedAt = store.lastViewerDiagnosticAt();
    const body: ConnectStatusResponse = {
      ...activity,
      state,
      enabled: config.PODIUM_CONNECT_EVENTS,
      stabilityEnabled: config.PODIUM_STABILITY,
      callbackUrl: config.PODIUM_CONNECT_URL,
      viewerDiagnostics: {
        state:
          state !== 'listening'
            ? 'disabled'
            : !parseSoakWindow(config.PODIUM_SOAK_WINDOW)
              ? 'needs-window'
              : !config.PODIUM_PROBE_CLIENT_USER_AGENT.trim()
                ? 'needs-probe-agent'
                : lastMatchedAt === null
                  ? 'waiting-for-evidence'
                  : 'confirmed',
        lastMatchedAt,
      },
    };
    return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Cannot read Connect activity' }, { status: 500 });
  } finally {
    store?.close();
  }
}

export function DELETE() {
  let store: Store | null = null;
  try {
    store = new Store(loadConfig().dbPath);
    store.resetConnectSyncErrors();
    return new NextResponse(null, { status: 204 });
  } catch {
    return NextResponse.json({ error: 'Cannot reset Connect sync error count' }, { status: 500 });
  } finally {
    store?.close();
  }
}
