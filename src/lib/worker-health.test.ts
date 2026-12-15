import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@/lib/config';
import { STALE_LOCK_MS, Store } from '@/lib/store';
import { VERSION } from './version';

vi.mock('@/lib/config', () => ({
  loadConfig: vi.fn(),
}));

vi.mock('@/lib/store', () => ({
  STALE_LOCK_MS: 120_000,
  Store: vi.fn(),
}));

type LockState = { owner: string; heartbeat: number } | null;

function prepareRoute(lockState: LockState) {
  vi.mocked(loadConfig).mockReturnValue({ dbPath: '/tmp/podium-health.sqlite' } as ReturnType<
    typeof loadConfig
  >);

  const store = {
    lockState: vi.fn(() => lockState),
    getProgress: vi.fn(() => ({ phase: 'paused' })),
    settings: vi.fn(() => ({ PODIUM_DRY_RUN: 'true' })),
    close: vi.fn(),
  };
  // biome-ignore lint/complexity/useArrowFunction: Store is mocked as a class constructor.
  vi.mocked(Store).mockImplementation(function () {
    return store as unknown as InstanceType<typeof Store>;
  });
  return store;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('GET /api/health/worker', () => {
  it('reports an active worker and its heartbeat age', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_800_000_000_000);
    const store = prepareRoute({ owner: 'worker', heartbeat: Date.now() - 30_000 });

    const { GET } = await import('../app/api/health/worker/route');
    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'ok',
      version: VERSION,
      worker: 'active',
      heartbeatAgeSeconds: 30,
    });
    expect(store.close).toHaveBeenCalledOnce();
    expect(store.getProgress).not.toHaveBeenCalled();
  });

  it('includes paused state and effective dry-run mode when requested by the UI', async () => {
    vi.stubEnv('PODIUM_ENABLE_WORKER', 'true');
    const store = prepareRoute({ owner: 'worker', heartbeat: Date.now() });
    const boot = { dbPath: '/tmp/podium-health.sqlite' } as ReturnType<typeof loadConfig>;
    vi.mocked(loadConfig).mockImplementation((env) => ({
      ...boot,
      PODIUM_DRY_RUN: env?.PODIUM_DRY_RUN === 'true',
    }));

    const { GET } = await import('../app/api/health/worker/route');
    const response = await GET(new Request('http://podium/api/health/worker?activity'));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ worker: 'active', paused: true, dryRun: true });
    expect(store.close).toHaveBeenCalledOnce();
  });

  it('reports an absent worker when there is no lock', async () => {
    prepareRoute(null);

    const { GET } = await import('../app/api/health/worker/route');
    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ worker: 'absent', heartbeatAgeSeconds: null });
  });

  it('reports a stale worker when its heartbeat has expired', async () => {
    prepareRoute({ owner: 'worker', heartbeat: Date.now() - STALE_LOCK_MS - 2_000 });

    const { GET } = await import('../app/api/health/worker/route');
    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ worker: 'stale' });
  });

  it('reports a disabled worker even when its lock is fresh', async () => {
    vi.stubEnv('PODIUM_ENABLE_WORKER', 'false');
    prepareRoute({ owner: 'worker', heartbeat: Date.now() });

    const { GET } = await import('../app/api/health/worker/route');
    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ worker: 'disabled', heartbeatAgeSeconds: 0 });
  });

  it('reports the route unavailable when it cannot open the worker store', async () => {
    vi.mocked(loadConfig).mockReturnValue({ dbPath: '/tmp/podium-health.sqlite' } as ReturnType<
      typeof loadConfig
    >);
    // biome-ignore lint/complexity/useArrowFunction: Store is mocked as a class constructor.
    vi.mocked(Store).mockImplementation(function () {
      throw new Error('database unavailable');
    });

    const { GET } = await import('../app/api/health/worker/route');
    const response = await GET();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'unknown',
      version: VERSION,
      worker: 'unknown',
      heartbeatAgeSeconds: null,
      detail: 'Error: database unavailable',
    });
    expect(Store).toHaveBeenCalledOnce();
  });

  it('reports the route unavailable when it cannot read the worker lock', async () => {
    const store = prepareRoute(null);
    store.lockState.mockImplementation(() => {
      throw new Error('database locked');
    });

    const { GET } = await import('../app/api/health/worker/route');
    const response = await GET();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'unknown',
      version: VERSION,
      worker: 'unknown',
      heartbeatAgeSeconds: null,
      detail: 'Error: database locked',
    });
    expect(store.close).toHaveBeenCalledOnce();
  });
});
