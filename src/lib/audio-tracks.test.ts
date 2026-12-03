import { describe, expect, it } from 'vitest';
import { audioLanguageEvidence, normalizeAudioLanguage } from './audio-language';
import { lastProbeFields, probeFields } from './last-probe';
import { DEAD, type ProbeResult, parsePayload } from './probe';
import { DEFAULT_STRATEGY, DEFAULT_WEIGHTS, type RankEntry, rank } from './scoring';
import { statsPayload } from './stats';

const multiTrack = (): ProbeResult => ({
  ...parsePayload({
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
      {
        index: 1,
        codec_type: 'audio',
        codec_name: 'aac',
        channels: 2,
        channel_layout: 'stereo',
        bit_rate: '96000',
        sample_rate: '48000',
        tags: { language: 'SPA' },
      },
      {
        index: 3,
        codec_type: 'audio',
        codec_name: 'ac3',
        channels: 6,
        channel_layout: '5.1(side)',
        bit_rate: '384000',
        sample_rate: '48000',
        tags: { language: 'eng' },
      },
      { index: 4, codec_type: 'subtitle', tags: { language: 'fra' } },
      { index: 5, codec_type: 'audio', codec_name: 'aac', tags: { language: 'und' } },
      { codec_type: 'audio', codec_name: 'mp2' },
    ],
  }),
  elapsedMs: 10,
  error: '',
});

describe('multi-track audio publication', () => {
  it('preserves source order and actual indices while keeping the richest-track summary', () => {
    const result = multiTrack();
    expect(result.audioTracks).toHaveLength(4);
    expect(result.audioTracks?.map((track) => track.index)).toEqual([1, 3, 5, undefined]);
    expect(result.audioLanguage).toBe('eng');
    expect(result.audioCodec).toBe('ac3');
    expect(result.audioChannels).toBe(6);
    expect(result.channelLayout).toBe('5.1(side)');
    expect(result.audioTracks?.[0]?.language).toBe('spa');
    expect(result.audioTracks?.[2]?.language).toBeUndefined();
    expect(result.audioTracks?.[3]?.language).toBeUndefined();
  });

  it('publishes Dispatcharr track layouts, languages and kbps after a cache round trip', () => {
    const result = JSON.parse(JSON.stringify(multiTrack())) as ProbeResult;
    const stats = statsPayload(result);
    expect(stats.audio_streams).toEqual([
      {
        index: 1,
        audio_language: 'spa',
        audio_codec: 'aac',
        audio_channels: 'stereo',
        audio_bitrate: 96,
        sample_rate: 48000,
      },
      {
        index: 3,
        audio_language: 'eng',
        audio_codec: 'ac3',
        audio_channels: '5.1',
        audio_bitrate: 384,
        sample_rate: 48000,
      },
      { index: 5, audio_codec: 'aac', audio_channels: '' },
      { audio_codec: 'mp2', audio_channels: '' },
    ]);
    expect(stats.audio_language).toBe('eng');
    expect(stats.audio_channels).toBe(6);
    expect(probeFields(result, DEFAULT_WEIGHTS).audioTracks).toEqual(result.audioTracks);
    expect(
      lastProbeFields({ result, alive: true, probedAt: 1 }, DEFAULT_WEIGHTS).lastAudioTracks,
    ).toEqual(result.audioTracks);
  });

  it('distinguishes older cached results from a measured absence of audio', () => {
    const old = { ...DEAD, alive: true, elapsedMs: 1, error: '' };
    expect(statsPayload(old)).not.toHaveProperty('audio_streams');
    expect(probeFields(old, DEFAULT_WEIGHTS).audioTracks).toBeNull();
    const silent = {
      ...parsePayload({ streams: [{ codec_type: 'video' }] }),
      elapsedMs: 1,
      error: '',
    };
    expect(statsPayload(silent).audio_streams).toEqual([]);
  });

  it('retains tracks for audio-only feeds and does not invent a language', () => {
    const result = parsePayload(
      { streams: [{ index: 0, codec_type: 'audio', codec_name: 'aac', channels: 2 }] },
      true,
    );
    expect(result.alive).toBe(true);
    expect(result.audioLanguage).toBeUndefined();
    expect(statsPayload({ ...result, elapsedMs: 1, error: '' }).audio_streams).toEqual([
      { index: 0, audio_codec: 'aac', audio_channels: 'stereo' },
    ]);
  });
});

describe('preferred audio language', () => {
  const strategy = { ...DEFAULT_STRATEGY, preferredAudioLanguage: 'es' };
  const matching = { ...multiTrack(), bitrateKbps: 6000 };
  const nonMatching = { ...matching, audioTracks: matching.audioTracks?.slice(1, 2) };
  const untagged = { ...matching, audioTracks: matching.audioTracks?.slice(1) };
  const entries = (...results: ProbeResult[]): RankEntry[] =>
    results.map((result, index) => ({
      streamId: index + 1,
      stepOrder: index,
      providerId: index + 1,
      result,
    }));

  it('normalizes equivalent tags, including regional and broadcast codes', () => {
    expect(['es', 'SPA', 'es_MX'].map(normalizeAudioLanguage)).toEqual(['es', 'es', 'es']);
    expect(['fr-CA', 'fre', 'fra'].map(normalizeAudioLanguage)).toEqual(['fr', 'fr', 'fr']);
    expect(normalizeAudioLanguage('und')).toBeUndefined();
    expect(normalizeAudioLanguage('English')).toBeUndefined();
  });

  it('reports a matching track even when the summary uses another language', () => {
    expect(matching.audioLanguage).toBe('eng');
    expect(audioLanguageEvidence(matching, 'es')).toEqual({
      status: 'match',
      tag: 'spa',
      trackNumber: 1,
    });
    expect(audioLanguageEvidence(matching, 'en')).toMatchObject({ trackNumber: 2 });
  });

  it('distinguishes a known non-match, missing tags and old probes without a track list', () => {
    expect(audioLanguageEvidence(nonMatching, 'es').status).toBe('non-match');
    expect(audioLanguageEvidence(untagged, 'es').status).toBe('untagged');
    const legacy = { ...matching, audioTracks: undefined };
    expect(audioLanguageEvidence(legacy, 'es').status).toBe('unmeasured');
    expect(audioLanguageEvidence(legacy, 'en')).toMatchObject({
      status: 'match',
      trackNumber: null,
    });
    expect(audioLanguageEvidence({ ...matching, audioTracks: [] }, 'es').status).toBe('no-audio');
  });

  it('promotes a comparable match and keeps the other feeds in their original order', () => {
    const slightlyBetter = { ...nonMatching, bitrateKbps: 6100 };
    const feeds = entries(slightlyBetter, untagged, matching);
    expect(rank(feeds, DEFAULT_STRATEGY)).toEqual([1, 2, 3]);
    expect(rank(feeds, strategy)).toEqual([3, 1, 2]);
  });

  it('still respects a large quality gap and explicit alias or provider priority', () => {
    const better = { ...nonMatching, height: 2160, width: 3840, bitrateKbps: 12000 };
    expect(rank(entries(better, matching), strategy)).toEqual([1, 2]);
    const feeds = entries(nonMatching, matching);
    expect(rank(feeds, { ...strategy, mode: 'alias' })).toEqual([1, 2]);
    expect(rank(feeds, { ...strategy, mode: 'provider', providerRank: new Map([[1, 0]]) })).toEqual(
      [1, 2],
    );
  });

  it('keeps the only healthy feed first even if the other feed matches the language', () => {
    for (const unhealthy of [
      { ...matching, alive: false },
      { ...matching, black: true },
      { ...matching, bitrateKbps: 200 },
      { ...matching, width: 1280, height: 720 },
    ]) {
      expect(
        rank(entries(unhealthy, nonMatching), {
          ...strategy,
          weights: { ...strategy.weights, minBitrateKbps: 500, minResolution: '1080p' },
        }),
      ).toEqual([2, 1]);
    }
  });
});
