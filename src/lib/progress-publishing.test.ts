import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config';
import { RulesSource } from './rules-source';
import { Runner } from './runner';
import type { Progress } from './store';
import { Store } from './store';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('probe progress publishing', () => {
  it('bounds rapid writes, publishes the latest counters, and flushes phase transitions', () => {
    vi.useFakeTimers();
    const store = new Store(':memory:');
    try {
      const runner = new Runner({
        config: () => loadConfig({}),
        store,
        rules: new RulesSource('/tmp/no-podium-rules.json'),
      });
      const emit = (patch: Partial<Progress>) => Reflect.get(runner, 'emit').call(runner, patch);
      const writes = vi.spyOn(store, 'setProgress');
      emit({ phase: 'probing', probed: 0 });
      for (let probed = 1; probed <= 20; probed++) emit({ probed });
      expect(writes).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(250);
      expect(writes).toHaveBeenCalledTimes(2);
      expect(store.getProgress().probed).toBe(20);
      emit({ probed: 21 });
      emit({ phase: 'done', probed: 22 });
      expect(store.getProgress()).toMatchObject({ phase: 'done', probed: 22 });
      const count = writes.mock.calls.length;
      vi.advanceTimersByTime(500);
      expect(writes).toHaveBeenCalledTimes(count);
    } finally {
      store.close();
    }
  });
});

describe('pass failure publishing', () => {
  it.each([
    { error: new DOMException('request aborted', 'AbortError'), reason: 'cancelled' },
    { error: new DOMException('deadline elapsed', 'TimeoutError'), reason: 'timeout' },
    { error: new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }), reason: 'network' },
    { error: new Error('unrecognized failure mentions HTTP 503'), reason: 'unknown' },
    { status: 503, reason: 'upstream-server' },
    { status: 401, reason: 'upstream-auth' },
  ])('records $reason at the failure site', async ({ error, status, reason }) => {
    const store = new Store(':memory:');
    try {
      const runner = new Runner({
        config: () =>
          loadConfig({
            DISPATCHARR_URL: 'http://dispatcharr',
            DISPATCHARR_USERNAME: 'test',
            DISPATCHARR_PASSWORD: 'test',
          }),
        store,
        rules: new RulesSource('/tmp/no-podium-rules.json'),
      });
      vi.stubGlobal(
        'fetch',
        error
          ? vi.fn().mockRejectedValue(error)
          : vi.fn().mockResolvedValue(new Response('upstream response', { status })),
      );
      await expect(runner.runOnce()).rejects.toThrow();
      expect(store.recentRuns(1)[0]).toMatchObject({ outcome: 'failed', failure_reason: reason });
      expect(store.passReliability()[0]?.reasons).toEqual({ [reason]: 1 });
      expect(store.getProgress().message).not.toContain('upstream response');
    } finally {
      store.close();
    }
  });
});
