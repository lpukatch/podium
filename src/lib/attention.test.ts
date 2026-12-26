import { describe, expect, it } from 'vitest';
import { type AttentionChannel, attentionFindings, groupAttentionFindings } from './attention';
import { TARGETED_SOAK_SECONDS } from './playback-reports';
import { Store } from './store';

const channel: AttentionChannel = {
  id: 123,
  groupId: 1,
  name: 'Match coverage',
  nextEventAt: 5_000,
  held: false,
  epgGap: false,
  assigned: [{ name: 'Primary', domain: 'a', status: 'down' }],
  alternatives: [],
};

describe('attention findings', () => {
  it('shows coverage without turning a scheduled hold into an outage', () => {
    expect(attentionFindings({ ...channel, held: true })).toEqual([]);
    expect(attentionFindings({ ...channel, held: true, epgGap: true })).toMatchObject([
      { group: 'coverage', kind: 'epg-gap' },
    ]);
    expect(attentionFindings(channel)).toMatchObject([
      { group: 'critical', kind: 'primary-down' },
      { group: 'coverage', kind: 'no-backup' },
    ]);
  });

  it('shows shared upstream exposure and independent candidates separately', () => {
    const findings = attentionFindings({
      ...channel,
      assigned: [
        { name: 'Primary', domain: 'a', status: 'usable', stalls: 2 },
        { name: 'Backup', domain: 'a', status: 'usable', stalls: 1 },
      ],
      alternatives: [{ name: 'Independent', domain: 'b', status: 'usable' }],
    });
    expect(findings).toMatchObject([
      {
        group: 'reliability',
        kind: 'stall',
        evidence: 'Primary: 2 playback stalls; Backup: 1 playback stall',
      },
      { group: 'reliability', kind: 'one-provider' },
      { group: 'recommendations', kind: 'diversify' },
    ]);
  });

  it('expires snoozes at the event and keeps suppression scoped to one finding', () => {
    const store = new Store(':memory:');
    try {
      store.updateAttentionHold('channel-a', 'stall', 5_000);
      store.updateAttentionHold('channel-a', 'loop', null);
      expect(store.attentionHolds(4_999).get('channel-a:stall')).toEqual({ until: 5_000 });
      expect(store.attentionHolds(5_000)).toEqual(new Map([['channel-a:loop', { until: null }]]));
      store.updateAttentionHold('channel-a', 'loop', undefined);
      expect(store.attentionHolds(5_000).size).toBe(0);
    } finally {
      store.close();
    }
  });

  it('groups a shared confirmed primary and prioritizes the channel with a usable alternative', () => {
    const stream = {
      id: 55,
      name: 'Shared feed',
      status: 'usable',
      content: [
        {
          kind: 'loop',
          label: 'Confirmed loop',
          observedAt: 1,
          expiresAt: 60_000,
          confirmed: true,
          evidence: 'Independent samples',
        },
      ],
    } as const;
    const primary = { ...stream, content: [...stream.content] };
    const onlySource = attentionFindings({ ...channel, assigned: [primary] });
    const withBackup = attentionFindings({
      ...channel,
      id: 456,
      assigned: [primary, { name: 'Backup', status: 'usable' }],
    });
    const groups = groupAttentionFindings([...onlySource, ...withBackup]);
    expect(groups[0]).toMatchObject([
      { channelId: 456, group: 'critical', content: { usableAlternative: true } },
      { channelId: 123, group: 'reliability', content: { usableAlternative: false } },
    ]);
    expect(onlySource.map(({ kind }) => kind)).toEqual(['loop', 'no-backup']);
    const exemptBackup = { ...primary, id: 56, name: 'Exempt backup', intentional: true };
    expect(attentionFindings({ ...channel, assigned: [primary, exemptBackup] })).toMatchObject([
      { group: 'critical', content: { usableAlternative: true } },
      { group: 'reliability', content: { intentional: true } },
    ]);
  });

  it('queues a recheck for the reserved sampler and records incorrect findings as feedback', () => {
    const store = new Store(':memory:');
    try {
      store.reportPlayback({ channelId: 1, streamId: 2, symptom: 'incorrect_content_finding' });
      expect(store.pendingSoaks()).toEqual([]);
      store.reportPlayback({ channelId: 1, streamId: 2, symptom: 'content_recheck' });
      const [request] = store.pendingSoaks();
      expect(request).toMatchObject({
        streamId: 2,
        source: 'diagnostic',
        reportedLoop: true,
        seconds: 240,
      });
      store.finishSoak(
        2,
        { heldMs: 1000, failedDials: 0, drops: 0, unreachable: false, stopped: false, legs: [] },
        request,
      );
      expect(store.playbackReports(1)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            symptom: 'incorrect_content_finding',
            status: 'suggested',
            result: undefined,
          }),
          expect.objectContaining({ symptom: 'content_recheck', status: 'complete' }),
        ]),
      );
      store.reportPlayback({ channelId: 1, streamId: 2, symptom: 'content_recheck' });
      expect(store.pendingSoaks()).toHaveLength(1);
      expect(
        store.playbackReports(1).filter(({ symptom }) => symptom === 'content_recheck'),
      ).toMatchObject([{ status: 'queued', occurrences: 2 }]);
      store.queueSoaks([{ streamId: 2, seconds: 10 }], 'now');
      const [urgent] = store.pendingSoaks();
      // The baseline run promotes the urgency but does not shorten the
      // queued diagnostic's instrument. The promotion clears the
      // reported-loop flag, so the row drains as an ordinary urgent job
      // and gives up the reported loop's serial sampler lane: it can run
      // while another serial soak holds the sampler and come back
      // sampler_busy instead of waiting its turn.
      expect(urgent).toMatchObject({ source: 'now', seconds: TARGETED_SOAK_SECONDS });
      expect(urgent?.reportedLoop).toBeUndefined();
    } finally {
      store.close();
    }
  });
});
