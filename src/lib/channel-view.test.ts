import { describe, expect, it } from 'vitest';
import { DEFAULT_CHANNEL_VIEW, readChannelView, writeChannelView } from './channel-view';

describe('channel view links', () => {
  it('round trips combined criteria and leaves navigation parameters alone', () => {
    const view = {
      ...DEFAULT_CHANNEL_VIEW,
      query: 'Sports & news',
      group: 42,
      backups: 0,
      filter: 'dead',
      reliability: 'multi-provider',
      sort: 'name-desc',
      showDisabled: true,
    } as const;
    const params = new URLSearchParams('tab=all&channel=7');
    writeChannelView(params, view);
    expect(readChannelView(params)).toEqual(view);
    expect(params.get('tab')).toBe('all');
    expect(params.get('channel')).toBe('7');
    writeChannelView(params, DEFAULT_CHANNEL_VIEW);
    expect(params.toString()).toBe('tab=all&channel=7');
  });

  it.each([
    'channelGroup=',
    'channelGroup=0',
    'channelGroup=-1',
    'backups=-1',
    'sort=other',
    'filter=unknown',
    'disabled=true',
  ])('does not silently drop unsupported criteria (%s)', (query) =>
    expect(readChannelView(new URLSearchParams(query))).toBeNull(),
  );
});
