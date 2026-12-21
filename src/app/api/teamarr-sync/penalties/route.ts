import { NextResponse } from 'next/server';
import { normaliseBaseUrl } from '@/lib/base-url';
import { loadConfig } from '@/lib/config';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import { cachedCatalogue } from '@/lib/server/state';
import { resolveEnv } from '@/lib/settings';
import { Store } from '@/lib/store';
import { requestPenaltyRecheck, teamarrPenaltiesEnabled } from '@/lib/teamarr-penalty-automation';

export const dynamic = 'force-dynamic';

/** Operator requests are stored for the worker. This route never writes Teamarr rules. */
export async function POST(request: Request) {
  const parsed = await readJson<{ action?: unknown; marker?: unknown }>(request);
  if (!parsed.ok) return NextResponse.json({ error: parsed.message }, { status: parsed.status });
  const { action, marker } = parsed.value;
  if (
    action !== 'recheck' &&
    action !== 'remove' &&
    action !== 'exempt' &&
    action !== 'unexempt' &&
    action !== 'clear'
  )
    return NextResponse.json({ error: 'Unknown penalty action.' }, { status: 400 });
  if (action !== 'clear' && typeof marker !== 'string') {
    return NextResponse.json({ error: 'A rule marker is required.' }, { status: 400 });
  }
  let store: Store | undefined;
  try {
    const boot = loadConfig();
    store = new Store(boot.dbPath);
    const config = loadConfig(resolveEnv(process.env, store.settings()));
    if (!config.PODIUM_TEAMARR_URL.trim()) {
      return NextResponse.json({ error: 'Teamarr is not configured.' }, { status: 409 });
    }
    const target = normaliseBaseUrl(config.PODIUM_TEAMARR_URL, 'Teamarr');
    const records = store.teamarrPenalties(target);
    if (action === 'clear') {
      store.suppressTeamarrPenalties(
        records.filter(({ state }) => state !== 'removed' && state !== 'conflict'),
        'remove',
      );
    } else {
      const row = records.find((record) => record.marker === marker);
      if (!row) return NextResponse.json({ error: 'Penalty no longer exists.' }, { status: 404 });
      if (action === 'remove' && row.state === 'conflict') {
        return NextResponse.json(
          { error: 'Podium cannot verify ownership of this rule. Review it in Teamarr.' },
          { status: 409 },
        );
      }
      if (action === 'recheck') {
        if (
          !teamarrPenaltiesEnabled(config) ||
          !requestPenaltyRecheck(store, row, cachedCatalogue(config.cataloguePath))
        ) {
          return NextResponse.json(
            { error: 'The penalty is no longer eligible for a recheck.' },
            { status: 409 },
          );
        }
        return NextResponse.json({ ok: true });
      }
      store.suppressTeamarrPenalties([row], action);
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  } finally {
    store?.close();
  }
}
