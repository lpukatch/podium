import { describe, expect, it } from 'vitest';
import { describeContent } from './content-display';
import { SOAK_CONTENT_EXPIRY_MS } from './soak-content';
import { emptySoakVideoCoverage } from './soak-visual';
import type { StoredSoakResult } from './store';

const observedAt = 100_000;
const expiresAt = observedAt + SOAK_CONTENT_EXPIRY_MS;
const coverage = {
  usableFrames: 52,
  sampledSeconds: 51,
  longestWindowSeconds: 51,
  maxTestedPeriodSeconds: 24,
};
const soak: StoredSoakResult = {
  streamId: 1,
  completedAt: observedAt,
  heldMs: 240_000,
  drops: 0,
  failedDials: 0,
  unreachable: false,
};

describe('content health display', () => {
  it('does not treat a legacy or skipped sample as clean', () => {
    expect(describeContent(soak, observedAt)).toEqual({
      status: 'Latest video check unverified',
      findings: [],
    });
    expect(
      describeContent(
        {
          ...soak,
          diagnostics: { videoCoverage: emptySoakVideoCoverage('sampler_reserved') },
        },
        observedAt,
      ).status,
    ).toBe('Latest video check unverified');
  });

  it('shows actual evidence for a legacy suspicion until it expires', () => {
    const legacy: StoredSoakResult = {
      ...soak,
      diagnostics: {
        visual: { kind: 'loop', periodSeconds: 12, confidence: 94 },
        videoCoverage: coverage,
      },
    };
    expect(describeContent(legacy, expiresAt - 1).findings).toMatchObject([
      {
        label: 'Suspected loop',
        expiresAt,
        evidence: expect.stringMatching(/12s; 94% frame match.*51\.0s/),
      },
    ]);
    expect(describeContent(legacy, expiresAt)).toEqual({
      status: 'Video check out of date',
      findings: [],
    });
  });

  it('keeps recovery pending until verification and never resurrects earlier findings', () => {
    const health = { lastObservedAt: observedAt, lastObservationId: 'earlier' };
    const latest: StoredSoakResult = {
      ...soak,
      diagnostics: { videoCoverage: coverage },
      previousVideo: {
        observationId: 'earlier',
        completedAt: observedAt - 100,
        visual: { kind: 'freeze', seconds: 25 },
        coverage,
      },
    };
    expect(
      describeContent(
        {
          ...latest,
          contentHealth: {
            ...health,
            state: 'recovering',
            freeze: {
              state: 'recovering',
              seconds: 25,
              observedAt,
              expiresAt,
              retryAt: observedAt + 2000,
            },
          },
        },
        observedAt,
      ).findings,
    ).toMatchObject([{ label: 'Freeze recovery pending' }]);
    expect(
      describeContent(
        {
          ...latest,
          contentHealth: {
            ...health,
            state: 'clear',
            clear: { observedAt, maxTestedPeriodSeconds: 24 },
          },
        },
        observedAt,
      ),
    ).toEqual({
      status: 'Recently checked: no active fault in the tested range',
      findings: [],
    });
  });

  it('labels an identified holding screen as viewer evidence and expires it separately', () => {
    expect(describeContent(undefined, expiresAt - 1, observedAt).findings).toMatchObject([
      { kind: 'holding-screen', label: 'Holding screen reported', observedAt, expiresAt },
    ]);
    expect(describeContent(undefined, expiresAt, observedAt).findings).toEqual([]);
  });

  it.each(['current', 'previous'] as const)(
    'does not revive expired confirmation from the %s sample',
    (which) => {
      const visual = { kind: 'loop', periodSeconds: 12, confidence: 94 } as const;
      const observation = { observationId: 'same', completedAt: expiresAt - 500, visual, coverage };
      const lastSoak = {
        ...soak,
        completedAt: observation.completedAt + 100,
        contentHealth: {
          state: 'unknown',
          lastObservedAt: observation.completedAt - 50,
          lastObservationId: observation.observationId,
        },
        ...(which === 'current'
          ? {
              observationId: observation.observationId,
              diagnostics: { videoCoverage: coverage, visual },
            }
          : { previousVideo: observation }),
      } satisfies StoredSoakResult;
      expect(describeContent(lastSoak, expiresAt).findings).toEqual([]);
    },
  );
});
