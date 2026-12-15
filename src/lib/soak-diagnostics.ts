/** `true` is the format used by older saved results without a sampler name. */
export type SoakSamplerFailure = 'audio' | 'video' | 'both' | true;

export function describeSoakSamplerFailure(failure: SoakSamplerFailure): string {
  if (failure === 'both') return 'audio and video sampling unavailable';
  if (failure === true) return 'media sampling unavailable';
  return `${failure} sampling unavailable`;
}
