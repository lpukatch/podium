import type { ContentFinding } from './content-display';

export const ATTENTION_GROUPS = {
  critical: 'Critical',
  reliability: 'Reliability',
  coverage: 'Coverage',
  recommendations: 'Recommendations',
} as const;

export const ATTENTION_KINDS = {
  'primary-down': 'Primary is down',
  'primary-degraded': 'Primary is degraded',
  stall: 'Playback stalls',
  freeze: 'Suspected freeze',
  loop: 'Suspected loop',
  'holding-screen': 'Holding screen reported',
  'no-backup': 'No usable backup',
  'unmeasured-backup': 'Backup coverage is unknown',
  'one-provider': 'One provider or shared upstream',
  'epg-gap': 'Programme guide gap',
  diversify: 'Independent backup available',
} as const;

export type AttentionKind = keyof typeof ATTENTION_KINDS;
export type AttentionGroup = keyof typeof ATTENTION_GROUPS;
export type AttentionFilter = '' | 'playback' | AttentionKind;

const PLAYBACK_KINDS: ReadonlySet<AttentionKind> = new Set([
  'stall',
  'freeze',
  'loop',
  'holding-screen',
]);

export function readAttentionFilter(value: string | null): AttentionFilter {
  if (value === 'playback') return value;
  return value && Object.hasOwn(ATTENTION_KINDS, value) ? (value as AttentionKind) : '';
}

export function matchesAttentionFilter(kind: AttentionKind, filter: AttentionFilter): boolean {
  return filter === '' || (filter === 'playback' ? PLAYBACK_KINDS.has(kind) : kind === filter);
}

export interface AttentionFinding {
  channelId: number;
  channel: string;
  groupId: number | null;
  kind: AttentionKind;
  group: AttentionGroup;
  evidence: string;
  nextEventAt?: number;
  hidden?: { until: number | null };
  contentOrdering?: boolean;
  content?: ContentFinding & {
    streamId: number;
    stream: string;
    primary: boolean;
    usableAlternative: boolean;
    intentional: boolean;
  };
}

export interface AttentionChannel {
  id: number;
  name: string;
  groupId: number | null;
  held: boolean;
  epgGap: boolean;
  nextEventAt?: number;
  assigned: AttentionStream[];
  alternatives: AttentionStream[];
}

interface AttentionStream {
  id?: number;
  name: string;
  domain?: string;
  status: 'unknown' | 'down' | 'degraded' | 'usable';
  stalls?: number;
  content?: ContentFinding[];
  intentional?: boolean;
}

export function attentionFindings(channel: AttentionChannel): AttentionFinding[] {
  const findings: AttentionFinding[] = [];
  const add = (
    group: AttentionGroup,
    kind: AttentionKind,
    evidence: string,
    content?: AttentionFinding['content'],
  ) =>
    findings.push({
      channelId: channel.id,
      channel: channel.name,
      groupId: channel.groupId,
      nextEventAt: channel.nextEventAt,
      group,
      kind,
      evidence,
      ...(content && { content }),
    });

  if (channel.epgGap) add('coverage', 'epg-gap', 'No current programme for this channel.');
  if (channel.held) return findings;

  const [primary, ...backups] = channel.assigned;
  if (primary?.status === 'down') add('critical', 'primary-down', primary.name);
  if (primary?.status === 'degraded') add('reliability', 'primary-degraded', primary.name);
  const stalls = channel.assigned
    .slice(0, 3)
    .filter((stream) => stream.stalls)
    .map(
      (stream) =>
        `${stream.name}: ${stream.stalls} playback stall${stream.stalls === 1 ? '' : 's'}`,
    );
  if (stalls.length) add('reliability', 'stall', stalls.join('; '));

  const healthy = [...backups, ...channel.alternatives].some(
    (stream) =>
      stream.status === 'usable' &&
      !stream.content?.some(
        (finding) => !finding.referenceMatch && (finding.kind !== 'loop' || !stream.intentional),
      ),
  );
  for (const stream of channel.assigned) {
    if (stream.id === undefined) continue;
    for (const content of stream.content ?? []) {
      const isPrimary = stream === primary;
      const intentional = content.kind === 'loop' && Boolean(stream.intentional);
      add(
        isPrimary && healthy && content.confirmed && !intentional ? 'critical' : 'reliability',
        content.kind,
        content.evidence,
        {
          ...content,
          streamId: stream.id,
          stream: stream.name,
          primary: isPrimary,
          usableAlternative: healthy,
          intentional,
        },
      );
    }
  }

  const usable = backups.filter((stream) => stream.status === 'usable');
  if (usable.length === 0) {
    if (backups.some((stream) => stream.status === 'unknown')) {
      add('coverage', 'unmeasured-backup', 'Check the channel to measure its assigned backups.');
    } else {
      add('coverage', 'no-backup', 'No assigned backup has a usable verdict.');
    }
  }
  if (
    primary?.status === 'usable' &&
    primary.domain &&
    usable.length > 0 &&
    usable.every((stream) => stream.domain === primary.domain)
  ) {
    add('reliability', 'one-provider', 'The primary and all known usable backups share a source.');
  }
  if (
    primary?.status === 'usable' &&
    primary.domain &&
    !backups
      .slice(0, 2)
      .some(
        (stream) => stream.status === 'usable' && stream.domain && stream.domain !== primary.domain,
      )
  ) {
    const alternative = channel.alternatives.find(
      (stream) => stream.status === 'usable' && stream.domain && stream.domain !== primary.domain,
    );
    if (alternative) {
      add(
        'recommendations',
        'diversify',
        `${alternative.name} is a candidate. Preview ranking to compare it.`,
      );
    }
  }
  return findings;
}

export function groupAttentionFindings(findings: AttentionFinding[]) {
  const groups = new Map<string, AttentionFinding[]>();
  const priority = (finding: AttentionFinding) =>
    finding.content?.primary ? (finding.content.usableAlternative ? 2 : 1) : 0;
  for (const finding of [...findings].sort((a, b) => priority(b) - priority(a))) {
    const key = finding.content
      ? `${finding.kind}:stream:${finding.content.streamId}`
      : `${finding.kind}:channel:${finding.channelId}`;
    const group = groups.get(key);
    if (group) group.push(finding);
    else groups.set(key, [finding]);
  }
  return [...groups.values()];
}
