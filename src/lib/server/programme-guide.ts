import type { Config } from '../config';
import { DispatcharrClient } from '../dispatcharr';
import type { EpgRow } from '../eligibility';
import { EpgCache } from '../epg-cache';

const cache = new EpgCache<EpgRow[]>();
const pending = new Map<string, Promise<EpgRow[] | null>>();

async function refresh(cfg: Config) {
  try {
    const client = new DispatcharrClient(cfg.DISPATCHARR_URL, {
      apiKey: cfg.DISPATCHARR_API_KEY,
      username: cfg.DISPATCHARR_USERNAME,
      password: cfg.DISPATCHARR_PASSWORD,
    });
    await client.login();
    const rows = (await client.epgWindow()) as EpgRow[];
    if (rows.length > 0) {
      cache.set(cfg.DISPATCHARR_URL, rows);
      return rows;
    }
  } catch {
    // A failed guide read does not prevent reports based on the probe cache.
  }
  return null;
}

export async function readProgrammeGuide(cfg: Config, { allowStale = true } = {}) {
  if (!cfg.hasCredentials) return null;
  const url = cfg.DISPATCHARR_URL;
  const cached = cache.fresh(url, cfg.PODIUM_EPG_TTL_MS);
  if (cached) return cached;
  let request = pending.get(url);
  if (!request) {
    request = refresh(cfg).finally(() => pending.delete(url));
    pending.set(url, request);
  }
  return (await request) ?? (allowStale ? cache.stale(url) : null);
}
