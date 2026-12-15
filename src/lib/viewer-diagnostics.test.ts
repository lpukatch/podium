import { describe, expect, it } from 'vitest';
import type { ConnectEvent } from './connect-events';
import { parseStatusPayload } from './dispatcharr';
import { viewerDiagnosticTargets } from './viewer-diagnostics';

const at = Date.parse('2026-12-14T18:00:00Z');
const channel = '63e6785c-3333-4455-8765-bafabafabafa';
const base: ConnectEvent = {
  event: 'stream_switch',
  channelKey: channel,
  channelId: null,
  streamId: 11,
  previousStreamId: 10,
  reason: 'buffering_timeout',
  receivedAt: at + 5000,
};

function sample(agent?: string) {
  const { channels } = parseStatusPayload(
    {
      channels: [
        {
          channel_id: channel,
          stream_id: 10,
          started_at: at / 1000 - 5,
          client_count: 1,
          clients: agent === undefined ? [] : [{ user_agent: agent }],
        },
      ],
    },
    undefined,
    { viewerEvidenceUserAgent: 'Podium-Probe/1' },
  );
  return { at, channels };
}

describe('Dispatcharr viewer diagnostic attribution', () => {
  it('queues the old stream on a switch and coalesces matching reconnect bursts', () => {
    const error: ConnectEvent = {
      ...base,
      event: 'channel_error',
      streamId: 10,
      previousStreamId: null,
    };
    expect(viewerDiagnosticTargets([base, error, base], sample('TV client'), at + 10000)).toEqual([
      10,
    ]);
  });

  it('does not treat ordinary stops, manual switches, or unattributed events as failures', () => {
    const events = [
      { ...base, reason: 'manual' },
      { ...base, previousStreamId: null },
      { ...base, previousStreamId: 12 },
      { ...base, event: 'channel_error', reason: 'client_disconnect', streamId: 10 } as const,
    ];
    expect(viewerDiagnosticTargets(events, sample('TV client'), at + 10_000)).toEqual([]);
    expect(viewerDiagnosticTargets([], sample('TV client'), at + 10_000)).toEqual([]);
  });

  it('requires fresh viewer evidence, and ignores Podium probes and clients without metadata', () => {
    for (const agent of [undefined, 'unknown', 'Podium-Probe/1']) {
      expect(viewerDiagnosticTargets([base], sample(agent), at + 10_000)).toEqual([]);
    }
    expect(viewerDiagnosticTargets([base], null, at + 10_000)).toEqual([]);
    expect(viewerDiagnosticTargets([base], sample('TV client'), at + 31_000)).toEqual([]);
    const old = { ...base, receivedAt: at - 1 };
    expect(viewerDiagnosticTargets([old], sample('TV client'), at + 10_000)).toEqual([]);
  });
});
