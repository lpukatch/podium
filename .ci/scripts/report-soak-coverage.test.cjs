const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

const script = join(__dirname, 'report-soak-coverage.mjs');

test('a complete-hour report excludes both earlier work and the cutoff itself', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'podium-soak-coverage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'podium.db');
  const db = new DatabaseSync(path);
  const hourMs = 3_600_000;
  const end = Math.floor(Date.now() / hourMs) * hourMs;
  const start = end - hourMs;
  const endHour = new Date(end).toISOString().replace('.000Z', 'Z');
  try {
    db.exec(`
      CREATE TABLE soak_results (
        completed_at INTEGER, diagnostics TEXT, video_identity TEXT, observation_id TEXT,
        video_evidence TEXT, content_evidence TEXT, holding_reference_id INTEGER
      );
      CREATE TABLE holding_screen_references (enabled INTEGER, last_matched_at INTEGER);
      CREATE TABLE soak_baseline (hour INTEGER, measure TEXT, value INTEGER);
      CREATE TABLE connect_delivery_history (
        received_at INTEGER, event TEXT, status INTEGER, viewer_source TEXT
      );
      CREATE TABLE soak_follow_ups (
        work TEXT, due_at INTEGER, first_started_at INTEGER, verdict TEXT,
        finished_at INTEGER, expires_at INTEGER, superseded_at INTEGER
      );
    `);
    const baseline = db.prepare('INSERT INTO soak_baseline VALUES (?, \'event:attempted\', ?)');
    baseline.run(start / hourMs - 1, 11);
    baseline.run(start / hourMs, 3);
    baseline.run(end / hourMs, 17);
    const delivery = db.prepare('INSERT INTO connect_delivery_history VALUES (?, ?, ?, ?)');
    delivery.run(start - 1, 'channel_buffering', 204, 'viewer');
    delivery.run(start, 'channel_buffering', 204, 'viewer');
    delivery.run(end - 1, 'channel_buffering', 204, null);
    delivery.run(end - 1, 'stream_switch', 401, null);
    delivery.run(end, 'channel_buffering', 204, 'viewer');
    const followUp = db.prepare(`
      INSERT INTO soak_follow_ups VALUES
        ('recovery', ?, ?, 'verified_recovery', ?, ?, NULL)
    `);
    followUp.run(end - 1, end - 1, end, end + hourMs);
    followUp.run(end, end, end, end + hourMs);
  } finally {
    db.close();
  }

  const result = spawnSync(process.execPath, [script, path, '1', '--end-hour', endHour], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.baselineWindow, {
    from: new Date(start).toISOString(),
    through: new Date(end).toISOString(),
  });
  assert.equal(report.baseline.event.attempted, 3);
  assert.deepEqual(report.playbackSignals, [
    { event: 'channel_buffering', accepted: 2, viewerMatched: 1 },
  ]);
  assert.deepEqual(report.followUps.outcomes, [
    {
      work: 'recovery',
      outcome: 'on_time_verdict',
      verdict: 'verified_recovery',
      cycles: 1,
      started: 1,
    },
  ]);
});

test('the cutoff must be a real UTC hour boundary', () => {
  for (const invalid of ['2026-02-30T03:00:00Z', '2026-12-31T03:05:00Z']) {
    const result = spawnSync(process.execPath, [script, 'unused.db', '1', '--end-hour', invalid], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
  }
});
