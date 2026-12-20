import { isDeepStrictEqual } from 'node:util';
import type { TeamarrClient, TeamarrRuleRow } from './teamarr-client';

export type TeamarrRuleClient = Pick<TeamarrClient, 'rules' | 'putRules'>;

export function sameRule(left: TeamarrRuleRow, right: TeamarrRuleRow): boolean {
  const withDefaults = (row: TeamarrRuleRow) => ({
    mode: 'priority',
    points: 0,
    condition: '',
    ...row,
  });
  return isDeepStrictEqual(withDefaults(left), withDefaults(right));
}

export function sameRuleSet(left: TeamarrRuleRow[], right: TeamarrRuleRow[]): boolean {
  return left.length === right.length && left.every((row, index) => sameRule(row, right[index]!));
}

/**
 * Call under the shared rule-write lease. Teamarr offers full replacement only;
 * the last read catches stale plans but cannot make an external editor atomic
 * with our PUT. On any uncertain result, never roll a snapshot back over it.
 */
export async function replaceTeamarrRules(
  client: TeamarrRuleClient,
  before: TeamarrRuleRow[],
  after: TeamarrRuleRow[],
  {
    canWrite,
    beforePut,
    readBefore = () => client.rules(),
  }: {
    canWrite: () => boolean;
    beforePut?: () => void;
    readBefore?: () => Promise<TeamarrRuleRow[] | null>;
  },
): Promise<'stale' | 'aborted' | 'verified' | 'unverified'> {
  if (!canWrite()) return 'aborted';
  const live = await readBefore();
  if (!live || !sameRuleSet(live, before)) return 'stale';
  if (!canWrite()) return 'aborted';
  beforePut?.();
  try {
    await client.putRules(after);
  } catch {
    // A timeout or failed response can follow a successful commit.
  }
  try {
    if (sameRuleSet(await client.rules(), after)) return 'verified';
  } catch {
    // Leave a durable intent for a later read when applicable.
  }
  return 'unverified';
}
