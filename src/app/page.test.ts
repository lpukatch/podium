import { describe, expect, it } from 'vitest';
import {
  canonicalizeNavigation,
  commitAliasEdit,
  needsCatalogue,
  probeableChannelsForGroup,
  renameFilterKey,
  resolveChannelSelection,
  tabFromUrl,
} from './page';

describe('navigation links', () => {
  it.each([
    ['', 'stats'],
    ['search=provider%3Aexample', 'stats'],
    ['tab=groups', 'groups'],
    ['group=8', 'groups'],
    ['channel=7&action=history', 'groups'],
    ['tab=all&channel=7', 'all'],
    ['tab=settings&section=general', 'settings'],
    ['tab=backup', 'backup'],
    ['tab=streams', 'streams'],
    ['tab=history', 'history'],
    ['tab=toString', 'stats'],
  ])('resolves %s to %s', (query, expected) => {
    expect(tabFromUrl(new URLSearchParams(query))).toBe(expected);
  });

  it.each([
    ['tab=settings&section=ordering&search=example', 'tab=ranking&search=example'],
    ['tab=settings&section=stream-groups', 'tab=providers'],
    ['tab=settings&section=name-noise', 'tab=matching'],
    ['tab=settings&section=backup', 'tab=backup'],
    ['tab=stability', 'tab=dead&finding=playback'],
    ['tab=dead&group=8&channel=7&action=check', 'tab=groups&group=8&channel=7&action=check'],
  ])('updates the bookmarked URL %s to %s only once', (before, after) => {
    const params = new URLSearchParams(before);
    expect(canonicalizeNavigation(params)).toBe(true);
    expect(params.toString()).toBe(after);
    expect(canonicalizeNavigation(params)).toBe(false);
  });
});

describe('initial catalogue fetch', () => {
  it('defers it for independently backed monitoring and settings pages', () => {
    expect(needsCatalogue('progress')).toBe(false);
    expect(needsCatalogue('streams')).toBe(false);
    expect(needsCatalogue('history')).toBe(false);
    expect(needsCatalogue('settings')).toBe(false);
    expect(needsCatalogue('stats')).toBe(false);
    expect(needsCatalogue('groups')).toBe(true);
    expect(needsCatalogue('dead')).toBe(false);
    expect(needsCatalogue('quality')).toBe(true);
  });
});

const makeChannel = (
  overrides: Partial<Parameters<typeof probeableChannelsForGroup>[0]['rows'][0]>,
) => ({
  id: 1,
  name: 'Channel 1',
  tvgId: 'ch1',
  assigned: 0,
  matched: 0,
  aliases: [],
  contains: [],
  exclude: [],
  patterns: [],
  regexCount: 0,
  hasRule: false,
  ...overrides,
});

describe('probeableChannelsForGroup', () => {
  it('returns empty list for excluded (never) groups', () => {
    const channels = [makeChannel({ id: 1, hasRule: true }), makeChannel({ id: 2, assigned: 3 })];
    expect(probeableChannelsForGroup({ mode: 'never', rows: channels })).toEqual([]);
  });

  it('only returns channels with rules under "always" mode', () => {
    const channels = [
      makeChannel({ id: 1, hasRule: true }),
      makeChannel({ id: 2, hasRule: false, assigned: 5 }),
      makeChannel({ id: 3, hasRule: true }),
    ];
    const probeable = probeableChannelsForGroup({ mode: 'always', rows: channels });
    expect(probeable.map((c) => c.id)).toEqual([1, 3]);
  });

  it('includes channels with rules or assigned streams under "assigned" mode', () => {
    const channels = [
      makeChannel({ id: 1, hasRule: true, assigned: 0 }),
      makeChannel({ id: 2, hasRule: false, assigned: 2 }),
      makeChannel({ id: 3, hasRule: false, assigned: 0 }),
      makeChannel({ id: 4, hasRule: false, assignmentOnly: true }),
    ];
    const probeable = probeableChannelsForGroup({ mode: 'assigned', rows: channels });
    expect(probeable.map((c) => c.id)).toEqual([1, 2, 4]);
  });

  it('includes channels with rules or assigned streams under "after_epg_start" mode', () => {
    const channels = [
      makeChannel({ id: 1, hasRule: true, assigned: 0 }),
      makeChannel({ id: 2, hasRule: false, assigned: 3 }),
      makeChannel({ id: 3, hasRule: false, assigned: 0 }),
    ];
    const probeable = probeableChannelsForGroup({ mode: 'after_epg_start', rows: channels });
    expect(probeable.map((c) => c.id)).toEqual([1, 2]);
  });
});

describe('resolveChannelSelection', () => {
  const grouped = makeChannel({ id: 10 });
  const ungrouped = makeChannel({ id: 20 });
  const owner = {
    id: 2,
    name: 'Local channels',
    mode: 'assigned' as const,
    fromPattern: false,
    channels: 1,
    ruled: 0,
    matchedChannels: 0,
    links: 0,
    refreshQueuedAt: null,
    rows: [grouped],
  };
  const emptyGroup = { ...owner, id: 1, rows: [] };
  const groups = [emptyGroup, owner];

  it.each([1, 2, 99, null])('returns the loaded owner when the group hint is %s', (hint) => {
    expect(resolveChannelSelection(groups, [ungrouped], hint, grouped.id)).toEqual({
      group: owner,
      channel: grouped,
    });
  });

  it('uses ungrouped rows only when there is no group hint', () => {
    expect(resolveChannelSelection(groups, [ungrouped], 99, ungrouped.id)).toEqual({
      group: null,
      channel: null,
    });
    expect(resolveChannelSelection(groups, [ungrouped], null, ungrouped.id)).toEqual({
      group: null,
      channel: ungrouped,
    });
  });

  it('preserves the selected group when browsing without a channel', () => {
    expect(resolveChannelSelection(groups, [ungrouped], 1, null)).toEqual({
      group: emptyGroup,
      channel: null,
    });
  });
});

describe('commitAliasEdit', () => {
  const aliases = 'alpha\nbravo';

  it('keeps the alias when the blurred draft is empty', () => {
    expect(commitAliasEdit(aliases, 'alpha', '')).toEqual({ action: 'keep' });
  });

  it('keeps the alias when the blurred draft is only whitespace', () => {
    expect(commitAliasEdit(aliases, 'alpha', '   ')).toEqual({ action: 'keep' });
  });

  it('keeps the alias when the blurred draft collides with another alias', () => {
    expect(commitAliasEdit(aliases, 'alpha', 'bravo')).toEqual({ action: 'keep' });
  });

  it('collides on the trimmed draft, not the raw text', () => {
    expect(commitAliasEdit(aliases, 'alpha', ' bravo ')).toEqual({ action: 'keep' });
  });

  it('renames to the trimmed draft when the name is free', () => {
    expect(commitAliasEdit(aliases, 'alpha', '  charlie  ')).toEqual({
      action: 'rename',
      next: 'charlie',
    });
  });

  it('lets a draft restate the alias it started from', () => {
    expect(commitAliasEdit(aliases, 'alpha', 'alpha')).toEqual({ action: 'rename', next: 'alpha' });
  });
});

describe('renameFilterKey', () => {
  it('carries the entry from the old key to the new one', () => {
    expect(renameFilterKey({ alpha: ['g1'], bravo: ['g2'] }, 'alpha', 'charlie')).toEqual({
      bravo: ['g2'],
      charlie: ['g1'],
    });
  });

  it('overwrites an entry already sitting on the new key', () => {
    expect(renameFilterKey({ alpha: ['g1'], charlie: ['g9'] }, 'alpha', 'charlie')).toEqual({
      charlie: ['g1'],
    });
  });

  it('returns the same filters when the old key is absent', () => {
    const filters = { bravo: ['g2'] };
    expect(renameFilterKey(filters, 'alpha', 'charlie')).toBe(filters);
  });
});
