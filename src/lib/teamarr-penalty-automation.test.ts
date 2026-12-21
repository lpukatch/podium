import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config';
import { contentScopes } from './content-stats';
import { ASSIGNED, DEFAULT_POLICY, Eligibility } from './eligibility';
import type { ProbeResult } from './probe';
import { reorderChannelKey } from './reorder-history';
import { type Snapshot, snapshot } from './server/state';
import { SoakVisualMonitor } from './soak-visual';
import { Store } from './store';
import type { TeamarrRuleRow } from './teamarr-client';
import {
  requestPenaltyRecheck,
  runTeamarrPenaltyAutomation,
  teamarrPenaltiesEnabled,
} from './teamarr-penalty-automation';

vi.mock('./server/state', () => ({
  snapshot: vi.fn(),
  policies: () => new Map([[1, { ...DEFAULT_POLICY, mode: ASSIGNED }]]),
  groupPatterns: () => [],
}));
vi.mock('./server/programme-guide', () => ({ readProgrammeGuide: () => Promise.resolve([]) }));

const configs = {
  DISPATCHARR_URL: 'http://dispatcharr',
  PODIUM_TEAMARR_URL: 'http://teamarr',
  PODIUM_TEAMARR_CONTENT_PENALTIES: 'true',
  PODIUM_DRY_RUN: 'false',
  PODIUM_TEAMARR_FREEZE_PENALTY: '-7000',
  PODIUM_TEAMARR_PENALTY_MINUTES: '20',
};
const config = loadConfig(configs);
const minute = 60_000;
const start = Date.UTC(2026, 11, 20, 14);
const fault = {
  id: 1,
  streamHash: 'primary',
  providerId: 1,
  name: 'Sports [HD]',
  groupId: null,
  url: '',
  currentViewers: 0,
};
const backup = { ...fault, id: 2, streamHash: 'backup', name: 'Backup', providerId: 2 };
const channel = {
  id: 42,
  uuid: 'linear',
  name: 'Sports',
  streams: [1, 2],
  groupId: 1,
  isRadio: false,
  tvgId: '',
};
const probe = { alive: true, height: 1080, bitrateKbps: 7_000, black: false } as ProbeResult;

describe('automatic Teamarr penalty lifecycle', () => {
  let store: Store;
  let live: TeamarrRuleRow[];
  let cap: number;
  let dispatcharrOrder: number[];
  let duplicate: boolean;
  let enabled: boolean;
  let rescore: boolean;
  let livePin: boolean;
  let remoteName: string;
  let writes: number;
  let extraChannels: number;
  let scopesStatus: number;
  const catalogue = (): Snapshot => ({
    fetchedAt: Date.now(),
    channels: [{ ...channel, streams: dispatcharrOrder }],
    streams: [
      fault,
      backup,
      ...(duplicate ? [{ ...backup, id: 3, name: fault.name.toLowerCase() }] : []),
    ],
    groups: [],
    providers: [],
  });
  const audit = () =>
    runTeamarrPenaltyAutomation(
      store,
      config,
      () => false,
      () => enabled,
    );
  const record = () => store.teamarrPenalties()[0]!;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
    store = new Store(':memory:');
    dispatcharrOrder = [1, 2];
    live = [];
    duplicate = false;
    enabled = true;
    rescore = false;
    livePin = false;
    remoteName = fault.name;
    cap = 0;
    writes = 0;
    extraChannels = 0;
    scopesStatus = 200;
    vi.mocked(snapshot).mockImplementation(async () => catalogue());
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const path = new URL(input).pathname;
        if (path.endsWith('/stream-ordering')) {
          if (init?.method === 'PUT') {
            writes++;
            live = JSON.parse(String(init.body)).rules;
          }
          return Response.json({
            rules: live,
            max_streams_per_channel: cap,
            pin_top_stream_while_live: livePin,
          });
        }
        if (path.endsWith('/scopes')) {
          return scopesStatus === 200
            ? Response.json([])
            : Response.json({ detail: 'Upstream-only error details.' }, { status: scopesStatus });
        }
        if (path.endsWith('/managed')) {
          return Response.json({
            channels: [
              { id: 7, dispatcharr_channel_id: 42 },
              ...Array.from({ length: extraChannels }, (_, index) => ({
                id: 100 + index,
                dispatcharr_channel_id: 100 + index,
              })),
            ],
          });
        }
        if (path.endsWith('/streams')) {
          if (!path.endsWith('/7/streams')) return Response.json({ streams: [] });
          return Response.json({
            streams: [fault, backup].map((stream) => {
              const matches = stream === fault ? live : [];
              const points = matches.reduce((sum, match) => sum + (match.points ?? 0), 0);
              return {
                dispatcharr_stream_id: stream.id,
                stream_name: stream === fault ? remoteName : stream.name,
                sorting_scope: 'Global',
                matched_rules: matches,
                expected_priority: -points,
                priority: rescore ? -points : 0,
              };
            }),
          });
        }
        throw new Error(`Unexpected path ${path}`);
      }),
    );
  });

  it('verifies a managed inventory larger than the normal rule-check cap', async () => {
    extraChannels = 250;
    observe(2, true);
    observe(8, true);
    await audit();
    expect(record().state).toBe('active');
    expect(writes).toBe(1);
  });

  it('shows which Teamarr read failed without persisting upstream response details', async () => {
    observe(2, true);
    observe(8, true);
    scopesStatus = 404;
    await expect(audit()).rejects.toThrow('Could not read Teamarr scoped rules.');
    expect(store.teamarrPenaltyAudit(config.PODIUM_TEAMARR_URL)?.status).toBe(
      'Could not read Teamarr scoped rules. Teamarr returned HTTP 404. No new rules were authorized.',
    );
    expect(writes).toBe(0);
  });

  afterEach(() => {
    store.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function observe(at: number, frozen: boolean) {
    vi.setSystemTime(start + at * minute);
    const monitor = new SoakVisualMonitor();
    for (let i = 0; i < 125; i++) {
      monitor.timestamp(i);
      monitor.write(
        Uint8Array.from({ length: 72 }, (_, pixel) =>
          frozen ? 80 + (pixel % 9) : (i * i * 13 + pixel * 17) % 256,
        ),
      );
    }
    const endedAt = Date.now();
    const scope = contentScopes(
      config.DISPATCHARR_URL,
      [channel],
      new Map(),
      new Eligibility(new Map([[1, { ...DEFAULT_POLICY, mode: ASSIGNED }]])),
      new Map(),
    )(fault);
    store.finishSoak(
      fault.id,
      {
        heldMs: 125_000,
        drops: 0,
        failedDials: 0,
        unreachable: false,
        stopped: false,
        legs: [],
        contentObservation: {
          id: `sample-${at}`,
          startedAt: endedAt - 125_000,
          endedAt,
          coverage: monitor.result(),
          candidates: monitor.candidates,
          reconnected: false,
        },
      },
      undefined,
      fault.streamHash,
      { contentScope: scope, contentSource: reorderChannelKey(config.DISPATCHARR_URL, undefined) },
    );
    store.put(backup.id, backup.streamHash, probe);
  }

  it('installs after confirmation, renews only on fresh evidence, and removes after two clean samples', async () => {
    observe(2, true);
    await audit();
    expect(writes).toBe(0);
    observe(8, true);
    await audit();
    const firstExpiry = start + 28 * minute;
    expect(record()).toMatchObject({
      state: 'active',
      expiresAt: firstExpiry,
      rule: { points: -7000 },
    });
    expect(record().nextCheckAt).toBe(start + 13 * minute);
    expect(requestPenaltyRecheck(store, record(), catalogue())).toBe(true);
    expect(store.pendingSoakCount().total).toBe(1);
    expect(record().orderVerifiedAt).toBeUndefined();

    dispatcharrOrder = [2, 1];
    rescore = true;
    vi.setSystemTime(start + 10 * minute);
    await audit();
    expect(record()).toMatchObject({
      expiresAt: firstExpiry,
      orderVerifiedAt: start + 10 * minute,
      teamarrRescoredAt: start + 10 * minute,
    });
    observe(14, true);
    await audit();
    expect(record().expiresAt).toBe(start + 34 * minute);
    observe(20, false);
    await audit();
    expect(record().state).toBe('active');
    observe(26, false);
    await audit();
    expect(record().state).toBe('removed');
    expect(live).toEqual([]);
    expect(writes).toBe(2);
  });

  it('fails closed for caps, live pins, duplicate or stale names, and cleans up when disabled', async () => {
    expect(teamarrPenaltiesEnabled(loadConfig({}))).toBe(false);
    observe(2, true);
    observe(8, true);
    cap = 1;
    await audit();
    cap = 0;
    livePin = true;
    await audit();
    livePin = false;
    remoteName = 'Former name';
    await audit();
    remoteName = fault.name;
    duplicate = true;
    await audit();
    expect(writes).toBe(0);
    duplicate = false;
    await audit();
    expect(record().state).toBe('active');
    enabled = false;
    await audit();
    expect(record().state).toBe('removed');
    expect(live).toEqual([]);
    expect(writes).toBe(2);
  });

  it('honors removal and exemption without recreating from a cached confirmation', async () => {
    observe(2, true);
    observe(8, true);
    await audit();
    store.suppressTeamarrPenalties([record()], 'remove');
    await audit();
    await audit();
    expect(record().state).toBe('removed');
    expect(writes).toBe(2);
    store.suppressTeamarrPenalties([record()], 'exempt');
    observe(14, true);
    await audit();
    expect(writes).toBe(2);
    store.suppressTeamarrPenalties([record()], 'unexempt');
    observe(20, true);
    await audit();
    expect(record().state).toBe('active');
    expect(writes).toBe(3);
  });
});
