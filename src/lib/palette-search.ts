import { wholeNumber } from './whole-number';

export const PALETTE_QUERY_LIMIT = 300;
export const CHANNEL_ACTIONS = ['check', 'soak', 'rules', 'history'] as const;
export type ChannelAction = (typeof CHANNEL_ACTIONS)[number];

export interface PaletteChannel {
  id: number;
  name: string;
  groupId: number | null;
  group: string;
  backups: number;
  alias?: string;
}

export interface PaletteStream {
  id: number;
  name: string;
  provider: string;
  group: string;
  channels: PaletteChannel[];
  channelCount: number;
}

export interface PaletteResults {
  channels: PaletteChannel[];
  providers: { id: number; name: string }[];
  streams: PaletteStream[];
  truncated: boolean;
  warning?: string;
}

const resolutions: Record<string, string> = {
  sd: 'sd',
  hd: 'hd',
  fhd: 'fhd',
  uhd: 'uhd',
  '4k': 'uhd',
  '480': 'sd',
  '576': 'sd',
  '720': 'hd',
  '1080': 'fhd',
  '2160': 'uhd',
};

export function parsePaletteQuery(query: string) {
  const terms: string[] = [];
  const providers: string[] = [];
  const groups: string[] = [];
  const states: string[] = [];
  const tiers: string[] = [];
  const backups: number[] = [];
  for (const match of query.matchAll(
    /(?:(is|provider|backups|resolution|group):)?(?:"((?:\\.|[^"\\])*)"|([^\s"]+))/gi,
  )) {
    const [, field, quoted, literal] = match;
    const value = (quoted?.replace(/\\(["\\])/g, '$1') ?? literal ?? '').trim().toLowerCase();
    switch (field?.toLowerCase()) {
      case 'provider':
        if (value) providers.push(value);
        else return { error: 'Enter a provider name after provider:.' };
        break;
      case 'group':
        if (value) groups.push(value);
        else return { error: 'Enter a group name after group:.' };
        break;
      case 'is':
        if (value === 'looping') return { error: 'Loop measurements are not available yet.' };
        if (!['dead', 'unstable', 'unmeasured'].includes(value))
          return { error: `Unknown status: ${value}.` };
        states.push(value);
        break;
      case 'resolution': {
        const tier = resolutions[value.replace(/(\d)[ip]$/, '$1')];
        if (typeof tier !== 'string') return { error: `Unknown resolution: ${value}.` };
        tiers.push(tier);
        break;
      }
      case 'backups': {
        const count = wholeNumber(value);
        if (count === null) return { error: 'Enter a backup count, for example backups:0.' };
        backups.push(count);
        break;
      }
      default:
        if (/^(is|provider|backups|resolution|group):$/.test(value))
          return { error: `Enter a value after ${value}` };
        if (value) terms.push(value);
    }
  }
  return { terms, providers, groups, states, tiers, backups };
}
