import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeadResponse } from '@/lib/dead';
import { AFTER_EPG_START, DEFAULT_POLICY } from '@/lib/eligibility';
import { GET } from './route';

const mocks = vi.hoisted(() => ({
  guide: vi.fn(),
  snapshot: vi.fn(),
  deadStreams: vi.fn(),
}));

vi.mock('@/lib/server/programme-guide', () => ({ readProgrammeGuide: mocks.guide }));
vi.mock('@/lib/server/state', () => ({
  config: () => ({ dbPath: ':memory:' }),
  groupPatterns: () => [{ ...DEFAULT_POLICY, mode: AFTER_EPG_START, pattern: '* | Auto' }],
  policies: () => new Map(),
  snapshot: mocks.snapshot,
}));
vi.mock('@/lib/store', () => ({
  Store: class {
    deadStreams = mocks.deadStreams;
    close() {}
  },
}));

const KICKOFF = new Date('2026-12-16T17:00:00Z');
const END = new Date('2026-12-16T21:00:00Z');

async function report(): Promise<DeadResponse> {
  const response = await GET();
  expect(response.status).toBe(200);
  return response.json();
}

describe('dead verdicts for scheduled events', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    mocks.snapshot.mockResolvedValue({
      fetchedAt: KICKOFF.getTime(),
      groups: [{ id: 2, name: 'Hockey | Auto' }],
      providers: [{ id: 1, name: 'Provider' }],
      streams: [1, 2, 3, 4].map((id) => ({ id, name: `Stream ${id}`, providerId: 1 })),
      channels: [
        { id: 10, name: 'Game', groupId: 2, tvgId: 'game', streams: [2, 1, 3] },
        { id: 20, name: '24-hour channel', groupId: null, streams: [3] },
      ],
    });
    mocks.deadStreams.mockReturnValue(
      [1, 2, 3, 4].map((streamId) => ({
        streamId,
        probedAt: KICKOFF.getTime() + (streamId === 2 ? -1 : 0),
        deadStreak: 1,
        result: streamId === 1 ? { alive: true, black: true } : { alive: false },
      })),
    );
    mocks.guide.mockResolvedValue([
      {
        tvg_id: 'game',
        start_time: '2026-12-16T15:00:00Z',
        end_time: KICKOFF.toISOString(),
        is_live: false,
      },
      {
        tvg_id: 'game',
        start_time: KICKOFF.toISOString(),
        end_time: END.toISOString(),
        is_live: true,
      },
      {
        tvg_id: 'game',
        start_time: END.toISOString(),
        end_time: '2026-12-17T00:00:00Z',
        is_live: false,
      },
    ]);
  });

  afterEach(() => vi.useRealTimers());

  it.each(['2026-12-16T16:00:00Z', '2026-12-16T17:04:59Z', END.toISOString()])(
    'hides event-only verdicts at %s but keeps shared and unassigned failures',
    async (time) => {
      vi.setSystemTime(new Date(time));
      const out = await report();
      expect(out.excludedEventStreams).toBe(2);
      expect(out.channels.map((channel) => channel.id)).toEqual([20]);
      expect(out.entries.map((entry) => entry.streamId)).toEqual([3, 4]);
      expect(out.entries[0]?.channels.map((channel) => channel.id)).toEqual([20]);
      expect(out.providers[0]).toMatchObject({ dead: 2, black: 0, streams: 4 });
    },
  );

  it('keeps failures checked during the game visible after the probe window has closed', async () => {
    vi.setSystemTime(new Date('2026-12-16T20:45:00Z'));
    const out = await report();
    expect(out.excludedEventStreams).toBe(1);
    expect(out.channels).toContainEqual(
      expect.objectContaining({ id: 10, deadCount: 2, servedFirstDead: false }),
    );
    expect(out.entries.find((entry) => entry.streamId === 1)?.channels[0]?.rank).toBe(2);
  });

  it.each([{ rows: [] }, { rows: null }])(
    'keeps verdicts visible when the guide cannot place the game ($rows)',
    async ({ rows }) => {
      mocks.guide.mockResolvedValue(rows);
      const out = await report();
      expect(out.guideUnavailable).toBe(rows === null);
      expect(out.excludedEventStreams).toBe(0);
      expect(out.channels.map((channel) => channel.id)).toEqual([10, 20]);
    },
  );

  it('returns cached verdicts after ten seconds if the guide is still loading', async () => {
    vi.setSystemTime(new Date('2026-12-16T16:00:00Z'));
    const guide = Promise.withResolvers<unknown>();
    mocks.guide.mockReturnValueOnce(guide.promise);

    const response = report();
    const completed = vi.fn();
    void response.then(completed);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(completed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(completed).toHaveBeenCalledOnce();
    const out = await response;

    expect(mocks.guide).toHaveBeenCalledWith(expect.anything(), { allowStale: false });
    expect(out.guideUnavailable).toBe(true);
    expect(out.excludedEventStreams).toBe(0);
    expect(out.entries.map((entry) => entry.streamId).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    guide.resolve([]);
  });
});
