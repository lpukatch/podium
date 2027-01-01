import { DatabaseSync } from 'node:sqlite';

const hourMs = 3_600_000;
const now = Date.now();
const [path, hours = '24', flag, endHour, ...extra] = process.argv.slice(2);
const lookbackHours = Number(hours);
const end = endHour === undefined ? now : Date.parse(endHour);
if (
  !path ||
  !Number.isSafeInteger(lookbackHours) ||
  lookbackHours < 1 ||
  lookbackHours > 168 ||
  extra.length > 0 ||
  (flag !== undefined &&
    (flag !== '--end-hour' ||
      !/^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(endHour ?? '') ||
      !Number.isFinite(end) ||
      new Date(end).toISOString().replace('.000Z', 'Z') !== endHour ||
      end > now))
) {
  console.error(
    'Usage: node .ci/scripts/report-soak-coverage.mjs <podium.db> [hours: 1–168] [--end-hour YYYY-MM-DDTHH:00:00Z]',
  );
  process.exit(1);
}
const since = end - lookbackHours * hourMs;
const last = flag === '--end-hour' ? end - 1 : now;
const lastHour = Math.floor(last / hourMs);
const firstHour = lastHour - lookbackHours + 1;

const db = new DatabaseSync(path, { readOnly: true, timeout: 2_000 });
try {
  db.exec('BEGIN');
  const required = {
    soak_results: [
      'diagnostics',
      'video_identity',
      'observation_id',
      'video_evidence',
      'content_evidence',
      'holding_reference_id',
    ],
    holding_screen_references: ['enabled', 'last_matched_at'],
  };
  const missing = [];
  const tableInfo = db.prepare('SELECT name FROM pragma_table_info(?)');
  for (const [table, columns] of Object.entries(required)) {
    const present = new Set(tableInfo.all(table).map(({ name }) => name));
    for (const column of columns) {
      if (!present.has(column)) missing.push(`${table}.${column}`);
    }
  }
  if (missing.length) {
    console.error(`Content health schema is incomplete: ${missing.join(', ')}`);
    process.exitCode = 1;
  } else {
    const latestSoakResults = db
      .prepare(`
        WITH results AS (
          SELECT CASE json_type(diagnostics, '$.contentContext')
                   WHEN 'text' THEN 'programme'
                   WHEN 'null' THEN 'linear'
                   ELSE 'unknown'
                 END AS context,
                 json_extract(diagnostics, '$.videoCoverage') AS coverage
          FROM soak_results WHERE completed_at BETWEEN ? AND ?
        ), classified AS (
          SELECT context, COALESCE(json_extract(coverage, '$.sampledSeconds'), 0) AS seconds,
                 CASE
                   WHEN coverage IS NULL THEN 'not_recorded'
                   WHEN json_extract(coverage, '$.reason') IN (
                     'sampler_busy', 'sampler_reserved', 'no_known_video', 'decoder_error',
                     'insufficient_coverage', 'decode_budget', 'memory_pressure'
                   ) THEN json_extract(coverage, '$.reason')
                   WHEN json_extract(coverage, '$.reason') IS NOT NULL THEN 'other_reason'
                   WHEN json_extract(coverage, '$.sampledSeconds') > 0 THEN 'sampled'
                   ELSE 'no_sampled_duration'
                 END AS outcome
          FROM results
        )
        SELECT context, outcome, COUNT(*) AS results,
               COUNT(CASE WHEN seconds > 0 THEN 1 END) AS withSampledDuration,
               ROUND(SUM(seconds), 2) AS totalSampledSeconds,
               ROUND(MAX(seconds), 2) AS maxSampledSeconds
        FROM classified GROUP BY context, outcome ORDER BY context, outcome
      `)
      .all(since, last);
    const retainedContentEvidence = db
      .prepare(`
        SELECT CASE
                 WHEN (json_extract(content_evidence, '$.loop.confirmed') = 1
                       AND COALESCE(json_extract(content_evidence, '$.loop.cleanChecks'), 0) = 0)
                   OR (json_extract(content_evidence, '$.freeze.confirmed') = 1
                       AND COALESCE(json_extract(content_evidence, '$.freeze.cleanChecks'), 0) = 0)
                   THEN 'confirmed'
                 WHEN json_extract(content_evidence, '$.loop.confirmed') = 1
                   OR json_extract(content_evidence, '$.freeze.confirmed') = 1 THEN 'recovering'
                 WHEN json_type(content_evidence, '$.loop') = 'object'
                   OR json_type(content_evidence, '$.freeze') = 'object' THEN 'suspected'
                 WHEN json_type(content_evidence, '$.clear') = 'object' THEN 'clear'
                 ELSE 'unknown'
               END AS state, COUNT(*) AS results
        FROM soak_results
        WHERE completed_at BETWEEN ? AND ? AND content_evidence IS NOT NULL
        GROUP BY state ORDER BY state
      `)
      .all(since, last);
    const holdingScreens = db
      .prepare(`
        SELECT COUNT(*) AS saved, COUNT(CASE WHEN enabled = 1 THEN 1 END) AS enabled,
               COUNT(CASE WHEN last_matched_at BETWEEN ? AND ? THEN 1 END) AS matchedInWindow
        FROM holding_screen_references
      `)
      .get(since, last);
    const deliveryColumns = new Set(
      tableInfo.all('connect_delivery_history').map(({ name }) => name),
    );
    const playbackSignals = deliveryColumns.has('viewer_source')
      ? db.prepare(`
          SELECT event, COUNT(*) AS accepted,
                 COUNT(CASE WHEN viewer_source IS NOT NULL THEN 1 END) AS viewerMatched
          FROM connect_delivery_history
          WHERE received_at BETWEEN ? AND ? AND status = 204
            AND event IN ('channel_buffering', 'stream_switch', 'channel_error')
          GROUP BY event ORDER BY event
        `).all(since, last)
      : null;
    const hasBaseline = tableInfo.all('soak_baseline').length > 0;
    const baseline = hasBaseline ? {} : null;
    if (baseline) {
      const measures = db.prepare(`
        SELECT measure, SUM(value) AS value FROM soak_baseline
        WHERE hour BETWEEN ? AND ? GROUP BY measure
      `).all(firstHour, lastHour);
      for (const { measure, value } of measures) {
        const [work, stat] = measure.split(':');
        (baseline[work] ??= {})[stat] = value;
      }
      if (tableInfo.all('soak_baseline_programmes').length > 0) {
        Object.assign(baseline.event ??= {}, db.prepare(`
          SELECT COUNT(*) AS eligible_programmes,
            COUNT(CASE WHEN last_attempted_hour BETWEEN ? AND ? THEN 1 END) AS attempted_programmes,
            COUNT(CASE WHEN last_adequate_hour BETWEEN ? AND ? THEN 1 END) AS adequate_programmes
          FROM soak_baseline_programmes WHERE last_eligible_hour BETWEEN ? AND ?
        `).get(firstHour, lastHour, firstHour, lastHour, firstHour, lastHour));
      }
      const routine = baseline.routine;
      if (routine?.available_memory_bytes !== undefined && routine.passes > 0) {
        routine.mean_available_memory_bytes = Math.round(
          routine.available_memory_bytes / routine.passes,
        );
        delete routine.available_memory_bytes;
      }
      for (const counts of Object.values(baseline)) {
        const buckets = Object.entries(counts)
          .filter(([key]) => key.startsWith('delay_le_'))
          .map(([key, count]) => [Number(key.slice(9)), count])
          .sort(([a], [b]) => a - b);
        const started = buckets.reduce((sum, [, count]) => sum + count, counts.delay_overflow ?? 0);
        const percentile = (p) => {
          if (!started) return null;
          let remaining = Math.ceil(started * p);
          for (const [seconds, count] of buckets) {
            remaining -= count;
            if (remaining <= 0) return seconds;
          }
          return '>3600';
        };
        counts.queueDelayMedianUpperSeconds = percentile(0.5);
        counts.queueDelayP95UpperSeconds = percentile(0.95);
        counts.connectionSeconds = (counts.connection_ms ?? 0) / 1000;
      }
    }
    const followUps = tableInfo.all('soak_follow_ups').length
      ? {
          // A cycle belongs to the window its original due time falls in.
          // Later attempts update that same row, even across UTC hours.
          attribution: 'original due time; outcomes as of observedAt, expiry is exclusive',
          coverage: 'Only cycles observed by the scheduler and still retained. Earlier or unobserved work is unknown.',
          firstRetainedDueAt: db.prepare('SELECT MIN(due_at) AS at FROM soak_follow_ups').get().at,
          due: db.prepare(`
            SELECT work, COUNT(*) AS cycles FROM soak_follow_ups
            WHERE due_at BETWEEN ? AND ? GROUP BY work ORDER BY work
          `).all(since, last),
          outcomes: db.prepare(`
            WITH classified AS (
              SELECT work, first_started_at, verdict,
                CASE WHEN verdict IS NOT NULL AND finished_at < expires_at THEN 'on_time_verdict'
                     WHEN verdict IS NOT NULL THEN 'late_verdict'
                     WHEN superseded_at IS NOT NULL THEN 'superseded'
                     WHEN expires_at <= ? THEN 'expired_without_verdict'
                     ELSE 'pending' END AS outcome
              FROM soak_follow_ups WHERE due_at BETWEEN ? AND ?
            )
            SELECT work, outcome, verdict, COUNT(*) AS cycles,
                   COUNT(first_started_at) AS started
            FROM classified GROUP BY work, outcome, verdict ORDER BY work, outcome, verdict
          `).all(now, since, last),
          dueToFinish: db.prepare(`
            WITH delays AS (
              SELECT work, verdict IS NOT NULL AS withVerdict, CASE
                WHEN finished_at - due_at <=   60000 THEN 'le_60s'
                WHEN finished_at - due_at <=  300000 THEN 'le_300s'
                WHEN finished_at - due_at <=  600000 THEN 'le_600s'
                WHEN finished_at - due_at <= 1800000 THEN 'le_1800s'
                WHEN finished_at - due_at <= 3600000 THEN 'le_3600s'
                ELSE 'over_3600s' END AS delay
              FROM soak_follow_ups WHERE due_at BETWEEN ? AND ? AND finished_at IS NOT NULL
            )
            SELECT work, delay, withVerdict, COUNT(*) AS cycles
            FROM delays GROUP BY work, delay, withVerdict ORDER BY work, delay, withVerdict
          `).all(since, last),
        }
      : null;
    console.log(
      JSON.stringify(
        {
          since: new Date(since).toISOString(),
          through: new Date(end).toISOString(),
          observedAt: new Date(now).toISOString(),
          latestSoakResults,
          retainedContentEvidence,
          holdingScreens,
          playbackSignals,
          baseline,
          followUps,
          baselineWindow: hasBaseline
            ? {
                from: new Date(firstHour * hourMs).toISOString(),
                through: new Date(end).toISOString(),
              }
            : null,
        },
        null,
        2,
      ),
    );
  }
} finally {
  db.close();
}
