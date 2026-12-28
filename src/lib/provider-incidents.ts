type ProviderRoute = 'direct_probe' | 'proxy_probe' | 'direct_soak' | 'proxy_soak';
export type ProviderOutcome =
  'playable' | 'access_denied' | 'not_found' | 'rate_limited' | 'transport' | 'no_media';

export interface ProviderObservation {
  providerId: number;
  profileId: number;
  route: ProviderRoute;
  streamId: number;
  channelId: number;
  at: number;
  outcome: ProviderOutcome;
}

export const INCIDENT_WINDOW_MS = 30 * 60_000;
export const INCIDENT_HISTORY_MS = 8 * INCIDENT_WINDOW_MS;
const MIN_CHANNELS = 4;
const PROBE_RETRY_MS = 5 * 60_000;

export function providerRouteKey({
  providerId,
  profileId,
  route,
}: Pick<ProviderObservation, 'providerId' | 'profileId' | 'route'>): string {
  return `${providerId}:${profileId}:${route}`;
}

export function providerProbeRoute(providerId: number, profileId: number, proxied: boolean) {
  return {
    providerId,
    profileId: proxied ? 0 : profileId,
    route: proxied ? ('proxy_probe' as const) : ('direct_probe' as const),
  };
}

export function providerFailure(error: string): Exclude<ProviderOutcome, 'playable'> {
  // ffmpeg names 400, 401, 403, 404 and -- on 7.1, the version this image
  // ships -- 429, so a real rate limit arrives as the literal code, mid-log
  // as "HTTP error 429 Too Many Requests" and as the final line "Server
  // returned 429 Too Many Requests". The folded "4XX Client Error, but not
  // one of 40{0,1,3,4}" is every other 4xx and is deliberately not a rate
  // limit: reading it as one paced probe routes because a provider answered
  // 408 or 410, stalling recovery probes on something that never recovers.
  const status =
    /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?: error)?|Server returned)\s+(401|403|404|429)\b/i.exec(
      error,
    )?.[1];
  if (status === '401' || status === '403') return 'access_denied';
  if (status === '404') return 'not_found';
  if (status === '429') return 'rate_limited';
  if (
    /\b(?:connection refused|connection timed out|network is unreachable|no route to host|temporary failure in name resolution)\b/i.test(
      error,
    )
  )
    return 'transport';
  return 'no_media';
}

function distinctChannels(rows: ProviderObservation[]) {
  const channels = new Map<number, ProviderObservation>();
  const streams = new Set<number>();
  for (const row of rows.toSorted((a, b) => b.at - a.at)) {
    if (streams.has(row.streamId)) continue;
    streams.add(row.streamId);
    if (!channels.has(row.channelId)) channels.set(row.channelId, row);
  }
  return [...channels.values()];
}

/** Compare like routes and count a repeated stream or channel once. */
export function providerIncidents(observations: ProviderObservation[], now: number) {
  const groups = new Map<string, ProviderObservation[]>();
  for (const row of observations) {
    if (row.at > now || row.at < now - INCIDENT_HISTORY_MS) continue;
    const key = providerRouteKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()]
    .flatMap((group) => {
      const windowStart = now - INCIDENT_WINDOW_MS;
      const recent = distinctChannels(group.filter((row) => row.at >= windowStart));
      if (recent.length < MIN_CHANNELS) return [];
      const prior = distinctChannels(group.filter((row) => row.at < windowStart));
      const { providerId, profileId, route } = recent[0]!;
      return (['access_denied', 'rate_limited', 'transport', 'no_media'] as const).flatMap(
        (cause) => {
          const affected = recent.filter((row) => row.outcome === cause);
          const baselineFailures = prior.filter((row) => row.outcome === cause).length;
          const rate = affected.length / recent.length;
          if (affected.length < MIN_CHANNELS || rate < 0.6) return [];
          if (prior.length >= MIN_CHANNELS && rate - baselineFailures / prior.length < 0.3)
            return [];
          const confirmedComparison = prior.length >= MIN_CHANNELS;
          return [
            {
              providerId,
              profileId,
              route,
              cause,
              checkedChannels: recent.length,
              affectedChannels: affected.length,
              firstAt: affected.at(-1)!.at,
              lastAt: affected[0]!.at,
              baselineChannels: prior.length,
              baselineFailures,
              confidence: cause !== 'no_media' && confirmedComparison ? 'elevated' : 'suspected',
              // Pace only explicit rate limits above a measured baseline, on routes
              // the regular probe worker can actually sample again.
              nextProbeAt:
                cause === 'rate_limited' &&
                confirmedComparison &&
                (route === 'direct_probe' || route === 'proxy_probe')
                  ? recent[0]!.at + PROBE_RETRY_MS
                  : null,
            },
          ] as const;
        },
      );
    })
    .sort((a, b) => b.affectedChannels - a.affectedChannels);
}
