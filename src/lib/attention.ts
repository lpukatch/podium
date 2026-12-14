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
  'no-backup': 'No usable backup',
  'unmeasured-backup': 'Backup coverage is unknown',
  'one-provider': 'One provider or shared upstream',
  'epg-gap': 'Programme guide gap',
  diversify: 'Independent backup available',
} as const;

export type AttentionKind = keyof typeof ATTENTION_KINDS;
export type AttentionGroup = keyof typeof ATTENTION_GROUPS;

export interface AttentionFinding {
  channelId: number;
  channel: string;
  groupId: number | null;
  kind: AttentionKind;
  group: AttentionGroup;
  evidence: string;
  nextEventAt?: number;
  hidden?: { until: number | null };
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
  name: string;
  domain?: string;
  status: 'unknown' | 'down' | 'degraded' | 'usable';
  stalls?: number;
  visual?: 'freeze' | 'loop';
  visualEvidence?: string;
}

export function attentionFindings(channel: AttentionChannel): AttentionFinding[] {
  const findings: AttentionFinding[] = [];
  const add = (group: AttentionGroup, kind: AttentionKind, evidence: string) =>
    findings.push({
      channelId: channel.id,
      channel: channel.name,
      groupId: channel.groupId,
      nextEventAt: channel.nextEventAt,
      group,
      kind,
      evidence,
    });

  if (channel.epgGap) add('coverage', 'epg-gap', 'No current programme for this channel.');
  if (channel.held) return findings;

  const [primary, ...backups] = channel.assigned;
  if (primary?.status === 'down') add('critical', 'primary-down', primary.name);
  if (primary?.status === 'degraded') add('reliability', 'primary-degraded', primary.name);
  for (const kind of ['stall', 'freeze', 'loop'] as const) {
    const evidence = channel.assigned
      .slice(0, 3)
      .filter((stream) => (kind === 'stall' ? stream.stalls : stream.visual === kind))
      .map((stream) =>
        kind === 'stall'
          ? `${stream.name}: ${stream.stalls} media gaps`
          : `${stream.name}: ${stream.visualEvidence}`,
      );
    if (evidence.length > 0) add('reliability', kind, evidence.join('; '));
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
    const candidates = [...usable, ...channel.alternatives];
    const alternative = candidates.find(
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
