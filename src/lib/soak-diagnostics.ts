/** `true` is the format used by older saved results without a sampler name. */
export type SoakSamplerFailure = 'audio' | 'video' | 'both' | true;

export type SoakAccessDeniedStatus = 401 | 403;

export function describeSoakAccessDenial(status: SoakAccessDeniedStatus): string {
  return `Stream access denied (HTTP ${status})`;
}

export function describeSoakSamplerFailure(failure: SoakSamplerFailure): string {
  if (failure === 'both') return 'audio and video sampling unavailable';
  if (failure === true) return 'media sampling unavailable';
  return `${failure} sampling unavailable`;
}
