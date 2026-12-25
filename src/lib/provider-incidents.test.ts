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
});
