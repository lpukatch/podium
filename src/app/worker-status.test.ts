import { describe, expect, it } from 'vitest';
import { statusLabel } from './worker-status';

describe('worker status label', () => {
  it('distinguishes an unanswered request from a failed request', () => {
    expect(statusLabel(undefined)).toBe('Checking worker…');
    expect(statusLabel(null)).toBe('Worker status unavailable');
  });

  it.each([
    ['disabled', 'Worker disabled'],
    ['absent', 'Worker offline'],
    ['stale', 'Worker heartbeat stale'],
  ] as const)('reports %s even when the last recorded pass was paused', (worker, expected) => {
    expect(statusLabel({ worker, paused: true, dryRun: false })).toBe(expected);
  });

  it.each([
    [false, false, 'Active · Writing enabled'],
    [false, true, 'Active · Dry run'],
    [true, false, 'Paused · Writing enabled'],
    [true, true, 'Paused · Dry run'],
  ] as const)('combines paused=%s and dryRun=%s', (paused, dryRun, expected) => {
    expect(statusLabel({ worker: 'active', paused, dryRun })).toBe(expected);
  });
});
