import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { expect, it, vi } from 'vitest';
import { IDLE_PROGRESS, Store } from '@/lib/store';
import { GET } from './route';

it('serves summaries and safe labels for both live and recent failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-progress-'));
  vi.stubEnv('PODIUM_DATA_DIR', dir);
  vi.stubEnv('PODIUM_ENABLE_WORKER', 'true');
  const store = new Store(join(dir, 'podium.db'));
  try {
    const detail = '503: upstream response body';
    expect(store.acquireLock('worker').ok).toBe(true);
    store.startRun('failed-pass');
    store.finishRun('failed-pass', { error: detail, failureReason: 'upstream-server' });
    store.setProgress({
      ...IDLE_PROGRESS,
      phase: 'failed',
      runId: 'failed-pass',
      message: detail,
    });

    const response = GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.stats.reliability).toEqual(
      [1, 7].map((days) => ({
        days,
        completed: 1,
        failed: 1,
        failureRate: 1,
        lastFailureAt: expect.any(Number),
        reasons: { 'upstream-server': 1 },
      })),
    );
    expect(body.progress.message).toBe('Dispatcharr server error');
    expect(body.runs[0].error).toBe('Dispatcharr server error');
    expect(JSON.stringify(body)).not.toContain(detail);
  } finally {
    store.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
