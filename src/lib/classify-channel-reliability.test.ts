import { describe, expect, it } from 'vitest';
import { matchesReliability } from './channel-reliability';
import { channelReliability } from './classify-channel-reliability';
import type { ProbeResult } from './probe';
import { DEFAULT_WEIGHTS } from './scoring';

const feed = (provider: number, alive: boolean | undefined) => ({
  provider,
  verdict:
    alive === undefined
      ? undefined
      : {
          alive,
          probedAt: 150,
          result: {
            alive,
            black: false,
            bitrateKbps: 5_000,
            height: 1080,
            width: 1920,
          } as ProbeResult,
        },
  longCheckAt: 120,
});
const classify = (streams: ReturnType<typeof feed>[]) =>
  channelReliability(7, streams, DEFAULT_WEIGHTS, false, 100, 100);

describe('channel reliability', () => {
  it('distinguishes measured failures, unmeasured feeds and uncertain outages', () => {
    expect(classify([feed(1, false)]).state).toBe('failed');
    expect(classify([feed(1, false), feed(2, undefined)]).state).toBe('awaiting');
    expect(matchesReliability(classify([feed(1, undefined)]), 'unmeasured')).toBe(true);
    expect(matchesReliability(classify([feed(1, false), feed(2, undefined)]), 'unmeasured')).toBe(
      false,
    );
  });

  it('counts independent providers and uses the primary slot for primary metrics', () => {
    expect(classify([feed(1, true), feed(1, true)]).state).toBe('degraded');
    expect(classify([feed(1, true), feed(2, true)]).state).toBe('healthy');
    const fallback = classify([feed(1, false), feed(2, true)]);
    expect(fallback.state).toBe('degraded');
    expect(fallback.metrics).toEqual(['single-feed', 'fresh-primary', 'long-check']);
  });

  it('does not count a policy hold as a failure or as eligible coverage', () => {
    const row = channelReliability(
      7,
      [feed(1, false)],
      DEFAULT_WEIGHTS,
      false,
      100,
      100,
      'missing-epg',
    );
    expect(row.state).toBe('missing-epg');
    expect(row.metrics).toEqual([]);
  });
});
