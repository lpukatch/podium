export const PLAYBACK_SYMPTOMS = {
  buffering: 'Buffering or stalls',
  looping: 'Frozen or looping picture',
  blackout: 'Black screen',
  silence: 'Missing or silent audio',
  wrong_content: 'Wrong content',
  holding_screen: 'Holding screen during the broadcast',
  content_recheck: 'Content recheck requested',
  incorrect_content_finding: 'Incorrect content finding',
} as const;

export type PlaybackSymptom = keyof typeof PLAYBACK_SYMPTOMS;

export function isPlaybackSymptom(value: unknown): value is PlaybackSymptom {
  return typeof value === 'string' && Object.hasOwn(PLAYBACK_SYMPTOMS, value);
}

export const TARGETED_SOAK_SECONDS = 240;
export const REPORT_REPEAT_MS = 10 * 60_000;

export function queuesPlaybackDiagnostic(symptom: PlaybackSymptom): boolean {
  return symptom !== 'wrong_content' && symptom !== 'incorrect_content_finding';
}

export interface PlaybackReport {
  channelId: number;
  streamId: number | null;
  symptom: PlaybackSymptom;
}
