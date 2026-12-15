import { describe, expect, it } from 'vitest';
import { type AttentionChannel, attentionFindings } from './attention';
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
        { name: 'Backup', domain: 'a', status: 'usable' },
      ],
      alternatives: [{ name: 'Independent', domain: 'b', status: 'usable' }],
    });
    expect(findings).toMatchObject([
      { group: 'reliability', kind: 'stall' },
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
});
