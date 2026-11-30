const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Path = require('node:path');
const Database = require('better-sqlite3');

const { collectDbMetrics, jobMetrics, toLineProtocol } = require('../../src/shared/metrics');
const { jobIntervals, maxIntervalSeconds } = require('../../src/shared/cronSchedule');
const { trackFetch } = require('../../src/shared/feedFetches');

const NOW = Date.parse('2026-11-29T16:00:00-06:00');
const MIN = 60_000;

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE observations (ts INTEGER NOT NULL, kind TEXT NOT NULL, route TEXT, vehicle_id TEXT);
    CREATE INDEX idx_obs_ts ON observations(ts);
    CREATE TABLE metra_trip_updates (ts INTEGER NOT NULL, trip_id TEXT);
    CREATE TABLE meta_signals (id INTEGER PRIMARY KEY, ts INTEGER, kind TEXT, line TEXT, source TEXT);
    CREATE TABLE disruption_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
      line TEXT NOT NULL, direction TEXT, source TEXT NOT NULL,
      posted INTEGER NOT NULL DEFAULT 0, post_uri TEXT, evidence TEXT
    );
    CREATE TABLE alert_posts (alert_id TEXT, kind TEXT, first_seen_ts INTEGER, last_seen_ts INTEGER, resolved_ts INTEGER);
    CREATE TABLE roundup_anchors (id INTEGER PRIMARY KEY, kind TEXT, ts INTEGER, post_uri TEXT, resolved_ts INTEGER);
    CREATE TABLE post_attempts (ts INTEGER, account TEXT, ok INTEGER, trimmed INTEGER, error TEXT);
    CREATE TABLE feed_fetches (ts INTEGER, feed TEXT, ok INTEGER, error TEXT);
  `);
  return db;
}

function find(points, name, labels = {}) {
  return points.find(
    (p) => p.name === `cta_${name}` && Object.entries(labels).every(([k, v]) => p.labels[k] === v),
  );
}

test('feed metrics per observation kind, plus Metra trip updates', () => {
  const db = freshDb();
  const ins = db.prepare(
    'INSERT INTO observations (ts, kind, route, vehicle_id) VALUES (?, ?, ?, ?)',
  );
  ins.run(NOW - MIN, 'bus', '22', '1');
  ins.run(NOW - MIN, 'bus', '49', '2');
  ins.run(NOW - 2 * MIN, 'bus', '22', '1');
  ins.run(NOW - 30 * MIN, 'train', 'red', 'r1');
  ins.run(NOW - 15 * 24 * 60 * MIN, 'bus', '22', '1'); // retention
  db.prepare('INSERT INTO metra_trip_updates (ts) VALUES (?)').run(NOW - 3 * MIN);

  const pts = collectDbMetrics(db, { now: NOW });
  assert.equal(find(pts, 'feed_last_observation_age_seconds', { feed: 'bus' }).value, 60);
  assert.equal(find(pts, 'feed_vehicles_last_poll', { feed: 'bus' }).value, 2);
  assert.equal(find(pts, 'feed_polls_10m', { feed: 'bus' }).value, 2);
  assert.equal(find(pts, 'routes_seen_15m', { feed: 'bus' }).value, 2);
  assert.equal(find(pts, 'feed_last_observation_age_seconds', { feed: 'train' }).value, 1800);
  assert.equal(find(pts, 'feed_polls_10m', { feed: 'train' }), undefined);
  assert.equal(
    find(pts, 'feed_oldest_row_age_seconds', { feed: 'observations' }).value,
    15 * 24 * 3600,
  );
  assert.equal(
    find(pts, 'feed_last_observation_age_seconds', { feed: 'metra-tripupdates' }).value,
    180,
  );
});

test('train polls are multi-line snapshots, not single-line video/speedmap writes', () => {
  const db = freshDb();
  const ins = db.prepare(
    'INSERT INTO observations (ts, kind, route, vehicle_id) VALUES (?, ?, ?, ?)',
  );
  for (const t of [NOW - 61_000, NOW - 31_000]) {
    for (let i = 0; i < 6; i++) ins.run(t, 'train', i < 3 ? 'red' : 'blue', `full${i}`);
  }
  // A Purple-only poll a second after the full one, and a Red-only one before.
  ins.run(NOW - 30_000, 'train', 'p', 'p1');
  ins.run(NOW - 30_000, 'train', 'p', 'p2');
  ins.run(NOW - 45_000, 'train', 'red', 'r1');

  const pts = collectDbMetrics(db, { now: NOW });
  assert.equal(find(pts, 'feed_vehicles_last_poll', { feed: 'train' }).value, 6);
  assert.equal(find(pts, 'feed_polls_10m', { feed: 'train' }).value, 2);
  assert.equal(find(pts, 'feed_last_observation_age_seconds', { feed: 'train' }).value, 30);
});

test('vehicles per route in the latest poll, with recently seen routes at 0', () => {
  const db = freshDb();
  const ins = db.prepare(
    'INSERT INTO observations (ts, kind, route, vehicle_id) VALUES (?, ?, ?, ?)',
  );
  ins.run(NOW - 40 * MIN, 'bus', '49', '9'); // seen this hour, gone now
  ins.run(NOW - MIN, 'bus', '22', '1');
  ins.run(NOW - MIN, 'bus', '22', '2');
  ins.run(NOW - 120 * MIN, 'bus', '8', '3'); // not seen this hour: no series
  for (const [line, rn] of [
    ['red', '801'],
    ['red', '802'],
    ['brn', '401'],
  ])
    ins.run(NOW - 30_000, 'train', line, rn);
  ins.run(NOW - 20_000, 'train', 'p', '501'); // single-line write, not a poll

  const pts = collectDbMetrics(db, { now: NOW });
  const by = (feed, route) => find(pts, 'vehicles_by_route', { feed, route });
  assert.equal(by('bus', '22').value, 2);
  assert.equal(by('bus', '22').labels.name, '22 Clark');
  assert.equal(by('bus', '49').value, 0);
  assert.equal(by('bus', '8'), undefined);
  assert.equal(by('train', 'red').value, 2);
  assert.equal(by('train', 'red').labels.name, 'Red');
  assert.equal(by('train', 'brn').value, 1);
  assert.equal(by('train', 'p').value, 0);
});

test('fetch outcomes per feed over 10 min and 24h (Bus Tracker usage)', () => {
  const db = freshDb();
  const f = db.prepare('INSERT INTO feed_fetches VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 5; i++) f.run(NOW - (i + 1) * MIN, 'bus:getvehicles', 1, null);
  f.run(NOW - 2 * 60 * MIN, 'bus:getvehicles', 1, null); // in 24h, not 10m
  f.run(NOW - MIN, 'metra:positions', 0, 'Request failed with status code 500');
  const pts = collectDbMetrics(db, { now: NOW });
  assert.equal(find(pts, 'feed_fetches_10m', { feed: 'bus:getvehicles', result: 'ok' }).value, 5);
  assert.equal(find(pts, 'feed_fetches_24h', { feed: 'bus:getvehicles', result: 'ok' }).value, 6);
  assert.equal(
    find(pts, 'feed_fetches_10m', { feed: 'metra:positions', result: 'error' }).value,
    1,
  );
  assert.equal(find(pts, 'feed_last_ok_fetch_age_seconds', { feed: 'metra:positions' }), undefined);
});

test('incident lifecycles: silences, roundups, official alerts by kind', () => {
  const db = freshDb();
  const dis = db.prepare(
    'INSERT INTO disruption_events (ts, kind, line, source, posted, post_uri) VALUES (?, ?, ?, ?, ?, ?)',
  );
  dis.run(NOW - 26 * 60 * MIN, 'train', 'red', 'observed', 1, 'at://a'); // stuck
  dis.run(NOW - 60 * MIN, 'bus', '22', 'observed-thin', 1, 'at://b');
  dis.run(NOW - 40 * MIN, 'bus', '22', 'observed-clear', 0, null); // resolved in 20 min
  dis.run(NOW - 5 * MIN, 'metra', 'UP-N', 'cancellation', 1, 'at://c'); // own lifecycle: ignored
  db.prepare(
    'INSERT INTO roundup_anchors (kind, ts, post_uri, resolved_ts) VALUES (?, ?, ?, ?)',
  ).run('bus', NOW - 10 * MIN, 'at://r', null);
  const a = db.prepare(
    'INSERT INTO alert_posts (alert_id, kind, first_seen_ts, last_seen_ts, resolved_ts) VALUES (?, ?, ?, ?, ?)',
  );
  a.run('reroute', 'bus', NOW - 60 * 24 * 60 * MIN, NOW - MIN, null); // long, still listed
  a.run('stuck', 'metra', NOW - 3 * 60 * MIN, NOW - 30 * MIN, null); // gone from feed

  const pts = collectDbMetrics(db, { now: NOW });
  assert.equal(find(pts, 'open_incidents', { type: 'silence' }).value, 1);
  assert.equal(find(pts, 'open_incidents_by_age', { type: 'silence', age: '1d-7d' }).value, 1);
  assert.equal(find(pts, 'open_incident_oldest_age_seconds', { type: 'silence' }).value, 26 * 3600);
  assert.equal(
    find(pts, 'resolved_incident_duration_seconds', { type: 'silence', stat: 'max' }).value,
    1200,
  );
  assert.equal(find(pts, 'open_incidents', { type: 'roundup' }).value, 1);
  assert.equal(find(pts, 'official_alerts_open_not_in_feed', { kind: 'metra' }).value, 1);
  assert.equal(find(pts, 'official_alerts_open_not_in_feed', { kind: 'bus' }).value, 0);
  assert.equal(
    find(pts, 'open_incidents_by_age', { type: 'official-alert', age: 'gt7d' }).value,
    1,
  );
});

test('post outcomes per account', () => {
  const db = freshDb();
  const p = db.prepare('INSERT INTO post_attempts VALUES (?, ?, ?, ?, ?)');
  p.run(NOW - 5 * MIN, 'ctabusinsights.bsky.social', 1, 0, null);
  p.run(NOW - 4 * MIN, 'ctabusinsights.bsky.social', 0, 0, 'grapheme too big');
  const pts = collectDbMetrics(db, { now: NOW });
  const acct = { account: 'ctabusinsights.bsky.social' };
  assert.equal(find(pts, 'posts_24h', { ...acct, result: 'failed' }).value, 1);
  assert.equal(find(pts, 'post_last_ok_age_seconds', acct).value, 300);
});

test('job metrics and line protocol carry the cta_ prefix', () => {
  const pts = jobMetrics([
    {
      job: 'bus-gaps',
      lastStart: 100,
      lastEnd: 130,
      lastExit: 0,
      lastSuccess: 130,
      lastSkip: null,
    },
  ]).filter(Boolean);
  assert.equal(
    toLineProtocol(pts.slice(0, 1), 1000),
    'cta_job_last_end_timestamp_seconds,job=bus-gaps value=130 1000000000',
  );
});

test('crontab intervals understand the R=…/cron-run.sh alias', () => {
  const text = [
    'R=/path/to/cta-insights/bin/cron-run.sh',
    '0-58/2  *  *  *  *   $R train-pulse      bin/train/pulse.js',
    '13-58/15 *  *  *  *  $R bus-thin-gaps    bin/bus/thin-gaps.js',
    '20      10 *  *  0   $R bus-recap        bin/bus/recap.js   --window=week',
    '30      10 1  *  *   $R bus-recap        bin/bus/recap.js   --window=month',
    '*/15    *  *  *  *   CTA_INSIGHTS=/x /bin/sh /x/bin/push-web-data.sh >> log 2>&1',
  ].join('\n');
  assert.deepEqual(Object.fromEntries(jobIntervals(text)), {
    'train-pulse': 120,
    'bus-thin-gaps': 900,
    'bus-recap': 7 * 86400,
  });
  assert.equal(maxIntervalSeconds(['1-59/20', '*', '*', '*', '*']), 1200);
  // Monthly: the worst gap is a 31-day month.
  assert.equal(maxIntervalSeconds(['0', '4', '1', '*', '*']), 31 * 86400);
});

test('every cron-run.sh job in the real crontab parses', () => {
  const text = Fs.readFileSync(Path.join(__dirname, '..', '..', 'cron', 'crontab.txt'), 'utf8');
  const jobs = new Set(
    text
      .split('\n')
      .filter((l) => /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\$R\s/.test(l.trim()))
      .map((l) => l.trim().split(/\s+/)[6]),
  );
  const intervals = jobIntervals(text);
  assert.ok(jobs.size >= 30, `got ${jobs.size}`);
  assert.deepEqual([...intervals.keys()].sort(), [...jobs].sort());
});

test('trackFetch records ok, thrown errors, and errors inside a 200 body', async () => {
  const rec = [];
  const record = (o) => rec.push(o);
  assert.equal(await trackFetch('bus:getvehicles', async () => 'r', { record }), 'r');
  await assert.rejects(
    trackFetch(
      'metra:positions',
      async () => {
        throw new Error('status code 500');
      },
      { record },
    ),
  );
  await trackFetch('bus:getvehicles', async () => ({ data: 'x' }), {
    record,
    check: () => 'Transaction limit for current day has been exceeded.',
  });
  assert.deepEqual(rec, [
    { feed: 'bus:getvehicles', ok: true },
    { feed: 'metra:positions', ok: false, error: 'status code 500' },
    {
      feed: 'bus:getvehicles',
      ok: false,
      error: 'Transaction limit for current day has been exceeded.',
    },
  ]);
});
