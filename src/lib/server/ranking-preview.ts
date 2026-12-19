import { NextResponse } from 'next/server';
import { replayCatalogueOrders } from '../catalogue-snapshot';
import { loadConfig } from '../config';
import { type SimulationScope, simulateRanking } from '../ranking-simulator';
import { readRulesFile } from '../rules';
import { resolveEnv } from '../settings';
import { Store } from '../store';
import { readProgrammeGuide } from './programme-guide';
import { cachedCatalogue, type Snapshot } from './state';

export function rankingPreviewRules(): Record<string, unknown> {
  return readRulesFile(loadConfig().rulesPath).doc as Record<string, unknown>;
}

export function rankingPreviewCatalogue() {
  return cachedCatalogue(loadConfig().cataloguePath);
}

export async function rankingPreview(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  {
    scope,
    settingsPatch,
    catalogue = rankingPreviewCatalogue(),
  }: {
    scope?: SimulationScope;
    settingsPatch?: Record<string, string | null>;
    catalogue?: Snapshot | null;
  } = {},
) {
  const boot = loadConfig();
  if (!catalogue) {
    return NextResponse.json(
      { error: 'No cached catalogue yet. Load the channel list and try the preview again.' },
      { status: 409 },
    );
  }
  const store = new Store(boot.dbPath, undefined, { readonly: true });
  try {
    const settings = store.settings();
    const config = loadConfig(resolveEnv(process.env, settings));
    const proposed = { ...settings };
    for (const [key, value] of Object.entries(settingsPatch ?? {})) {
      if (value === null) delete proposed[key];
      else proposed[key] = value;
    }
    const proposedConfig = settingsPatch ? loadConfig(resolveEnv(process.env, proposed)) : config;
    const guide =
      config.PODIUM_DEMOTE_CONTENT_FAULTS || proposedConfig.PODIUM_DEMOTE_CONTENT_FAULTS
        ? await readProgrammeGuide(config, { allowStale: false })
        : null;
    return store.withReadSnapshot(() => {
      const snapshot = {
        ...catalogue,
        channels: catalogue.channels.map((channel) => ({ ...channel })),
      };
      replayCatalogueOrders(snapshot, store);
      return NextResponse.json(
        simulateRanking(snapshot, store, config, before, after, { scope, proposedConfig, guide }),
      );
    });
  } finally {
    store.close();
  }
}
