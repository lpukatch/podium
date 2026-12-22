import { describe, expect, it } from 'vitest';
import {
  countChannelOptions,
  DEFAULT_CHANNEL_VIEW,
  readChannelView,
  writeChannelView,
} from './channel-view';

describe('channel options', () => {
  it('does not count defaults or the visible status shortcut', () => {
    expect(countChannelOptions({ ...DEFAULT_CHANNEL_VIEW, filter: 'dead' })).toBe(0);
  });

  it('counts filters from reliability links and a zero-backup filter', () => {
    const view = readChannelView(
      new URLSearchParams('tab=all&reliability=multi-provider&disabled=1&backups=0'),
    );
    expect(view && countChannelOptions(view)).toBe(3);
  });
});

describe('channel view links', () => {
  it('round trips combined criteria and leaves navigation parameters alone', () => {
    const view = {
      ...DEFAULT_CHANNEL_VIEW,
      query: 'Sports',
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

  it('preserves an existing name filter alongside other criteria', () => {
    const params = new URLSearchParams('tab=all&q=Sports&backups=0');
    const view = { ...DEFAULT_CHANNEL_VIEW, query: 'Sports', backups: 0 };
    expect(readChannelView(params)).toEqual(view);
    expect(countChannelOptions(view)).toBe(2);
    writeChannelView(params, view);
    expect(params.toString()).toBe('tab=all&q=Sports&backups=0');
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
