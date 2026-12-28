import { describe, expect, it } from 'vitest';
import {
  INCIDENT_WINDOW_MS,
  type ProviderObservation,
  providerFailure,
  providerIncidents,
} from './provider-incidents';

const now = 12 * INCIDENT_WINDOW_MS;
const sample = (
  channelId: number,
  fields: Partial<ProviderObservation> = {},
): ProviderObservation => ({
  channelId,
  streamId: channelId,
  providerId: 5,
  profileId: 0,
  route: 'proxy_soak',
  at: now - 60_000,
  outcome: 'no_media',
  ...fields,
});

describe('provider incidents', () => {
  it('keeps the #707 no-media proxy failures separate from playable direct checks', () => {
    const channels = [1, 2, 3, 4, 5];
    const failed = channels.flatMap((id) => [sample(id), sample(id), sample(id)]);
    const direct = channels.map((id) => sample(id, { route: 'direct_probe', outcome: 'playable' }));
    const alternative = channels.map((id) => sample(id, { providerId: 14, outcome: 'playable' }));
    const isolated404 = sample(6, { outcome: providerFailure('HTTP error 404 Not Found') });
    expect(providerIncidents([...failed, ...direct, ...alternative, isolated404], now)).toEqual([
      expect.objectContaining({
        providerId: 5,
        route: 'proxy_soak',
        cause: 'no_media',
        confidence: 'suspected',
        affectedChannels: 5,
        checkedChannels: 6,
      }),
    ]);
    expect(providerFailure('Invalid data found when processing input')).toBe('no_media');
    expect(providerFailure('HTTP error 302 Found')).toBe('no_media');
  });

  it('requires distinct channels and decays when fresh playable observations arrive', () => {
    const baseline = [1, 2, 3, 4].map((id) =>
      sample(id, { at: now - 2 * INCIDENT_WINDOW_MS, outcome: 'playable' }),
    );
    const accessDenied = providerFailure('Server returned 403 Forbidden');
    const failures = [1, 2, 3, 4].map((id) => sample(id, { outcome: accessDenied }));
    expect(providerIncidents([...baseline, ...failures], now)).toMatchObject([
      { cause: 'access_denied', confidence: 'elevated', affectedChannels: 4, baselineFailures: 0 },
    ]);
    expect(
      providerIncidents(
        failures.map((row) => ({ ...row, streamId: 1 })),
        now,
      ),
    ).toEqual([]);
    expect(
      providerIncidents(
        [...baseline, ...failures, sample(1, { at: now, outcome: 'playable' })],
        now,
      ),
    ).toEqual([]);
  });

  it('reads the rate limit in the error ffmpeg actually prints', () => {
    // ffmpeg names 400, 401, 403 and 404 and folds every other 4xx -- the
    // rate limit and the connection cap -- into the message below (the same
    // string deadReason buckets as client_error). A literal 429 is the rare
    // answer. Classification decides whether the route gets paced at all.
    expect(providerFailure('Server returned 4XX Client Error, but not one of 40{0,1,3,4}')).toBe(
      'rate_limited',
    );
    expect(providerFailure('Server returned 429 Too Many Requests')).toBe('rate_limited');
    // The named codes keep their own causes.
    expect(providerFailure('Server returned 401 Unauthorized')).toBe('access_denied');
    expect(providerFailure('Server returned 403 Forbidden')).toBe('access_denied');
    expect(providerFailure('Server returned 404 Not Found')).toBe('not_found');
    // A 400 is a bad request, not a rate limit, and neither is any 4xx the
    // text names explicitly.
    expect(providerFailure('Server returned 400 Bad Request')).toBe('no_media');
    expect(providerFailure('Server returned 410 Gone')).toBe('no_media');
  });

  it('paces a probe route whose provider answers with the folded rate-limit text', () => {
    // Observations recorded the way the runner records them -- the outcome is
    // providerFailure of real probe stderr -- must yield a nextProbeAt for
    // the selection loop to defer on. Before the fold was read, this route
    // classified as no_media and was probed at full speed throughout.
    const outcome = providerFailure('Server returned 4XX Client Error, but not one of 40{0,1,3,4}');
    const prior = [1, 2, 3, 4].map((id) =>
      sample(id, { at: now - 2 * INCIDENT_WINDOW_MS, route: 'direct_probe', outcome: 'playable' }),
    );
    const limited = [1, 2, 3, 4].map((id) => sample(id, { route: 'direct_probe', outcome }));
    expect(providerIncidents([...prior, ...limited], now)).toMatchObject([
      {
        cause: 'rate_limited',
        route: 'direct_probe',
        confidence: 'elevated',
        nextProbeAt: now - 60_000 + 5 * 60_000,
      },
    ]);
  });
});
