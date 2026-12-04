import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProbeResult } from './probe';
import { Store } from './store';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('store maintenance cadence', () => {
  const soak = {
    heldMs: 1000,
    drops: 0,
    failedDials: 0,
    unreachable: false,
    legs: [],
    stopped: false,
  };

  it('prunes orphaned soak summaries, including streams with no cached probe', () => {
    const store = new Store(':memory:');
    try {
      for (const id of [1, 2, 3]) store.recordSoakResult(id, soak);
      expect(store.pruneOutside(new Set())).toBe(0);
      expect(store.soakResults([1, 2, 3]).size).toBe(3);
      store.put(2, 'h', { alive: true } as ProbeResult);
      expect(store.pruneOutside(new Set([1]))).toBe(1);
      expect([...store.soakResults([1, 2, 3]).keys()]).toEqual([1]);
    } finally {
      store.close();
    }
  });

  it('expires old soak summaries on the maintenance cadence', () => {
    vi.useFakeTimers();
    const now = 1_800_000_000_000;
    vi.setSystemTime(now - 30 * 86_400_000);
    const store = new Store(':memory:');
    try {
      store.recordSoakResult(1, soak);
      vi.setSystemTime(now);
      store.recordSoakResult(2, soak);
      store.startRun('first');
      expect(store.soakResults([1, 2]).size).toBe(2);
      vi.advanceTimersByTime(60_000);
      store.startRun('second');
      expect(store.soakResults([1, 2]).size).toBe(2);
      vi.advanceTimersByTime(14 * 60_000);
      store.startRun('third');
      expect([...store.soakResults([1, 2]).keys()]).toEqual([2]);
    } finally {
      store.close();
    }
  });

  it('prunes with more retained IDs than the SQLite variable limit', () => {
    const store = new Store(':memory:');
    try {
      store.put(1, 'hash', { alive: true } as ProbeResult);
      store.put(33_001, 'hash', { alive: true } as ProbeResult);
      const keep = new Set(Array.from({ length: 33_000 }, (_, i) => i + 1));
      expect(store.pruneOutside(keep)).toBe(1);
      expect(store.variants(1, 'hash').size).toBe(1);
      expect(store.variants(33_001, 'hash').size).toBe(0);
    } finally {
      store.close();
    }
  });

  it('trims at boot and every 15 minutes while still counting every run', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const store = new Store(':memory:');
    try {
      const trim = vi.spyOn(store, 'trimQuality');
      store.startRun('first');
      vi.advanceTimersByTime(60_000);
      store.startRun('second');
      expect(trim).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(14 * 60_000);
      store.startRun('third');
      expect(trim).toHaveBeenCalledTimes(2);
      expect(store.recentRuns(10)).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  it('optimizes and passively checkpoints SQLite on the maintenance cadence', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const store = new Store(':memory:');
    const pragma = vi.spyOn(Database.prototype, 'pragma');
    try {
      store.startRun('first');
      expect(pragma.mock.calls.slice(-4).map(([statement]) => statement)).toEqual([
        'optimize',
        'wal_checkpoint(PASSIVE)',
        'page_count',
        'freelist_count',
      ]);

      const firstMaintenanceCalls = pragma.mock.calls.length;
      vi.advanceTimersByTime(60_000);
      store.startRun('second');
      expect(pragma).toHaveBeenCalledTimes(firstMaintenanceCalls);

      vi.advanceTimersByTime(14 * 60_000);
      store.startRun('third');
      expect(pragma.mock.calls.slice(-4).map(([statement]) => statement)).toEqual([
        'optimize',
        'wal_checkpoint(PASSIVE)',
        'page_count',
        'freelist_count',
      ]);
    } finally {
      store.close();
    }
  });

  it('warns when a WAL reader keeps a passive checkpoint from finishing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-store-maintenance-'));
    const path = join(dir, 'podium.db');
    const warn = vi.fn();
    const store = new Store(path, warn);
    const reader = new Database(path, { readonly: true });
    try {
      vi.useFakeTimers();
      vi.setSystemTime(1_700_000_000_000);
      store.startRun('initial');
      reader.exec('BEGIN');
      reader.prepare('SELECT count(*) FROM sqlite_schema').get();
      store.startRun('write-after-reader');
      vi.advanceTimersByTime(15 * 60_000);

      store.startRun('checkpoint-with-reader');

      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^sqlite wal_checkpoint incomplete: .* \(\d+ of \d+ WAL frames\)$/),
      );

      reader.exec('COMMIT');
      warn.mockClear();
      vi.advanceTimersByTime(15 * 60_000);
      store.startRun('checkpoint-after-reader');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      reader.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reclaims a large SQLite freelist during periodic maintenance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-store-maintenance-'));
    const path = join(dir, 'podium.db');
    const store = new Store(path);
    const db = (store as unknown as { db: Database.Database }).db;
    try {
      db.exec('CREATE TABLE vacuum_fixture (payload TEXT NOT NULL)');
      const insert = db.prepare('INSERT INTO vacuum_fixture (payload) VALUES (?)');
      db.transaction(() => {
        for (let index = 0; index < 300; index += 1) insert.run('x'.repeat(8192));
      })();
      db.exec('DELETE FROM vacuum_fixture');

      const freeBefore = db.pragma('freelist_count', { simple: true }) as number;
      expect(freeBefore).toBeGreaterThanOrEqual(256);

      store.startRun('compact-freelist');

      const freeAfter = db.pragma('freelist_count', { simple: true }) as number;
      expect(freeAfter).toBeLessThan(freeBefore);
      expect(db.pragma('temp_store', { simple: true })).toBe(2); // MEMORY
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { pageCount: 1_000, freePages: 255, belowThreshold: 'free page count' },
    { pageCount: 2_000, freePages: 299, belowThreshold: 'free ratio' },
  ])('skips compaction below the $belowThreshold threshold', ({ pageCount, freePages }) => {
    const store = new Store(':memory:');
    const db = (store as unknown as { db: Database.Database }).db;
    const originalPragma = db.pragma.bind(db);
    vi.spyOn(db, 'pragma').mockImplementation((statement, options) => {
      if (statement === 'page_count') return pageCount;
      if (statement === 'freelist_count') return freePages;
      return originalPragma(statement, options);
    });
    const exec = vi.spyOn(db, 'exec');

    try {
      store.startRun('skip-compaction');
      expect(exec).not.toHaveBeenCalledWith('VACUUM');
    } finally {
      store.close();
    }
  });

  it('continues a run when SQLite cannot compact its freelist', () => {
    const warn = vi.fn();
    const store = new Store(':memory:', warn);
    const db = (store as unknown as { db: Database.Database }).db;
    const originalPragma = db.pragma.bind(db);
    const originalExec = db.exec.bind(db);
    let vacuumTempStore: unknown;
    vi.spyOn(db, 'pragma').mockImplementation((statement, options) => {
      if (statement === 'page_count') return 2_000;
      if (statement === 'freelist_count') return 300;
      return originalPragma(statement, options);
    });
    vi.spyOn(db, 'exec').mockImplementation((statement) => {
      if (statement === 'VACUUM') {
        vacuumTempStore = db.pragma('temp_store', { simple: true });
        throw new Error('database busy');
      }
      return originalExec(statement);
    });

    try {
      expect(() => store.startRun('vacuum-busy')).not.toThrow();
      expect(store.recentRuns(10)).toHaveLength(1);
      expect(vacuumTempStore).toBe(1); // FILE
      expect(db.pragma('temp_store', { simple: true })).toBe(2); // MEMORY
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'sqlite compaction failed: Error: database busy',
      );
    } finally {
      store.close();
    }
  });

  it.each([
    {
      pragma: 'optimize',
      busyRow: false,
      warning: 'sqlite optimize failed: Error: database busy',
    },
    {
      pragma: 'wal_checkpoint(PASSIVE)',
      busyRow: true,
      warning: 'sqlite wal_checkpoint incomplete: reader or writer still busy (3 of 12 WAL frames)',
    },
    {
      pragma: 'page_count',
      busyRow: false,
      warning: 'sqlite compaction failed: Error: database busy',
    },
  ] as const)(
    'reports a $pragma maintenance issue without interrupting the run',
    ({ pragma, busyRow, warning }) => {
      const warn = vi.fn();
      const store = new Store(':memory:', warn);
      const db = (store as unknown as { db: Database.Database }).db;
      const originalPragma = db.pragma.bind(db);
      vi.spyOn(db, 'pragma').mockImplementation((statement, options) => {
        if (statement === pragma) {
          if (busyRow) return [{ busy: 1, log: 12, checkpointed: 3 }];
          throw new Error('database busy');
        }
        return originalPragma(statement, options);
      });

      try {
        expect(() => store.startRun('maintenance-failure')).not.toThrow();
        expect(store.recentRuns(10)).toHaveLength(1);
        expect(warn).toHaveBeenCalledExactlyOnceWith(warning);
      } finally {
        store.close();
      }
    },
  );

  it('retries maintenance after a failed transaction', () => {
    const store = new Store(':memory:');
    try {
      const trim = vi.spyOn(store, 'trimQuality').mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      expect(() => store.startRun('failed')).toThrow('disk full');
      store.startRun('retry');
      expect(trim).toHaveBeenCalledTimes(2);
      expect(store.recentRuns(10)).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});
