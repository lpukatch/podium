import { NextResponse } from 'next/server';
import { responseErrorText } from '@/lib/error-text';
import { readJson } from '@/lib/http-body';
import {
  DEFAULT_PRIMARY_RETENTION,
  type PrimaryRetentionConfig,
  parsePrimaryRetention,
} from '@/lib/primary-retention-config';
import { DEFAULT_FAILOVER, type FailoverConfig, parseFailover } from '@/lib/provider-failover';
import {
  DEFAULT_WEIGHTS,
  type HdrPreference,
  NEW_INSTALL_AUDIO,
  NEW_INSTALL_HDR,
  NEW_INSTALL_HEVC_FACTOR,
  NEW_INSTALL_STABILITY,
  NEW_INSTALL_UHD_BITRATE_KBPS,
} from '@/lib/scoring';
import { rankingPreview, rankingPreviewRules } from '@/lib/server/ranking-preview';
import { ordering, readRulesDoc, snapshot, withRulesLock, writeRulesDoc } from '@/lib/server/state';

export const dynamic = 'force-dynamic';

/** The editable weight keys exposed in the UI (the bitrate floor has its own field). */
const WEIGHT_KEYS = ['resolution', 'bitrate', 'fps', 'codec', 'audio', 'hdr', 'stability'] as const;
type WeightKey = (typeof WEIGHT_KEYS)[number];

/**
 * The knobs that are not weights in [0, 1].
 *
 * `hevcBitrateFactor` is a multiplier and `uhdBitrateKbps` a bitrate, so
 * neither belongs on the weight sliders -- but both have to travel with the
 * block, because PUT replaces `ordering` wholesale. Left out of the payload
 * they would be silently reset to the inert defaults the first time anyone
 * saved the ranking form, quietly undoing what a new install was seeded with.
 */
interface ScaleKnobs {
  preferH265: boolean;
  /** Which HDR flavour the `hdr` weight rewards; `none` leaves the term neutral. */
  hdrPreference: HdrPreference;
  hevcBitrateFactor: number;
  uhdBitrateKbps: number;
  /**
   * Drops an hour past which a stream stops being fit to lead. 0 is off.
   *
   * A rate rather than a weight in [0, 1], so it belongs here beside the other
   * two scales rather than on the sliders -- and it travels for the same
   * reason they do: PUT replaces the block wholesale, so a knob left out of
   * the payload is silently reset the first time anyone saves the form.
   */
  maxDropsPerHour: number;
}

export interface OrderingResponse {
  mode: 'quality' | 'provider' | 'alias';
  providerPreference: string[];
  failover: FailoverConfig;
  primaryRetention: PrimaryRetentionConfig;
  weights: Record<WeightKey, number> & ScaleKnobs;
  defaults: Record<WeightKey, number> & ScaleKnobs;
  providers: { id: number; name: string }[];
}

/**
 * The ranking strategy and the provider list to pick preferences from.
 *
 * Mirrors the stream-groups route: a GET over the parsed rules `ordering` block
 * plus the live providers, a PUT that writes the block back through the shared
 * `readRulesDoc`/`writeRulesDoc` pair (which hot-reloads the worker).
 */
export async function GET() {
  try {
    const cfg = ordering();
    const snap = await snapshot();

    // Merge stored overrides over the built-in defaults so every input always
    // has a value to show, then keep only the editable keys.
    const merged = { ...DEFAULT_WEIGHTS, ...cfg.weights };
    const pick = (k: WeightKey) => merged[k];
    const weights = {
      resolution: pick('resolution'),
      bitrate: pick('bitrate'),
      fps: pick('fps'),
      codec: pick('codec'),
      audio: pick('audio'),
      hdr: pick('hdr'),
      stability: pick('stability'),
      preferH265: merged.preferH265,
      hdrPreference: merged.hdrPreference,
      hevcBitrateFactor: merged.hevcBitrateFactor,
      uhdBitrateKbps: merged.uhdBitrateKbps,
      maxDropsPerHour: merged.maxDropsPerHour,
    };
    const defaults = {
      resolution: DEFAULT_WEIGHTS.resolution,
      bitrate: DEFAULT_WEIGHTS.bitrate,
      fps: DEFAULT_WEIGHTS.fps,
      codec: DEFAULT_WEIGHTS.codec,
      // What a new install is seeded with, not the inert values that keep
      // upgrades still: "reset" should hand back what podium ships today.
      audio: NEW_INSTALL_AUDIO,
      hdr: NEW_INSTALL_HDR,
      stability: NEW_INSTALL_STABILITY,
      preferH265: DEFAULT_WEIGHTS.preferH265,
      hdrPreference: DEFAULT_WEIGHTS.hdrPreference,
      hevcBitrateFactor: NEW_INSTALL_HEVC_FACTOR,
      uhdBitrateKbps: NEW_INSTALL_UHD_BITRATE_KBPS,
      // Not seeded: "reset" restores what podium ships, and it ships the cliff
      // switched off. See NEW_INSTALL_STABILITY.
      maxDropsPerHour: DEFAULT_WEIGHTS.maxDropsPerHour,
    };

    return NextResponse.json({
      mode: cfg.mode,
      providerPreference: cfg.providerPreference,
      failover: cfg.failover ?? DEFAULT_FAILOVER,
      primaryRetention: cfg.primaryRetention ?? DEFAULT_PRIMARY_RETENTION,
      weights,
      defaults,
      providers: snap.providers.map((p) => ({ id: p.id, name: p.name })),
    } satisfies OrderingResponse);
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}

/**
 * Replace the `ordering` block wholesale.
 *
 * Deliberately does not call `snapshot()`: saving the strategy must not depend on
 * Dispatcharr being up. An unknown provider name is harmless -- `resolveOrdering`
 * simply maps nothing to it -- so the preference list is trimmed and de-duped
 * rather than validated against the live providers.
 */
export async function PUT(request: Request) {
  return withRulesLock(() => updateOrdering(request, false));
}

export async function POST(request: Request) {
  return updateOrdering(request, true);
}

async function updateOrdering(request: Request, preview: boolean) {
  try {
    // Malformed JSON is the client's mistake; the 400 says so before any
    // reading of the body can turn it into a 500 or, worse, a silent reset.
    // A body over the cap answers 413 at the read, not wherever the buffer
    // happened to give out.
    const parsed = await readJson<{
      mode?: string;
      providerPreference?: string[];
      failover?: unknown;
      primaryRetention?: unknown;
      weights?: Record<string, unknown>;
    }>(request);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.message }, { status: parsed.status });
    }
    const body = parsed.value;

    const mode: OrderingResponse['mode'] =
      body.mode === 'provider' || body.mode === 'alias' ? body.mode : 'quality';

    // PUT replaces the ordering block wholesale, so a payload the client
    // fumbled is indistinguishable from a deliberate reset. Absent fields keep
    // their documented fallbacks -- an older client that omits them leaves the
    // install on today's behaviour -- but a field that is *present* and the
    // wrong shape is a mistake worth naming, not folding away: the one thing
    // this route must never do is answer 200 with an ordering nobody asked
    // for. (A non-array providerPreference used to throw on .map and land in
    // the 500 catch; a non-object weights used to read as all-defaults.)
    if (
      body.providerPreference !== undefined &&
      (!Array.isArray(body.providerPreference) ||
        body.providerPreference.some((n) => typeof n !== 'string'))
    ) {
      return NextResponse.json(
        { error: 'providerPreference must be a list of names' },
        { status: 400 },
      );
    }
    if (
      body.weights !== undefined &&
      (typeof body.weights !== 'object' || body.weights === null || Array.isArray(body.weights))
    ) {
      return NextResponse.json({ error: 'weights must be an object' }, { status: 400 });
    }

    const providerPreference = [
      ...new Set((body.providerPreference ?? []).map((n) => String(n).trim()).filter(Boolean)),
    ];
    const failover = parseFailover(body.failover);
    if (failover.error) return NextResponse.json({ error: failover.error }, { status: 400 });
    const retention = parsePrimaryRetention(body.primaryRetention);
    if (retention.error) return NextResponse.json({ error: retention.error }, { status: 400 });

    const w = body.weights ?? {};
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    // These two fall back to the code defaults rather than to 0, which is not a
    // value either can take: a 0 factor would erase every HEVC stream's bitrate
    // and a 0 ceiling would divide by nothing. An older client that does not
    // send them leaves the install on today's behaviour instead of a broken one.
    const positive = (v: unknown, fallback: number) =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
    const weights = {
      resolution: num(w.resolution),
      bitrate: num(w.bitrate),
      fps: num(w.fps),
      codec: num(w.codec),
      audio: num(w.audio),
      hdr: num(w.hdr),
      stability: num(w.stability),
      // Strictly `true`, not `Boolean(...)`: the old coercion scored the
      // *string* "false" as truthy and switched the preference on, and a JSON
      // "false" is exactly what a fumbled checkbox sends.
      prefer_h265: w.preferH265 === true,
      hdr_preference:
        w.hdrPreference === 'hlg' || w.hdrPreference === 'pq' ? w.hdrPreference : 'none',
      hevc_bitrate_factor: positive(w.hevcBitrateFactor, DEFAULT_WEIGHTS.hevcBitrateFactor),
      uhd_bitrate_kbps: positive(w.uhdBitrateKbps, DEFAULT_WEIGHTS.uhdBitrateKbps),
      // `num`, not `positive`: 0 is a real value here and means "off", so the
      // fallback the other two need would make this knob impossible to clear.
      max_drops_per_hour: num(w.maxDropsPerHour),
    };

    const doc = preview ? rankingPreviewRules() : readRulesDoc();
    const existing = doc.ordering as
      | {
          primary_retention?: unknown;
          weights?: { min_bitrate_kbps?: unknown };
        }
      | undefined;
    const proposed = {
      ...doc,
      ordering: {
        mode,
        provider_preference: providerPreference,
        failover: failover.config,
        primary_retention:
          body.primaryRetention === undefined ? existing?.primary_retention : retention.config,
        weights: {
          // This explicit rules-file override is not editable from this form.
          ...weights,
          min_bitrate_kbps: existing?.weights?.min_bitrate_kbps,
        },
      },
    };
    if (preview) return rankingPreview(doc, proposed);
    writeRulesDoc(proposed);

    return NextResponse.json({ status: 'saved' });
  } catch (error) {
    return NextResponse.json({ error: responseErrorText(error) }, { status: 500 });
  }
}
