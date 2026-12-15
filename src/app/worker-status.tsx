'use client';

import { useEffect, useState } from 'react';

interface WorkerHealth {
  worker: 'active' | 'stale' | 'absent' | 'disabled';
  paused: boolean;
  dryRun: boolean;
}

export function statusLabel(health: WorkerHealth | null | undefined) {
  if (health === undefined) return 'Checking worker…';
  if (health === null) return 'Worker status unavailable';
  if (health.worker === 'disabled') return 'Worker disabled';
  if (health.worker === 'absent') return 'Worker offline';
  if (health.worker === 'stale') return 'Worker heartbeat stale';
  const mode = health.dryRun ? 'Dry run' : 'Writing enabled';
  return `${health.paused ? 'Paused' : 'Active'} · ${mode}`;
}

export function WorkerStatus({ onOpen }: { onOpen: () => void }) {
  const [health, setHealth] = useState<WorkerHealth | null>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const response = await fetch('/api/health/worker?activity', { signal: controller.signal });
        if (!response.ok) throw new Error('Worker health unavailable');
        const body: WorkerHealth = await response.json();
        if (!controller.signal.aborted) setHealth(body);
      } catch {
        if (!controller.signal.aborted) setHealth(null);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 10_000);
      }
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  return (
    <button
      type="button"
      title="Open live worker progress"
      onClick={onOpen}
      className="mt-1 rounded-full border border-[var(--color-line)] px-2 py-0.5 text-xs text-[var(--color-muted)] hover:border-[var(--color-accent)]"
    >
      {statusLabel(health)}
    </button>
  );
}
