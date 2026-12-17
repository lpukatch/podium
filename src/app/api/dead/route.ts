import { NextResponse } from 'next/server';
import { summarizeDead } from '@/lib/dead';
import { AFTER_EPG_START, currentProgrammes, Eligibility } from '@/lib/eligibility';
import { responseErrorText } from '@/lib/error-text';
import { readProgrammeGuide } from '@/lib/server/programme-guide';
import { config, groupPatterns, policies, snapshot } from '@/lib/server/state';
import type { DeadStreamRow } from '@/lib/store';
import { Store } from '@/lib/store';

export const dynamic = 'force-dynamic';

const GUIDE_WAIT_MS = 10_000;

async function readGuideForDeadView(cfg: ReturnType<typeof config>) {
  // Limit the wait for this response without stopping the shared guide refresh.
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readProgrammeGuide(cfg, { allowStale: false }),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), GUIDE_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Everything the dead view and the All-channels Dead chip read, in one round
 * trip: the folded dead list joined against the catalogue, with channel
 * attribution and provider tallies. The aggregation is `summarizeDead`'s --
 * this route is only the plumbing of snapshot + cache together, so the join
 * stays testable without a Dispatcharr behind it.
 */
export async function GET() {
  try {
    const snap = await snapshot();
    const cfg = config();

    // Cache unavailable is not fatal, exactly as /api/preview reads it: the
    // catalogue half still answers, with the flag saying why the list is
    // empty rather than letting an empty list claim nothing is dead.
    let store: Store | null = null;
    let rows: DeadStreamRow[] = [];
    let cacheUnavailable = false;
    try {
      store = new Store(cfg.dbPath);
      rows = store.deadStreams();
    } catch {
      cacheUnavailable = true;
    } finally {
      store?.close();
    }

    const deadIds = new Set(rows.map((row) => row.streamId));
    const eligibility = new Eligibility(policies(), undefined, groupPatterns());
    const names = new Map(snap.groups.map((group) => [group.id, group.name]));
    const scheduled = snap.channels
      .filter((channel) => channel.streams.some((id) => deadIds.has(id)))
      .map((channel) => ({
        channel,
        policy: eligibility.policyFor(channel.groupId, names.get(channel.groupId ?? -1)),
      }))
      .filter(({ policy }) => policy.mode === AFTER_EPG_START);

    const guide = scheduled.length > 0 ? await readGuideForDeadView(cfg) : [];
    const now = new Date();
    const programmes = currentProgrammes(guide ?? [], now);
    const liveSince = new Map<number, number | null>();
    for (const { channel, policy } of scheduled) {
      const programme = programmes.get(channel.tvgId);
      if (!programme) continue;
      const start = programme.start.getTime();
      // The probe window may close while the game is still on. Use the
      // programme's end (already checked by currentProgrammes), not that cutoff.
      const waiting = now.getTime() < start + policy.graceMinutes * 60_000;
      liveSince.set(
        channel.id,
        waiting || (policy.requireLive && !programme.isLive) ? null : start,
      );
    }

    return NextResponse.json({
      ...summarizeDead(rows, snap, snap.fetchedAt, liveSince),
      cacheUnavailable,
      guideUnavailable: guide === null,
    });
  } catch (error) {
    return NextResponse.json(
      { error: 'Cannot read dead streams', detail: responseErrorText(error) },
      { status: 500 },
    );
  }
}
