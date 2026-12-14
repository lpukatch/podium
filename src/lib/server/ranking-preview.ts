import { NextResponse } from 'next/server';
import { replayCatalogueOrders } from '../catalogue-snapshot';
import { loadConfig } from '../config';
import { type SimulationScope, simulateRanking } from '../ranking-simulator';
import { readRulesFile } from '../rules';
import { resolveEnv } from '../settings';
import { Store } from '../store';
import { cachedCatalogue, type Snapshot } from './state';

export function rankingPreviewRules(): Record<string, unknown> {
  return readRulesFile(loadConfig().rulesPath).doc as Record<string, unknown>;
}

export function rankingPreviewCatalogue() {
  return cachedCatalogue(loadConfig().cataloguePath);
}

export function rankingPreview(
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
    return store.withReadSnapshot(() => {
      const snapshot = {
        ...catalogue,
        channels: catalogue.channels.map((channel) => ({ ...channel })),
      };
      replayCatalogueOrders(snapshot, store);
      const settings = store.settings();
      const config = loadConfig(resolveEnv(process.env, settings));
      const proposed = { ...settings };
      for (const [key, value] of Object.entries(settingsPatch ?? {})) {
        if (value === null) delete proposed[key];
        else proposed[key] = value;
      }
      const proposedConfig = settingsPatch ? loadConfig(resolveEnv(process.env, proposed)) : config;
      return NextResponse.json(
        simulateRanking(snapshot, store, config, before, after, { scope, proposedConfig }),
      );
    });
  } finally {
    store.close();
  }
}
