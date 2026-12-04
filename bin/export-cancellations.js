#!/usr/bin/env node
// Publishes cancellations.json: per service day, per CTA line and bus route,
// trips CTA confirmed cancelled (GTFS-realtime) vs trips scheduled, with the
// cancelled trips' scheduled start hours. Read by the line/route pages of
// chicagotransitalerts.app; run by bin/push-web-data.sh. docs/CTA_GTFS_RT.md.
//
// Also snapshots the day's denominators into the history DB (the schedule DB
// only covers yesterday..a week out, and cta_rt_polls rolls off at 7 days), so
// it must run at least daily; push-web-data runs it every 15 min.
require('../src/shared/env');

const Fs = require('node:fs');
const Path = require('node:path');
const { scheduledTripCounts } = require('../src/shared/gtfs');
const { routeOf } = require('../src/shared/ctaRt');
const { normalizeTrainLine } = require('../src/shared/observationDescribe');
const { chicagoWallTime } = require('../src/shared/chicagoTime');
const store = require('../src/shared/ctaRtStore');

// First observe-cta-rt poll in production.
const CTA_RT_DATA_START_TS = Date.parse('2026-12-04T20:26:03Z');
const WINDOW_DAYS = 90;
const POLL_INTERVAL_MS = 30 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const ymd = (d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;

// The service day YYYYMMDD runs 3 AM to 3 AM Chicago time.
function serviceDayStartMs(date) {
  return chicagoWallTime(
    +date.slice(0, 4),
    +date.slice(4, 6),
    +date.slice(6, 8),
    3,
    0,
    0,
  ).getTime();
}

// Share of the service day observe-cta-rt actually polled, measured against
// the part of the day that had happened by `now`. The first day (tracking
// began 14:26) reads as partial, which it is: earlier cancellations were missed.
function coverageFor(date, polls, now) {
  const start = serviceDayStartMs(date);
  const end = Math.min(start + DAY_MS, now);
  if (!(end > start)) return null;
  return Math.min(1, Math.round((polls / ((end - start) / POLL_INTERVAL_MS)) * 1000) / 1000);
}

// Snapshot scheduled-trip counts for yesterday and today while the schedule
// DB still covers them.
function snapshotDenominators(now, { counts = scheduledTripCounts } = {}) {
  const today = store.chicagoServiceDate(now);
  for (const date of [store.chicagoServiceDate(now - DAY_MS), today]) {
    const rows = counts(date);
    if (!rows) continue;
    store.snapshotScheduledTrips(
      date,
      rows.map((r) => {
        const { kind, route } = routeOf(r.route);
        return {
          kind,
          route: kind === 'train' ? normalizeTrainLine(route) : route,
          scheduled: r.scheduled,
        };
      }),
    );
  }
}

function buildCancellationsPayload({ now = Date.now(), inputs } = {}) {
  const sinceDate = store.chicagoServiceDate(
    Math.max(now - (WINDOW_DAYS - 1) * DAY_MS, CTA_RT_DATA_START_TS),
  );
  const { cancellations, scheduled, coverage } =
    inputs ?? store.readDailyCancellationInputs(sinceDate);
  const days = new Map();
  const entry = (date, kind, route) => {
    if (!days.has(date)) days.set(date, { train: {}, bus: {} });
    const bucket = days.get(date)[kind];
    if (!bucket) return null;
    bucket[route] ??= { cancelled: 0, scheduled: null };
    return bucket[route];
  };
  for (const s of scheduled) {
    const e = entry(s.serviceDate, s.kind, s.route);
    if (e) e.scheduled = s.scheduled;
  }
  for (const c of cancellations) {
    const route = c.kind === 'train' ? normalizeTrainLine(c.route) : c.route;
    const e = entry(c.serviceDate, c.kind, route);
    if (!e) continue;
    e.cancelled += c.n;
    if (c.hour != null) {
      e.by_hour ??= {};
      e.by_hour[c.hour] = (e.by_hour[c.hour] || 0) + c.n;
    }
  }
  const pollsByDate = new Map(coverage.map((c) => [c.serviceDate, c.polls]));
  return {
    schema_version: 1,
    generated_at: now,
    data_start_ts: CTA_RT_DATA_START_TS,
    window_days: WINDOW_DAYS,
    definition:
      'Trips CTA marked CANCELED in its GTFS-realtime trip updates, seen in at least 2 polls and never later seen running, per service day (3 AM to 3 AM Chicago time). scheduled = trips the static GTFS schedule runs that day; loop lines (Brown, Orange, Pink, Purple, Yellow) count each leg of a round trip. by_hour = cancelled trips by scheduled start hour, Chicago time. coverage = share of the day the feed was polled; below 1, cancellations may be undercounted.',
    days: [...days.keys()]
      .filter((d) => d >= sinceDate)
      .sort()
      .map((date) => ({
        date: ymd(date),
        coverage: coverageFor(date, pollsByDate.get(date) || 0, now),
        ...days.get(date),
      })),
  };
}

function main(argv = process.argv.slice(2)) {
  const outPath = argv[0] || Path.join(__dirname, '..', 'tmp', 'web-data', 'cancellations.json');
  const now = Date.now();
  snapshotDenominators(now);
  store.updateDailyCoverage();
  const payload = buildCancellationsPayload({ now });
  Fs.mkdirSync(Path.dirname(outPath), { recursive: true });
  Fs.writeFileSync(outPath, `${JSON.stringify(payload)}\n`);
  console.log(`wrote ${outPath} (${payload.days.length} service days)`);
}

module.exports = {
  CTA_RT_DATA_START_TS,
  coverageFor,
  serviceDayStartMs,
  snapshotDenominators,
  buildCancellationsPayload,
};

if (require.main === module) main();
