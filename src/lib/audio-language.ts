import type { ProbeResult } from './probe';

/** Match the base language, including ffprobe's ISO 639 aliases (e.g. `fre` and `fra`). */
export function normalizeAudioLanguage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const tag = value.trim().replaceAll('_', '-');
  if (!/^[a-z]{2,3}(?:-|$)/i.test(tag)) return undefined;
  try {
    const { language } = new Intl.Locale(tag);
    if (!['und', 'mul', 'mis', 'zxx'].includes(language)) return language;
  } catch {
    // Invalid tags are not evidence of a language.
  }
  return undefined;
}

export type AudioLanguageEvidence =
  | { status: 'match'; tag: string; trackNumber: number | null }
  | { status: 'non-match' | 'untagged' | 'unmeasured' | 'no-audio' };

export function audioLanguageEvidence(
  result: ProbeResult | undefined,
  preferred: string,
): AudioLanguageEvidence {
  if (!result?.alive) return { status: 'unmeasured' };
  const { audioTracks: tracks, audioLanguage: summary } = result;
  if (!tracks) {
    // Older probes only described one track. A positive match is useful;
    // a different summary language does not rule out a secondary track.
    return summary && normalizeAudioLanguage(summary) === preferred
      ? { status: 'match', tag: summary, trackNumber: null }
      : { status: 'unmeasured' };
  }
  if (tracks.length === 0) return { status: 'no-audio' };
  let hasUntagged = false;
  for (const [index, track] of tracks.entries()) {
    const tag = normalizeAudioLanguage(track.language);
    if (tag === preferred && track.language) {
      return { status: 'match', tag: track.language, trackNumber: index + 1 };
    }
    if (!tag) hasUntagged = true;
  }
  return { status: hasUntagged ? 'untagged' : 'non-match' };
}
