// Health metrics for the Grafana Cloud dashboard (bin/export-metrics.js).
//
// Same metric schema as atlanta-transit-insights (src/marta/metrics.js) under a
// `cta_` prefix, so one dashboard generator serves both. Every query is a cheap
// read (indexed MAX/COUNT over short windows): the exporter runs every minute
// beside the observers. Points are { name, labels, value }, rendered as Influx
// line protocol, which Grafana Cloud's Prometheus accepts at
// /api/v1/push/influx/write. See docs/MONITORING.md.

const PREFIX = 'cta';
const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

const m = (name) => `${PREFIX}_${name}`;

function point(name, value, labels = {}) {
  return Number.isFinite(value) ? { name: m(name), labels, value } : null;
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// --- Feeds: freshness, volume, poll density, routes seen ---
//
// observations holds every mode (kind = bus/train/metra; ~2M bus rows a day).
// Freshness is read from a 2h window via the bare-ts index, so a feed dark for
// longer simply stops reporting age (the dashboard shows "no data", which is
// the alarm).
// Train positions are written by every train job, not only observe-trains: the
// video and speedmap jobs poll a single line (getAllTrainPositions([line])) and
// store those rows too. Counting rows at the newest ts reported whichever job
// wrote last (13 Purple Line trains a second after a 100-train full poll), so a
// train poll is a snapshot of more than one line. The owl network is still
// Red + Blue.
const pollFilter = (kind) => (kind === 'train' ? 'COUNT(DISTINCT route) > 1' : '1');

// Display name per route for the per-mode dashboards: 'Red', '22 Clark', 'UP-N'.
function routeName(kind, route) {
  if (kind === 'train') return require('../train/api').LINE_NAMES[route] || route;
  if (kind === 'bus') {
    const name = require('../bus/routes').names[route];
    return name ? `${route} ${name}` : route;
  }
  return route;
}

// Vehicles per route / line in each mode's latest poll (per-mode dashboards).
// A route seen in the last hour but missing from the latest poll reports 0, so
// a line going dark shows as a drop to zero rather than a series ending.
function vehiclesByRoute(db, obs, now) {
  const out = [];
  for (const kind of ['bus', 'train', 'metra']) {
    const poll = db
      .prepare(
        `SELECT ts FROM ${obs} WHERE ts >= ? AND kind = ?
         GROUP BY ts HAVING ${pollFilter(kind)} ORDER BY ts DESC LIMIT 1`,
      )
      .get(now - 10 * MIN_MS, kind);
    if (!poll) continue;
    const counts = new Map(
      db
        .prepare(`SELECT route, COUNT(*) AS n FROM ${obs} WHERE ts = ? AND kind = ? GROUP BY route`)
        .all(poll.ts, kind)
        .map((r) => [r.route, r.n]),
    );
    for (const { route } of db
      .prepare(`SELECT DISTINCT route FROM ${obs} WHERE ts >= ? AND kind = ?`)
      .all(now - HOUR_MS, kind))
      if (!counts.has(route)) counts.set(route, 0);
    for (const [route, n] of counts)
      out.push(point('vehicles_by_route', n, { feed: kind, route, name: routeName(kind, route) }));
  }
  return out;
}

function feedMetrics(db, now) {
  const out = [];
  if (tableExists(db, 'observations')) {
    // Force the bare-ts index: with GROUP BY kind the planner otherwise scans
    // the whole (kind, route, ts) index (~3s per query on ~30M rows vs ~20ms).
    const hasTsIndex = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_obs_ts'")
      .get();
    const obs = hasTsIndex ? 'observations INDEXED BY idx_obs_ts' : 'observations';
    const latest = db
      .prepare(`SELECT kind, MAX(ts) AS ts FROM ${obs} WHERE ts >= ? GROUP BY kind`)
      .all(now - 2 * HOUR_MS);
    for (const { kind, ts } of latest) {
      const labels = { feed: kind };
      out.push(point('feed_last_observation_age_seconds', (now - ts) / 1000, labels));
      const poll = db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${obs} WHERE ts >= ? AND kind = ?
           GROUP BY ts HAVING ${pollFilter(kind)} ORDER BY ts DESC LIMIT 1`,
        )
        .get(now - 10 * MIN_MS, kind);
      if (poll) out.push(point('feed_vehicles_last_poll', poll.n, labels));
      const { polls } = db
        .prepare(
          `SELECT COUNT(*) AS polls FROM (SELECT ts FROM ${obs} WHERE ts >= ? AND kind = ?
           GROUP BY ts HAVING ${pollFilter(kind)})`,
        )
        .get(now - 10 * MIN_MS, kind);
      if (polls > 0) out.push(point('feed_polls_10m', polls, labels));
    }
    for (const r of db
      .prepare(`SELECT kind, COUNT(DISTINCT route) AS n FROM ${obs} WHERE ts >= ? GROUP BY kind`)
      .all(now - 15 * MIN_MS))
      out.push(point('routes_seen_15m', r.n, { feed: r.kind }));
    out.push(...vehiclesByRoute(db, obs, now));
    // Retention: positions older than the 14-day hot window should be gone once
    // export-positions archives them. A growing value means the rolloff stalled.
    const oldest = db.prepare('SELECT MIN(ts) AS ts FROM observations').get().ts;
    if (oldest != null)
      out.push(
        point('feed_oldest_row_age_seconds', (now - oldest) / 1000, { feed: 'observations' }),
      );
  }
  if (tableExists(db, 'metra_trip_updates')) {
    const labels = { feed: 'metra-tripupdates' };
    // Separate MIN and MAX: SQLite only answers a lone MIN or MAX from the index.
    const r = {
      hi: db.prepare('SELECT MAX(ts) AS v FROM metra_trip_updates').get().v,
      lo: db.prepare('SELECT MIN(ts) AS v FROM metra_trip_updates').get().v,
    };
    if (r.hi != null) {
      out.push(point('feed_last_observation_age_seconds', (now - r.hi) / 1000, labels));
      out.push(point('feed_oldest_row_age_seconds', (now - r.lo) / 1000, labels));
      out.push(
        point(
          'feed_polls_10m',
          db
            .prepare('SELECT COUNT(DISTINCT ts) AS n FROM metra_trip_updates WHERE ts >= ?')
            .get(now - 10 * MIN_MS).n,
          labels,
        ),
      );
    }
  }
  return out;
}

// --- CTA GTFS-realtime: feed health, Tracker agreement, cancellations ---
// (cta_rt_polls + cta_trip_cancellations, written by scripts/observeCtaRt.js;
// docs/CTA_GTFS_RT.md.)
function ctaRtMetrics(db, now) {
  const out = [];
  if (tableExists(db, 'cta_rt_polls')) {
    const latest = db.prepare('SELECT * FROM cta_rt_polls ORDER BY ts DESC LIMIT 1').get();
    if (latest && latest.ts >= now - 2 * HOUR_MS) {
      out.push(
        point('feed_last_observation_age_seconds', (now - latest.ts) / 1000, { feed: 'cta-rt' }),
      );
      out.push(point('feed_vehicles_last_poll', latest.bus_vehicles, { feed: 'cta-rt-bus' }));
      out.push(point('feed_vehicles_last_poll', latest.train_vehicles, { feed: 'cta-rt-train' }));
      for (const [kind, tracker, matched, rt] of [
        ['bus', latest.bus_tracker, latest.bus_matched, latest.bus_vehicles],
        ['train', latest.train_tracker, latest.train_matched, latest.train_vehicles],
      ]) {
        if (tracker > 0)
          out.push(
            point('rt_tracker_match_ratio', matched / tracker, { feed: kind, of: 'tracker' }),
          );
        if (rt > 0 && tracker != null)
          out.push(point('rt_tracker_match_ratio', matched / rt, { feed: kind, of: 'rt' }));
      }
    }
    const recent = db
      .prepare(
        `SELECT COUNT(*) AS polls, MAX(bus_canceled) - MIN(bus_canceled) AS bus,
                MAX(train_canceled) - MIN(train_canceled) AS train
         FROM cta_rt_polls WHERE ts >= ?`,
      )
      .get(now - 10 * MIN_MS);
    if (recent.polls > 0) {
      out.push(point('feed_polls_10m', recent.polls, { feed: 'cta-rt' }));
      out.push(point('cancellations_churn_10m', recent.bus, { kind: 'bus' }));
      out.push(point('cancellations_churn_10m', recent.train, { kind: 'train' }));
    }
  }
  // Ghost checks vs CTA cancellations (ghost_evaluations, plan-12-4-26.md): the
  // evidence for whether cancellations should ever relax the ghost gates.
  if (tableExists(db, 'ghost_evaluations')) {
    const since = now - DAY_MS;
    for (const r of db
      .prepare(
        'SELECT kind, outcome, COUNT(*) AS n FROM ghost_evaluations WHERE ts >= ? GROUP BY kind, outcome',
      )
      .all(since))
      out.push(point('ghost_evaluations_24h', r.n, { kind: r.kind, outcome: r.outcome }));
    for (const r of db
      .prepare(
        `SELECT kind,
                SUM(outcome = 'fired' AND cancelled_trips > 0) AS backed,
                SUM(outcome = 'fired' AND cancelled_trips = 0) AS unannounced,
                SUM(outcome IN ('below_abs_threshold', 'noisy_polling') AND cancelled_equiv >= 1.5) AS candidates
         FROM ghost_evaluations WHERE ts >= ? GROUP BY kind`,
      )
      .all(since)) {
      out.push(point('ghost_fired_with_cancellations_24h', r.backed, { kind: r.kind }));
      out.push(point('ghost_fired_unannounced_24h', r.unannounced, { kind: r.kind }));
      out.push(point('ghost_cancellation_backed_drops_24h', r.candidates, { kind: r.kind }));
    }
  }
  // L on-time performance (record-only), today's service date.
  if (tableExists(db, 'cta_train_delays')) {
    const { chicagoServiceDate } = require('./ctaRtStore');
    const { summarizeTrainDelays } = require('./trainDelays');
    const min = (sec) => (sec == null ? null : sec / 60);
    for (const s of summarizeTrainDelays({ serviceDate: chicagoServiceDate(now), now }, { db })) {
      const labels = { line: s.line, name: routeName('train', s.line) };
      out.push(point('train_delay_running', s.running, labels));
      if (s.runningMedianDelaySec != null)
        out.push(point('train_delay_running_median_minutes', min(s.runningMedianDelaySec), labels));
      out.push(point('train_trips_finished_today', s.finished, labels));
      if (s.onTimeShare != null)
        out.push(point('train_on_time_share_today', s.onTimeShare, labels));
      if (s.finishedMedianDelaySec != null)
        out.push(
          point('train_finished_median_delay_minutes_today', min(s.finishedMedianDelaySec), labels),
        );
    }
  }
  // Service-cut heads-up episodes.
  if (tableExists(db, 'service_cuts')) {
    for (const r of db
      .prepare('SELECT kind, COUNT(*) AS n FROM service_cuts WHERE closed_ts IS NULL GROUP BY kind')
      .all())
      out.push(point('service_cuts_open', r.n, { kind: r.kind }));
    for (const r of db
      .prepare(
        `SELECT kind, line, COUNT(*) AS n, SUM(posted) AS posted FROM service_cuts
         WHERE opened_ts >= ? GROUP BY kind, line`,
      )
      .all(now - DAY_MS)) {
      const labels = { kind: r.kind, line: r.line, name: routeName(r.kind, r.line) };
      out.push(point('service_cuts_opened_24h', r.n, labels));
      out.push(point('service_cuts_posted_24h', r.posted, labels));
    }
  }
  if (tableExists(db, 'cta_trip_cancellations')) {
    const { chicagoServiceDate, serviceSecondsOfDay, MIN_SEEN } = require('./ctaRtStore');
    const nowSec = serviceSecondsOfDay(now);
    const rows = db
      .prepare(
        `SELECT kind, route, sched_start_sec AS startSec, sched_end_sec AS endSec,
                first_seen_ts AS firstSeen, last_seen_ts AS lastSeen, revoked_ts AS revoked
         FROM cta_trip_cancellations WHERE service_date = ? AND seen_count >= ?`,
      )
      .all(chicagoServiceDate(now), MIN_SEEN);
    for (const kind of ['bus', 'train']) {
      const mine = rows.filter((r) => r.kind === kind);
      const confirmed = mine.filter((r) => r.revoked == null);
      const byRoute = new Map();
      for (const r of confirmed) byRoute.set(r.route, (byRoute.get(r.route) || 0) + 1);
      for (const [route, n] of byRoute)
        out.push(point('cancellations_today', n, { kind, route, name: routeName(kind, route) }));
      out.push(point('cancellations_today_total', confirmed.length, { kind }));
      out.push(point('cancellations_revoked_today', mine.length - confirmed.length, { kind }));
      out.push(
        point(
          'cancellations_active_now',
          confirmed.filter((r) => r.startSec <= nowSec && nowSec < r.endSec).length,
          { kind },
        ),
      );
      // Gone from the feed before its scheduled start: CTA reversed it quietly.
      out.push(
        point(
          'cancellations_withdrawn_today',
          confirmed.filter(
            (r) =>
              r.startSec != null &&
              r.lastSeen < now - 5 * MIN_MS &&
              serviceSecondsOfDay(r.lastSeen) < r.startSec - 300,
          ).length,
          { kind },
        ),
      );
      const leads = confirmed
        .filter((r) => r.startSec != null)
        .map((r) => (r.startSec - serviceSecondsOfDay(r.firstSeen)) / 60)
        .sort((a, b) => a - b);
      if (leads.length > 0) {
        out.push(point('cancellation_lead_minutes', quantile(leads, 0.5), { kind, stat: 'p50' }));
        out.push(point('cancellation_lead_minutes', quantile(leads, 0.9), { kind, stat: 'p90' }));
      }
    }
  }
  return out;
}

// Upstream HTTP attempts per feed (feed_fetches, from src/shared/feedFetches.js
// in the bus/train/metra API clients).
function feedFetchMetrics(db, now) {
  if (!tableExists(db, 'feed_fetches')) return [];
  const out = [];
  for (const [window, ms] of [
    ['10m', 10 * MIN_MS],
    ['24h', DAY_MS],
  ]) {
    for (const r of db
      .prepare(
        'SELECT feed, SUM(ok) AS ok, SUM(1 - ok) AS failed FROM feed_fetches WHERE ts >= ? GROUP BY feed',
      )
      .all(now - ms)) {
      out.push(point(`feed_fetches_${window}`, r.ok, { feed: r.feed, result: 'ok' }));
      out.push(point(`feed_fetches_${window}`, r.failed, { feed: r.feed, result: 'error' }));
    }
  }
  for (const r of db
    .prepare('SELECT feed, MAX(ts) AS ts FROM feed_fetches WHERE ok = 1 GROUP BY feed')
    .all())
    out.push(point('feed_last_ok_fetch_age_seconds', (now - r.ts) / 1000, { feed: r.feed }));
  return out;
}

// Bluesky post outcomes per account (post_attempts, from sendPost in
// src/shared/bluesky.js). A rejected post leaves the job's exit code at 0, so
// this is the only place a failing account shows up.
function postMetrics(db, now) {
  if (!tableExists(db, 'post_attempts')) return [];
  const out = [];
  for (const r of db
    .prepare(
      `SELECT COALESCE(account, 'unknown') AS account, SUM(ok) AS ok, SUM(1 - ok) AS failed,
              SUM(trimmed) AS trimmed
       FROM post_attempts WHERE ts >= ? GROUP BY 1`,
    )
    .all(now - DAY_MS)) {
    const labels = { account: r.account };
    out.push(point('posts_24h', r.ok, { ...labels, result: 'ok' }));
    out.push(point('posts_24h', r.failed, { ...labels, result: 'failed' }));
    out.push(point('posts_trimmed_24h', r.trimmed, labels));
  }
  for (const r of db
    .prepare(
      `SELECT COALESCE(account, 'unknown') AS account, MAX(ts) AS ts FROM post_attempts
       WHERE ok = 1 GROUP BY 1`,
    )
    .all())
    out.push(point('post_last_ok_age_seconds', (now - r.ts) / 1000, { account: r.account }));
  return out;
}

// --- Detector output in the trailing 24h ---
function detectionMetrics(db, now) {
  const since = now - DAY_MS;
  const out = [];
  if (tableExists(db, 'meta_signals'))
    for (const r of db
      .prepare(
        'SELECT kind, source, COUNT(*) AS n FROM meta_signals WHERE ts >= ? GROUP BY kind, source',
      )
      .all(since))
      out.push(point('detections_24h', r.n, { kind: r.kind, detector: r.source }));
  if (tableExists(db, 'disruption_events'))
    for (const r of db
      .prepare(
        `SELECT kind, source, COUNT(*) AS n FROM disruption_events
         WHERE ts >= ? AND (posted = 1 OR source = 'observed-clear') GROUP BY kind, source`,
      )
      .all(since))
      out.push(point('disruption_events_24h', r.n, { kind: r.kind, source: r.source }));
  if (tableExists(db, 'alert_posts')) {
    for (const r of db
      .prepare('SELECT kind, COUNT(*) AS n FROM alert_posts WHERE first_seen_ts >= ? GROUP BY kind')
      .all(since))
      out.push(point('official_alerts_new_24h', r.n, { kind: r.kind }));
    for (const r of db
      .prepare('SELECT kind, MAX(last_seen_ts) AS ts FROM alert_posts GROUP BY kind')
      .all())
      if (r.ts != null)
        out.push(
          point('official_alerts_last_seen_age_seconds', (now - r.ts) / 1000, { kind: r.kind }),
        );
  }
  return out;
}

// --- Incident lifecycles: what's open, for how long, how long closed ones took ---
//
// Bot incidents (roundup / silence) normally close within minutes to a few
// hours; one open for a day is almost certainly stuck. Official alerts run for
// months (long reroutes), so for them the stuck signal is "open but gone from
// the agency feed", not age. CTA's gap/ghost/bunching events carry no
// resolution, so they have no lifecycle to measure.

const AGE_BUCKETS = [
  ['lt1h', 3600],
  ['1h-6h', 6 * 3600],
  ['6h-24h', 24 * 3600],
  ['1d-7d', 7 * 24 * 3600],
  ['gt7d', Infinity],
];

// Posted silences (thin-gap / pulse) with their resolution: the first
// observed-clear on that line at or after the firing. Metra's
// cancellation/delay disruptions use their own lifecycle and aren't included.
const SILENCE_SQL = `
  SELECT d.kind AS kind, d.ts AS opened,
         (SELECT MIN(c.ts) FROM disruption_events c
            WHERE c.kind = d.kind AND c.source = 'observed-clear'
              AND c.line = d.line AND c.ts >= d.ts) AS resolved
  FROM disruption_events d
  WHERE d.source IN ('observed-thin', 'observed', 'observed-held')
    AND d.posted = 1 AND d.post_uri IS NOT NULL`;

const INCIDENT_SOURCES = [
  { type: 'silence', table: 'disruption_events', sql: SILENCE_SQL },
  {
    type: 'roundup',
    table: 'roundup_anchors',
    sql: 'SELECT kind, ts AS opened, resolved_ts AS resolved FROM roundup_anchors WHERE post_uri IS NOT NULL',
  },
  {
    type: 'official-alert',
    table: 'alert_posts',
    sql: 'SELECT kind, first_seen_ts AS opened, resolved_ts AS resolved FROM alert_posts',
  },
];

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx];
}

function incidentMetrics(db, now) {
  const out = [];
  for (const { type, table, sql } of INCIDENT_SOURCES) {
    if (!tableExists(db, table)) continue;
    const labels = { type };
    const ages = db
      .prepare(`SELECT opened FROM (${sql}) WHERE resolved IS NULL`)
      .all()
      .map((r) => (now - r.opened) / 1000)
      .filter(Number.isFinite);
    out.push(point('open_incidents', ages.length, labels));
    for (let b = 0; b < AGE_BUCKETS.length; b++) {
      const lo = b === 0 ? -Infinity : AGE_BUCKETS[b - 1][1];
      const [name, hi] = AGE_BUCKETS[b];
      out.push(
        point('open_incidents_by_age', ages.filter((a) => a >= lo && a < hi).length, {
          ...labels,
          age: name,
        }),
      );
    }
    if (ages.length > 0)
      out.push(point('open_incident_oldest_age_seconds', Math.max(...ages), labels));

    const durations = db
      .prepare(
        `SELECT resolved - opened AS d FROM (${sql}) WHERE resolved >= ? AND resolved >= opened`,
      )
      .all(now - DAY_MS)
      .map((r) => r.d / 1000)
      .sort((a, b) => a - b);
    out.push(point('resolved_incidents_24h', durations.length, labels));
    if (durations.length > 0) {
      for (const [stat, v] of [
        ['p50', quantile(durations, 0.5)],
        ['p90', quantile(durations, 0.9)],
        ['max', durations[durations.length - 1]],
      ])
        out.push(point('resolved_incident_duration_seconds', v, { ...labels, stat }));
    }
  }
  // Official alerts still open here but missing from the agency feed: each
  // alerts job refreshes last_seen_ts every ~2 min while an alert is listed,
  // then resolves it after a few misses. Open + unseen for 10+ min means that
  // clear never happened. Per kind, since bus/train/metra are separate jobs.
  if (tableExists(db, 'alert_posts'))
    for (const kind of ['bus', 'train', 'metra'])
      out.push(
        point(
          'official_alerts_open_not_in_feed',
          db
            .prepare(
              'SELECT COUNT(*) AS n FROM alert_posts WHERE kind = ? AND resolved_ts IS NULL AND last_seen_ts < ?',
            )
            .get(kind, now - 10 * MIN_MS).n,
          { kind },
        ),
      );
  if (tableExists(db, 'accessibility_outages')) {
    const r = db
      .prepare(
        'SELECT COUNT(*) AS n, MAX(last_seen_ts) AS ts FROM accessibility_outages WHERE active = 1',
      )
      .get();
    out.push(point('accessibility_active_outages', r.n));
    if (r.ts != null) out.push(point('accessibility_last_seen_age_seconds', (now - r.ts) / 1000));
  }
  return out;
}

// --- Cron jobs, from the status files bin/cron-run.sh writes ---
//
// statuses: [{ job, lastStart, lastEnd, lastExit, lastSuccess, lastSkip }] in
// epoch seconds (any may be null).
function jobMetrics(statuses) {
  const out = [];
  for (const s of statuses) {
    const labels = { job: s.job };
    out.push(point('job_last_end_timestamp_seconds', s.lastEnd, labels));
    out.push(point('job_last_exit_code', s.lastExit, labels));
    if (Number.isFinite(s.lastStart) && Number.isFinite(s.lastEnd))
      out.push(point('job_last_duration_seconds', s.lastEnd - s.lastStart, labels));
    out.push(point('job_last_success_timestamp_seconds', s.lastSuccess, labels));
    out.push(point('job_last_skip_timestamp_seconds', s.lastSkip, labels));
  }
  return out;
}

// --- Line protocol ---

function escapeTag(v) {
  return String(v).replace(/[,= \\]/g, (c) => `\\${c}`);
}

function toLineProtocol(points, nowMs) {
  const ts = `${Math.floor(nowMs)}000000`; // ns
  return points
    .filter(Boolean)
    .map((p) => {
      const tags = Object.entries(p.labels || {})
        .filter(([, v]) => v != null && v !== '')
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, v]) => `,${escapeTag(k)}=${escapeTag(v)}`)
        .join('');
      return `${p.name}${tags} value=${p.value} ${ts}`;
    })
    .join('\n');
}

function collectDbMetrics(db, { now = Date.now() } = {}) {
  return [
    ...feedMetrics(db, now),
    ...ctaRtMetrics(db, now),
    ...feedFetchMetrics(db, now),
    ...postMetrics(db, now),
    ...detectionMetrics(db, now),
    ...incidentMetrics(db, now),
  ].filter(Boolean);
}

module.exports = {
  PREFIX,
  AGE_BUCKETS,
  point,
  collectDbMetrics,
  jobMetrics,
  toLineProtocol,
  escapeTag,
};
