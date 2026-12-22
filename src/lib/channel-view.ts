import { isReliabilityFilter, type ReliabilityFilter } from './channel-reliability';

export const CHANNEL_FILTERS = ['all', 'nomatch', 'regex', 'dead'] as const;
export const CHANNEL_SORTS = ['name', 'name-desc', 'assigned-desc'] as const;

export interface ChannelView {
  query: string;
  filter: (typeof CHANNEL_FILTERS)[number];
  group: number | 'ungrouped' | null;
  backups: number | null;
  reliability: ReliabilityFilter | null;
  sort: (typeof CHANNEL_SORTS)[number];
  showDisabled: boolean;
}

export const DEFAULT_CHANNEL_VIEW: ChannelView = {
  query: '',
  filter: 'all',
  group: null,
  backups: null,
  reliability: null,
  sort: 'name',
  showDisabled: false,
};

/** Count the active options in Filters & sort, excluding the visible status shortcuts. */
export function countChannelOptions(view: ChannelView): number {
  return [
    view.query.trim() !== '',
    view.group !== null,
    view.backups !== null,
    view.reliability !== null,
    view.sort !== DEFAULT_CHANNEL_VIEW.sort,
    view.showDisabled,
  ].filter(Boolean).length;
}

export const CHANNEL_VIEW_KEYS = [
  'q',
  'filter',
  'channelGroup',
  'backups',
  'reliability',
  'sort',
  'disabled',
];

const integer = (value: string) => {
  const number = /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) ? number : null;
};

export function readChannelView(params: URLSearchParams): ChannelView | null {
  const filter = CHANNEL_FILTERS.find((value) => value === (params.get('filter') ?? 'all'));
  const sort = CHANNEL_SORTS.find((value) => value === (params.get('sort') ?? 'name'));
  const rawGroup = params.get('channelGroup');
  const group = rawGroup === 'ungrouped' ? rawGroup : rawGroup && integer(rawGroup);
  const rawBackups = params.get('backups');
  const backups = rawBackups === null ? null : integer(rawBackups);
  const disabled = params.get('disabled');
  const reliability = params.get('reliability');
  if (
    !filter ||
    !sort ||
    (reliability !== null && !isReliabilityFilter(reliability)) ||
    (rawGroup !== null && (group === null || group === '' || group === 0)) ||
    (rawBackups !== null && backups === null) ||
    (disabled !== null && disabled !== '1')
  ) {
    return null;
  }
  return {
    query: params.get('q') ?? '',
    filter,
    group: group === '' ? null : group,
    backups,
    reliability,
    sort,
    showDisabled: disabled === '1',
  };
}

export function writeChannelView(params: URLSearchParams, view: ChannelView) {
  for (const key of CHANNEL_VIEW_KEYS) params.delete(key);
  if (view.query.trim()) params.set('q', view.query.trim());
  if (view.filter !== 'all') params.set('filter', view.filter);
  if (view.group !== null) params.set('channelGroup', String(view.group));
  if (view.backups !== null) params.set('backups', String(view.backups));
  if (view.reliability !== null) params.set('reliability', view.reliability);
  if (view.sort !== 'name') params.set('sort', view.sort);
  if (view.showDisabled) params.set('disabled', '1');
}
