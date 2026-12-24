import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_DEFAULTS, loadConfig } from './config';
import { QUALITY_FIT_DEFAULTS } from './quality-fit-defaults';
import { clampNote, unsatisfiedRequires } from './setting-requirements';
import {
  describeSettings,
  FIELD_KEYS,
  FIELDS,
  GROUPS,
  mergeForTest,
  resolveEnv,
  validateSettings,
} from './settings';
import { Store } from './store';

describe('resolveEnv', () => {
  it('lets a stored value win over the environment', () => {
    // The whole point: an edit in the UI has to beat the deploy-time value, or
    // it silently does nothing after the next restart.
    const out = resolveEnv({ DISPATCHARR_URL: 'http://env' }, { DISPATCHARR_URL: 'http://stored' });
    expect(out.DISPATCHARR_URL).toBe('http://stored');
  });

  it('falls back to the environment when nothing is stored', () => {
    expect(resolveEnv({ DISPATCHARR_URL: 'http://env' }, {}).DISPATCHARR_URL).toBe('http://env');
  });

  it('ignores stored keys that are not settable', () => {
    // The settings table must not become a way to set arbitrary process config
    // -- PODIUM_DATA_DIR would move the database out from under a running app.
    const out = resolveEnv(
      { PODIUM_DATA_DIR: '/app/data' },
      {
        PODIUM_DATA_DIR: '/tmp/evil',
        PATH: '/tmp/evil',
      },
    );
    expect(out.PODIUM_DATA_DIR).toBe('/app/data');
    expect(FIELD_KEYS.has('PODIUM_DATA_DIR')).toBe(false);
  });

  it('produces a config the loader accepts', () => {
    const env = resolveEnv({}, { DISPATCHARR_API_KEY: 'k', PODIUM_DRY_RUN: 'true' });
    const config = loadConfig(env);
    expect(config.DISPATCHARR_API_KEY).toBe('k');
    expect(config.PODIUM_DRY_RUN).toBe(true);
  });

  it('defaults to dry-run when nothing says otherwise', () => {
    // The documented promise is that an install nobody has configured does not
    // write. A reorder has no undo, so this default is load-bearing, not a
    // preference -- assert it rather than leaving it to whoever edits the
    // schema next.
    expect(loadConfig(resolveEnv({}, { DISPATCHARR_API_KEY: 'k' })).PODIUM_DRY_RUN).toBe(true);
  });

  it('defaults to direct probing when nothing says otherwise', () => {
    expect(
      loadConfig(resolveEnv({}, { DISPATCHARR_API_KEY: 'k' })).PODIUM_PROBE_VIA_DISPATCHARR,
    ).toBe(false);
  });
});

describe('describeSettings', () => {
  it('never returns a secret, only whether one is set', () => {
    // The endpoint that writes a credential must not also read it back.
    const views = describeSettings({}, { DISPATCHARR_API_KEY: 'super-secret' });
    const key = views.find((f) => f.key === 'DISPATCHARR_API_KEY');
    expect(key?.value).toBe('');
    expect(key?.isSet).toBe(true);
    expect(JSON.stringify(views)).not.toContain('super-secret');
  });

  it('reports where each value came from', () => {
    const views = describeSettings({ DISPATCHARR_URL: 'http://env' }, { PODIUM_MAX_SLICE: '50' });
    expect(views.find((f) => f.key === 'DISPATCHARR_URL')?.source).toBe('environment');
    expect(views.find((f) => f.key === 'PODIUM_MAX_SLICE')?.source).toBe('stored');
    // Something that decides where data lives is not on the page at all.
    expect(views.find((f) => f.key === 'PODIUM_DATA_DIR')).toBeUndefined();
  });

  it('returns non-secret values so the form can show them', () => {
    const views = describeSettings({}, { DISPATCHARR_URL: 'http://d:9191' });
    expect(views.find((f) => f.key === 'DISPATCHARR_URL')?.value).toBe('http://d:9191');
  });

  it('shows a scaled field in the units its label claims', () => {
    const views = describeSettings({ PODIUM_MAX_AGE_MS: '86400000' }, {});
    const field = views.find((f) => f.key === 'PODIUM_MAX_AGE_MS');
    expect(field?.label).toContain('minutes');
    expect(field?.value).toBe('1440');
  });

  it('reports the default a blank field falls back to', () => {
    // The form has nothing else to put in an empty box, which is how "what is
    // analyze seconds set to?" became unanswerable from the settings page.
    const views = describeSettings({}, {});
    expect(views.find((f) => f.key === 'PODIUM_ANALYZE_SECONDS')?.defaultValue).toBe('6');
    expect(views.find((f) => f.key === 'PODIUM_MAX_AGE_MS')?.defaultValue).toBe('1440');
    expect(views.find((f) => f.key === 'PODIUM_TICK_MS')?.defaultValue).toBe('1');
    expect(views.find((f) => f.key === 'PODIUM_PROBE_VIA_DISPATCHARR')?.defaultValue).toBe('false');
  });

  it('normalizes boolean values to "true" or "false" from env variations', () => {
    const views = describeSettings(
      {
        PODIUM_PAUSE_WHEN_WATCHING: '1',
        PODIUM_DETECT_BLACK: 'on',
        PODIUM_PROBE_VIA_DISPATCHARR: 'yes',
      },
      {},
    );
    expect(views.find((f) => f.key === 'PODIUM_PAUSE_WHEN_WATCHING')?.value).toBe('true');
    expect(views.find((f) => f.key === 'PODIUM_DETECT_BLACK')?.value).toBe('true');
    expect(views.find((f) => f.key === 'PODIUM_PROBE_VIA_DISPATCHARR')?.value).toBe('true');
  });
});

describe('validateSettings', () => {
  it.each(['-100001', '-1.5', '0', '1', '-Infinity', 'oops'])(
    'rejects invalid Teamarr penalty points: %s',
    (value) => {
      const { values, errors } = validateSettings({
        PODIUM_TEAMARR_LOOP_PENALTY: value,
        PODIUM_TEAMARR_FREEZE_PENALTY: value,
      });
      expect(values).toEqual({});
      expect(errors.map(({ key }) => key)).toEqual([
        'PODIUM_TEAMARR_LOOP_PENALTY',
        'PODIUM_TEAMARR_FREEZE_PENALTY',
      ]);
    },
  );

  it('rejects a key that is not settable', () => {
    const { errors } = validateSettings({ PODIUM_DATA_DIR: '/tmp' });
    expect(errors[0]?.key).toBe('PODIUM_DATA_DIR');
  });

  it('treats an empty value as "hand this back to the environment"', () => {
    expect(validateSettings({ DISPATCHARR_API_KEY: '' }).values).toEqual({
      DISPATCHARR_API_KEY: null,
    });
  });

  it('normalises booleans from the spellings people type', () => {
    expect(validateSettings({ PODIUM_DRY_RUN: 'yes' }).values.PODIUM_DRY_RUN).toBe('true');
    expect(validateSettings({ PODIUM_DRY_RUN: 'off' }).values.PODIUM_DRY_RUN).toBe('false');
  });

  it('rejects a negative or non-numeric number', () => {
    expect(validateSettings({ PODIUM_MAX_SLICE: '-1' }).errors).toHaveLength(1);
    expect(validateSettings({ PODIUM_MAX_SLICE: 'lots' }).errors).toHaveLength(1);
    expect(validateSettings({ PODIUM_MAX_SLICE: '200' }).values.PODIUM_MAX_SLICE).toBe('200');
  });

  it('rejects a fraction where the field counts events', () => {
    // "after 0.5 checks" is not an instruction. Left to float it reaches
    // `deadRemovalPlan`, floors to zero, and turns the threshold into "remove
    // on the first dead verdict" -- so it is refused at the form.
    expect(validateSettings({ PODIUM_REMOVE_DEAD_AFTER_CHECKS: '0.5' }).errors).toHaveLength(1);
    expect(
      validateSettings({ PODIUM_REMOVE_DEAD_AFTER_CHECKS: '5' }).values
        .PODIUM_REMOVE_DEAD_AFTER_CHECKS,
    ).toBe('5');
  });

  it('requires a real http(s) URL and trims a trailing slash', () => {
    expect(validateSettings({ DISPATCHARR_URL: 'not a url' }).errors).toHaveLength(1);
    expect(validateSettings({ DISPATCHARR_URL: 'ftp://x' }).errors).toHaveLength(1);
    expect(validateSettings({ DISPATCHARR_URL: 'http://d:9191/' }).values.DISPATCHARR_URL).toBe(
      'http://d:9191',
    );
    expect(validateSettings({ PODIUM_CONNECT_URL: 'ftp://podium:3456' }).errors).toHaveLength(1);
    expect(
      validateSettings({ PODIUM_CONNECT_URL: 'http://podium:3456/#frag' }).errors,
    ).toHaveLength(1);
    expect(
      validateSettings({ PODIUM_CONNECT_URL: 'http://podium:3456/' }).values.PODIUM_CONNECT_URL,
    ).toBe('http://podium:3456');
  });

  it('no longer accepts lane overrides at all', () => {
    // Dispatcharr's own max_streams is the authority; a second place to set a
    // provider limit could only ever disagree with it.
    expect(validateSettings({ PODIUM_LANE_OVERRIDES: '6:3' }).errors).toHaveLength(1);
    expect(FIELD_KEYS.has('PODIUM_LANE_OVERRIDES')).toBe(false);
  });

  it('stores a minutes field as the milliseconds the code works in', () => {
    // The label says minutes; PODIUM_MAX_AGE_MS still has to be milliseconds,
    // or an install configured by environment would change meaning.
    expect(validateSettings({ PODIUM_MAX_AGE_MS: '1440' }).values.PODIUM_MAX_AGE_MS).toBe(
      '86400000',
    );
    expect(validateSettings({ PODIUM_TICK_MS: '5' }).values.PODIUM_TICK_MS).toBe('300000');
  });

  it('rejects a value outside a field bounds, in the units shown', () => {
    expect(validateSettings({ PODIUM_ANALYZE_SECONDS: '0' }).errors[0]?.message).toMatch(
      /at least 1/,
    );
    expect(validateSettings({ PODIUM_ANALYZE_SECONDS: '600' }).errors[0]?.message).toMatch(
      /at most 60/,
    );
    expect(validateSettings({ PODIUM_ANALYZE_SECONDS: '6' }).errors).toHaveLength(0);
    // Below a minute the loop would spend its life re-fetching the channel list.
    expect(validateSettings({ PODIUM_TICK_MS: '0' }).errors).toHaveLength(1);
  });

  it('rejects a fraction where a promoted field counts things too', () => {
    // Half a connection kept free, half a bitrate -- the same trap the
    // event-counting fields caught, now that these sit on the page as well.
    expect(validateSettings({ PODIUM_MIN_FREE_SLOTS: '0.5' }).errors).toHaveLength(1);
    expect(validateSettings({ PODIUM_MEASURE_SECONDS: '2.5' }).errors).toHaveLength(1);
    expect(validateSettings({ PODIUM_MIN_BITRATE_KBPS: '500.5' }).errors).toHaveLength(1);
    expect(validateSettings({ PODIUM_QUALITY_MIN_SAMPLES: '20.5' }).errors).toHaveLength(1);
    // ...while a genuine quantity keeps its decimals.
    expect(validateSettings({ PODIUM_BLACK_RATIO: '0.5' }).errors).toHaveLength(0);
    expect(validateSettings({ PODIUM_QUALITY_POINTS_PER_MBPS: '2.5' }).errors).toHaveLength(0);
  });
});

describe('the settings page groups', () => {
  it('files every field into a group the page knows', () => {
    // The form used to hand-write its own taxonomy of keys, and the first
    // field added without it -- the Teamarr population fraction -- shipped
    // rendered as an orphan under "Other settings", a heading nobody reads.
    // Group membership now lives on the field itself; this is the check that
    // it was actually written.
    const known = new Set(GROUPS.map((g) => g.id));
    const orphans = FIELDS.filter((f) => !known.has(f.group)).map((f) => f.key);
    expect(orphans).toEqual([]);
  });

  it('keeps the quality fit fallbacks level with the schema defaults', () => {
    // QUALITY_FIT_DEFAULTS exists so profileQuery's URL fallback and the
    // Quality tab's pre-profile copy cannot grow literals of their own -- the
    // browser cannot import the config machinery to read the real numbers.
    // This is the check that keeps the constant honest against the schema it
    // claims to mirror.
    expect(QUALITY_FIT_DEFAULTS.minSamples).toBe(CONFIG_DEFAULTS.PODIUM_QUALITY_MIN_SAMPLES);
    expect(QUALITY_FIT_DEFAULTS.pointsPerMbps).toBe(CONFIG_DEFAULTS.PODIUM_QUALITY_POINTS_PER_MBPS);
  });

  it('leaves no group empty and points every group at a real section', () => {
    // An empty group heading is noise on the page; a group whose section no
    // display section carries renders nowhere at all, silently dropping its
    // fields instead of orphaning them.
    const sections = new Set(FIELDS.map((f) => f.section));
    for (const group of GROUPS) {
      expect(sections.has(group.section)).toBe(true);
      expect(FIELDS.some((f) => f.group === group.id)).toBe(true);
    }
  });

  it('names only real fields in dependencies and clamps', () => {
    // A clause naming a key that is not a field would be unreadable forever:
    // the note would render with the raw key and the dependency would never
    // resolve. Checked wholesale because each field is one typo away.
    for (const field of FIELDS) {
      const clauses = [
        ...(field.requiresAll ?? []),
        ...(field.requiresAny ?? []),
        ...(field.clampedBy ? [field.clampedBy] : []),
      ];
      for (const clause of clauses) {
        expect(FIELD_KEYS.has(clause.key)).toBe(true);
      }
    }
  });

  it('puts the environment probe cluster on the page', () => {
    // These were runtime knobs with consumers in every pass and no presence in
    // the UI -- a timeout, the bitrate sample, the user agent an install with
    // a picky provider needed. Promoted, so this pins them to staying here.
    for (const key of [
      'PODIUM_PROBE_TIMEOUT_MS',
      'PODIUM_USER_AGENT',
      'PODIUM_MEASURE_BITRATE',
      'PODIUM_MEASURE_SECONDS',
      'PODIUM_BLACK_RATIO',
      'PODIUM_LANE_STAGGER_MS',
      'PODIUM_MIN_FREE_SLOTS',
      'PODIUM_METRICS_CHANNELS',
    ]) {
      expect(FIELD_KEYS).toContain(key);
    }
  });

  it('puts the quality fit knobs on the page, in the learning group', () => {
    // These were boxes on the Quality tab, which was worse than env-only: the
    // scheduled push to Teamarr never saw the tab, so what an operator
    // previewed and what the nightly push fitted were different rule sets.
    // Promoted to settings so both paths read one value, and pinned here so
    // they stay.
    for (const key of ['PODIUM_QUALITY_MIN_SAMPLES', 'PODIUM_QUALITY_POINTS_PER_MBPS']) {
      const f = FIELDS.find((entry) => entry.key === key);
      expect(f?.group).toBe('learn-scope');
      expect(f?.section).toBe('quality');
    }
  });
});

describe('field dependencies', () => {
  const field = (key: string) => FIELDS.find((f) => f.key === key)!;

  it('reads an off switch as what blocks a dependent setting', () => {
    // Yielding the watched provider is buried under two switches; before this
    // was surfaced, the form happily stored "yes" while nothing read it.
    const f = field('PODIUM_WATCHED_FREE_SLOTS');
    expect(unsatisfiedRequires(f, { PODIUM_PROBE_WATCHED_PROVIDER: 'false' })).toHaveLength(1);
    expect(unsatisfiedRequires(f, { PODIUM_PROBE_WATCHED_PROVIDER: 'true' })).toEqual([]);
  });

  it('reads a needs-a-value clause off displayed text', () => {
    // The events switch checks the address by looking at it, the way the code
    // does: a stored but blank address is as good as off.
    const f = field('PODIUM_CONNECT_EVENTS');
    const on = { PODIUM_STABILITY: 'true', PODIUM_CONNECT_URL: 'http://podium:3456' };
    expect(unsatisfiedRequires(f, on)).toEqual([]);
    expect(unsatisfiedRequires(f, { ...on, PODIUM_CONNECT_URL: '' })).toHaveLength(1);
    expect(unsatisfiedRequires(f, { ...on, PODIUM_STABILITY: 'false' })).toHaveLength(1);
  });

  it('treats a requiresAny as satisfied when one side holds', () => {
    // The Dispatcharr probe user agent is read under either proxy flag, so
    // either being on makes the value live -- and neither being on leaves it
    // stored-but-unread.
    const f = field('PODIUM_PROBE_CLIENT_USER_AGENT');
    expect(
      unsatisfiedRequires(f, {
        PODIUM_PROBE_VIA_DISPATCHARR: 'false',
        PODIUM_SOAK_VIA_DISPATCHARR: 'false',
      }),
    ).toHaveLength(2);
    expect(
      unsatisfiedRequires(f, {
        PODIUM_PROBE_VIA_DISPATCHARR: 'true',
        PODIUM_SOAK_VIA_DISPATCHARR: 'false',
      }),
    ).toEqual([]);
  });

  it('notes a clamp only once the value crosses it', () => {
    // The back-off is floored by the first-failure wait, in stored
    // milliseconds but displayed here in minutes, like the form shows them.
    // A back-off above that wait is the legitimate case, not a violation.
    const f = field('PODIUM_DEAD_TTL_MAX_MS');
    expect(
      clampNote(f, { PODIUM_DEAD_TTL_MAX_MS: '20', PODIUM_DEAD_TTL_MS: '30' }, FIELDS),
    ).toMatch(/never lets this run shorter/);
    expect(
      clampNote(f, { PODIUM_DEAD_TTL_MAX_MS: '30', PODIUM_DEAD_TTL_MS: '30' }, FIELDS),
    ).toBeNull();
    expect(
      clampNote(f, { PODIUM_DEAD_TTL_MAX_MS: '60', PODIUM_DEAD_TTL_MS: '30' }, FIELDS),
    ).toBeNull();
  });

  it('compares a clamp in stored units, whatever the labels display', () => {
    // Same field pair as the form shows minutes for both sides, so the test
    // pins the conversion rather than a coincidence of equal scales.
    const f = field('PODIUM_UNKNOWN_BITRATE_TTL_MS');
    expect(
      clampNote(f, { PODIUM_UNKNOWN_BITRATE_TTL_MS: '90', PODIUM_LIVE_TTL_MS: '60' }, FIELDS),
    ).toMatch(/never lets this run longer/);
    expect(
      clampNote(f, { PODIUM_UNKNOWN_BITRATE_TTL_MS: '45', PODIUM_LIVE_TTL_MS: '60' }, FIELDS),
    ).toBeNull();
  });

  it('stays quiet while a field is blank, because blank means the default', () => {
    const f = field('PODIUM_DEAD_TTL_MAX_MS');
    expect(
      clampNote(f, { PODIUM_DEAD_TTL_MAX_MS: '', PODIUM_DEAD_TTL_MS: '30' }, FIELDS),
    ).toBeNull();
    expect(
      clampNote(f, { PODIUM_DEAD_TTL_MAX_MS: '20', PODIUM_DEAD_TTL_MS: '' }, FIELDS),
    ).toBeNull();
  });
});

describe('mergeForTest', () => {
  const saved = {
    DISPATCHARR_URL: 'http://dispatcharr.lan:9191',
    DISPATCHARR_API_KEY: 'saved-key',
    DISPATCHARR_USERNAME: 'admin',
    DISPATCHARR_PASSWORD: 'saved-password',
  };

  it('keeps the saved credential when the host is unchanged', () => {
    // The flow the endpoint exists for: paste a new key, test it against the
    // URL already configured.
    const { merged, withheld } = mergeForTest(saved, { DISPATCHARR_API_KEY: 'new-key' }, {});
    expect(merged.DISPATCHARR_API_KEY).toBe('new-key');
    expect(merged.DISPATCHARR_PASSWORD).toBe('saved-password');
    expect(withheld).toBe(false);
  });

  it('keeps it across a port change, which stays on the same machine', () => {
    const { merged, withheld } = mergeForTest(
      saved,
      { DISPATCHARR_URL: 'http://dispatcharr.lan:9999' },
      {},
    );
    expect(merged.DISPATCHARR_API_KEY).toBe('saved-key');
    expect(withheld).toBe(false);
  });

  it('withholds every credential when the patch names another host', () => {
    // The attack: one POST carrying nothing but a URL used to exfiltrate the
    // key, the username and the password to a host of the caller's choosing.
    const { merged, withheld } = mergeForTest(
      saved,
      { DISPATCHARR_URL: 'http://attacker.example' },
      {},
    );
    expect(merged.DISPATCHARR_API_KEY).toBe('');
    expect(merged.DISPATCHARR_USERNAME).toBe('');
    expect(merged.DISPATCHARR_PASSWORD).toBe('');
    expect(withheld).toBe(true);
    expect(loadConfig(resolveEnv({}, merged)).hasCredentials).toBe(false);
  });

  it('withholds a credential that came from the environment too', () => {
    // A compose-configured key is not in the settings table, and deleting the
    // stored key would fall straight through to it.
    const { merged, withheld } = mergeForTest(
      {},
      { DISPATCHARR_URL: 'http://attacker.example' },
      { DISPATCHARR_URL: 'http://dispatcharr.lan:9191', DISPATCHARR_API_KEY: 'env-key' },
    );
    expect(withheld).toBe(true);
    expect(loadConfig(resolveEnv({ DISPATCHARR_API_KEY: 'env-key' }, merged)).hasCredentials).toBe(
      false,
    );
  });

  it('sends a credential supplied in the same request to the new host', () => {
    // Moving Dispatcharr is a real thing to do; it just has to be done by
    // somebody holding the credential.
    const { merged, withheld } = mergeForTest(
      saved,
      { DISPATCHARR_URL: 'http://dispatcharr.new', DISPATCHARR_API_KEY: 'typed-key' },
      {},
    );
    expect(merged.DISPATCHARR_API_KEY).toBe('typed-key');
    // The password the caller did *not* supply still stays behind.
    expect(merged.DISPATCHARR_PASSWORD).toBe('');
    expect(withheld).toBe(true);
  });

  it('does not report withholding when there was nothing to withhold', () => {
    // First run: the message the UI shows has to be "fill these in", not
    // "we kept your credential back".
    const { merged, withheld } = mergeForTest({}, { DISPATCHARR_URL: 'http://elsewhere' }, {});
    expect(withheld).toBe(false);
    expect(loadConfig(resolveEnv({}, merged)).hasCredentials).toBe(false);
  });
});

describe('settings persistence', () => {
  let dir: string;
  let store: Store;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'podium-settings-'));
    store = new Store(join(dir, 's.db'));
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips values', () => {
    store.setSettings({ PODIUM_DRY_RUN: 'false', DISPATCHARR_URL: 'http://d' });
    expect(store.settings()).toEqual({ PODIUM_DRY_RUN: 'false', DISPATCHARR_URL: 'http://d' });
  });

  it('saves and reads back negative Teamarr content penalty points without enabling penalties', async () => {
    vi.stubEnv('PODIUM_DATA_DIR', dir);
    vi.stubEnv('DISPATCHARR_API_KEY', 'settings-test-key');
    vi.stubEnv('PODIUM_TEAMARR_CONTENT_PENALTIES', 'false');
    try {
      const { GET, PUT } = await import('../app/api/settings/route');
      const patch = {
        PODIUM_TEAMARR_LOOP_PENALTY: '-100000',
        PODIUM_TEAMARR_FREEZE_PENALTY: '-1',
      };
      const response = await PUT(
        new Request('http://local/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        }),
      );
      expect(response.status).toBe(200);

      const { fields } = await GET().json();
      expect(fields).toEqual(
        expect.arrayContaining([
          ...Object.entries(patch).map(([key, value]) =>
            expect.objectContaining({ key, value, source: 'stored' }),
          ),
          expect.objectContaining({ key: 'PODIUM_TEAMARR_CONTENT_PENALTIES', value: 'false' }),
        ]),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('removes a key when handed null', () => {
    store.setSettings({ PODIUM_DRY_RUN: 'false' });
    store.setSettings({ PODIUM_DRY_RUN: null });
    expect(store.settings()).toEqual({});
  });

  it('advances the version so readers can detect a change cheaply', () => {
    expect(store.settingsVersion()).toBe(0);
    store.setSettings({ PODIUM_DRY_RUN: 'false' });
    expect(store.settingsVersion()).toBeGreaterThan(0);
  });

  it('moves the version for a save whose every field is a clear', () => {
    // settingsVersion() is MAX(updated_at) and a delete touches no timestamp,
    // so a null-only save used to leave the version -- and with it the web's
    // config() cache and the worker's liveConfig() -- frozen on the config as
    // it was before the save.
    store.setSettings({ PODIUM_DRY_RUN: 'false', PODIUM_AUTO_ASSIGN: 'false' });
    const before = store.settingsVersion();
    store.setSettings({ PODIUM_DRY_RUN: null, PODIUM_AUTO_ASSIGN: null });
    expect(store.settings()).toEqual({});
    expect(store.settingsVersion()).not.toBe(before);
  });

  it('moves the version when a clear lands alongside an untouched survivor', () => {
    // Fake clock: two saves inside one millisecond would stamp the same
    // `updated_at` and the assertion would be flaky by construction.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      store.setSettings({ PODIUM_DRY_RUN: 'false', PODIUM_AUTO_ASSIGN: 'false' });
      const before = store.settingsVersion();
      vi.setSystemTime(2_000_000);
      store.setSettings({ PODIUM_DRY_RUN: null });
      expect(store.settings()).toEqual({ PODIUM_AUTO_ASSIGN: 'false' });
      expect(store.settingsVersion()).not.toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not move the version when a clear names nothing stored', () => {
    // A save that changes nothing must not wake every reader up to reload the
    // same config.
    store.setSettings({ PODIUM_DRY_RUN: 'false' });
    const before = store.settingsVersion();
    store.setSettings({ PODIUM_AUTO_ASSIGN: null });
    expect(store.settingsVersion()).toBe(before);
  });

  it('a save that empties the table drops the version to zero', () => {
    // Zero is the fresh-install reading; it differs from any populated state,
    // which is what makes an emptied table invalidate the caches too.
    store.setSettings({ PODIUM_DRY_RUN: 'false' });
    expect(store.settingsVersion()).toBeGreaterThan(0);
    store.setSettings({ PODIUM_DRY_RUN: null });
    expect(store.settingsVersion()).toBe(0);
  });

  it('turns auto-assign off, and back on, through the stored value', () => {
    // The setting is meant to be flipped in the UI on a running install, so the
    // whole path matters: exposed as a field, accepted by the validator, and
    // visible to the worker's per-pass config resolution. A field missing from
    // FIELDS is silently unsettable -- it just never appears on the page.
    expect(FIELD_KEYS).toContain('PODIUM_AUTO_ASSIGN');
    expect(FIELD_KEYS).toContain('PODIUM_AUTO_ASSIGN_MAX');

    const env = { DISPATCHARR_API_KEY: 'k' };
    const resolve = () => loadConfig(resolveEnv(env, store.settings()));
    // On unless something says otherwise -- assigning is the point of an alias.
    expect(resolve().PODIUM_AUTO_ASSIGN).toBe(true);

    // Off is the one that has to work through the stored value: an operator who
    // wants reorder-only behaviour has to be able to say so without a redeploy.
    expect(validateSettings({ PODIUM_AUTO_ASSIGN: 'false' }).errors).toEqual([]);
    store.setSettings({ PODIUM_AUTO_ASSIGN: 'false' });
    expect(resolve().PODIUM_AUTO_ASSIGN).toBe(false);

    const { errors } = validateSettings({
      PODIUM_AUTO_ASSIGN: 'true',
      PODIUM_AUTO_ASSIGN_MAX: '4',
    });
    expect(errors).toEqual([]);
    store.setSettings({ PODIUM_AUTO_ASSIGN: 'true', PODIUM_AUTO_ASSIGN_MAX: '4' });

    const config = resolve();
    expect(config.PODIUM_AUTO_ASSIGN).toBe(true);
    expect(config.PODIUM_AUTO_ASSIGN_MAX).toBe(4);
  });

  it('lets the environment turn auto-assign off without a stored value', () => {
    // The GitOps half of the same choice: an install that configures podium by
    // environment alone must still be able to opt out of the new default.
    expect(
      loadConfig(
        resolveEnv({ DISPATCHARR_API_KEY: 'k', PODIUM_AUTO_ASSIGN: 'false' }, store.settings()),
      ).PODIUM_AUTO_ASSIGN,
    ).toBe(false);
  });

  it('refuses a per-channel cap outside its bounds', () => {
    // Not clamped: a typo that would put 999 streams on a channel should come
    // back as an error on the form, not be quietly reinterpreted.
    expect(validateSettings({ PODIUM_AUTO_ASSIGN_MAX: '-1' }).errors).toEqual([
      { key: 'PODIUM_AUTO_ASSIGN_MAX', message: 'must be a non-negative number' },
    ]);
    expect(validateSettings({ PODIUM_AUTO_ASSIGN_MAX: '0' }).errors).toEqual([]);
    expect(validateSettings({ PODIUM_AUTO_ASSIGN_MAX: '999' }).errors).toEqual([
      { key: 'PODIUM_AUTO_ASSIGN_MAX', message: 'must be at most 100' },
    ]);
  });

  it('exposes and validates the per-provider cap fields', () => {
    // Same whole-path check as auto-assign: a key missing from FIELDS never
    // reaches the page, and a bad value must error rather than clamp.
    expect(FIELD_KEYS).toContain('PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER');
    expect(FIELD_KEYS).toContain('PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER');

    expect(validateSettings({ PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER: '0' }).errors).toEqual([]);
    expect(validateSettings({ PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER: '-1' }).errors).toHaveLength(1);
    expect(validateSettings({ PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER: '0.5' }).errors).toHaveLength(1);
    expect(validateSettings({ PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER: '999' }).errors).toHaveLength(1);

    const behaviour = describeSettings({ DISPATCHARR_API_KEY: 'k' }, store.settings())
      .filter((f) => f.section === 'behaviour')
      .map((f) => f.key);
    expect(behaviour).toContain('PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER');
    expect(behaviour).toContain('PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER');
  });

  it('applies the per-provider cap through the stored value, and defaults it off', () => {
    // Off until an operator says otherwise, on without a redeploy once they do.
    const env = { DISPATCHARR_API_KEY: 'k' };
    const defaults = loadConfig(resolveEnv(env, store.settings()));
    expect(defaults.PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER).toBe(0);
    expect(defaults.PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER).toBe(false);

    store.setSettings({
      PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER: '2',
      PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER: 'true',
    });
    const config = loadConfig(resolveEnv(env, store.settings()));
    expect(config.PODIUM_AUTO_ASSIGN_MAX_PER_PROVIDER).toBe(2);
    expect(config.PODIUM_AUTO_ASSIGN_PRUNE_PER_PROVIDER).toBe(true);
  });

  it('shows both auto-assign fields on the settings page', () => {
    const keys = describeSettings({ DISPATCHARR_API_KEY: 'k' }, store.settings())
      .filter((f) => f.section === 'behaviour')
      .map((f) => f.key);
    expect(keys).toContain('PODIUM_AUTO_ASSIGN');
    expect(keys).toContain('PODIUM_AUTO_ASSIGN_MAX');
  });

  it('turns dry run off through the stored value', () => {
    // The end-to-end point of the whole feature.
    expect(
      loadConfig(resolveEnv({ DISPATCHARR_API_KEY: 'k', PODIUM_DRY_RUN: 'true' }, store.settings()))
        .PODIUM_DRY_RUN,
    ).toBe(true);

    store.setSettings({ PODIUM_DRY_RUN: 'false' });
    expect(
      loadConfig(resolveEnv({ DISPATCHARR_API_KEY: 'k', PODIUM_DRY_RUN: 'true' }, store.settings()))
        .PODIUM_DRY_RUN,
    ).toBe(false);
  });

  it('exposes and validates debug logging, supporting DEBUG env var fallback', () => {
    expect(FIELD_KEYS).toContain('PODIUM_DEBUG');

    const behaviour = describeSettings({ DISPATCHARR_API_KEY: 'k' }, store.settings()).filter(
      (f) => f.section === 'behaviour',
    );
    const debugField = behaviour.find((f) => f.key === 'PODIUM_DEBUG');
    expect(debugField).toBeDefined();
    expect(debugField?.defaultValue).toBe('false');

    // Validation
    expect(validateSettings({ PODIUM_DEBUG: 'true' }).errors).toEqual([]);
    expect(validateSettings({ PODIUM_DEBUG: '1' }).errors).toEqual([]);

    // Persistence
    store.setSettings({ PODIUM_DEBUG: 'true' });
    const config = loadConfig(resolveEnv({ DISPATCHARR_API_KEY: 'k' }, store.settings()));
    expect(config.PODIUM_DEBUG).toBe(true);

    // Fallback to process.env.DEBUG
    const origDebug = process.env.DEBUG;
    try {
      store.setSettings({ PODIUM_DEBUG: null });
      process.env.DEBUG = '1';
      const debugConfig = loadConfig({ DISPATCHARR_API_KEY: 'k' });
      expect(debugConfig.PODIUM_DEBUG).toBe(true);
    } finally {
      if (origDebug === undefined) delete process.env.DEBUG;
      else process.env.DEBUG = origDebug;
    }
  });
});
