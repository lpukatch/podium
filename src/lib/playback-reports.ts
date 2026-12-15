export const PLAYBACK_SYMPTOMS = {
  buffering: 'Buffering or stalls',
  looping: 'Frozen or looping picture',
  blackout: 'Black screen',
  silence: 'Missing or silent audio',
  wrong_content: 'Wrong content',
} as const;

export type PlaybackSymptom = keyof typeof PLAYBACK_SYMPTOMS;

export function isPlaybackSymptom(value: unknown): value is PlaybackSymptom {
  return typeof value === 'string' && Object.hasOwn(PLAYBACK_SYMPTOMS, value);
}

export const TARGETED_SOAK_SECONDS = 240;
export const REPORT_REPEAT_MS = 10 * 60_000;

export interface PlaybackReport {
  channelId: number;
  streamId: number | null;
  symptom: PlaybackSymptom;
}
