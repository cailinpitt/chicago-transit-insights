// Storage + reads for CTA GTFS-realtime (tables in history.js#db()):
// cta_trip_cancellations, cta_vehicle_trips, cta_rt_polls. docs/CTA_GTFS_RT.md.

const { getDb } = require('./history');
const { chicagoWallTime } = require('./chicagoTime');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// Confirmed = seen in at least this many polls (absorbs tick-to-tick churn).
const MIN_SEEN = 2;

// YYYYMMDD service date for `ms`. Trips after midnight belong to the previous
// service day until 3 AM (CTA schedules them as 24:xx-26:xx).
function chicagoServiceDate(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(new Date(ms - 3 * HOUR_MS))
    .replace(/-/g, '');
}

// Seconds into the service day for `ms`, on the GTFS clock (1 AM = 25:00 =
// 90000 until the 3 AM rollover), so it compares directly with sched_*_sec.
function serviceSecondsOfDay(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms - 3 * HOUR_MS));
  const g = (k) => +parts.find((p) => p.type === k).value;
  return (g('hour') % 24) * 3600 + g('minute') * 60 + g('second') + 3 * 3600;
}

function gtfsTimeToSec(s) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(s || '');
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null;
}

const keyOf = (serviceDate, tripId) => `${serviceDate}|${tripId}`;

// Share of the Tracker snapshot the GTFS-rt vehicle feed also reports, per mode.
// tracker = { bus: Set<vid>, train: Set<'line:rn'> } (either may be null).
function trackerAgreement(vehicles, tracker) {
  const rtBus = new Set();
  const rtTrain = new Set();
  for (const v of vehicles) {
    if (v.vehicleId == null) continue;
    if (v.kind === 'bus') rtBus.add(String(v.vehicleId));
    else if (v.kind === 'train') rtTrain.add(`${v.route}:${v.vehicleId}`);
  }
  const matched = (set, rt) => (set ? [...set].filter((id) => rt.has(id)).length : null);
  return {
    busTracker: tracker?.bus ? tracker.bus.size : null,
    busMatched: matched(tracker?.bus, rtBus),
    trainTracker: tracker?.train ? tracker.train.size : null,
    trainMatched: matched(tracker?.train, rtTrain),
  };
}

// Vehicle ids in the newest Bus/Train Tracker poll near `now` (observations).
// Train polls must span more than one line: single-line polls from the video
// and speedmap jobs aren't full snapshots (see metrics.js#pollFilter).
function readTrackerSnapshot(now = Date.now(), db = getDb()) {
  const obs = 'observations INDEXED BY idx_obs_ts';
  const busTs = db
    .prepare(`SELECT MAX(ts) AS ts FROM ${obs} WHERE ts >= ? AND kind = 'bus'`)
    .get(now - 90 * 1000)?.ts;
  const trainTs = db
    .prepare(
      `SELECT ts FROM ${obs} WHERE ts >= ? AND kind = 'train'
       GROUP BY ts HAVING COUNT(DISTINCT route) > 1 ORDER BY ts DESC LIMIT 1`,
    )
    .get(now - 60 * 1000)?.ts;
  const ids = (sql, ts) => (ts == null ? null : new Set(db.prepare(sql).pluck().all(ts)));
  return {
    bus: ids(`SELECT vehicle_id FROM ${obs} WHERE ts = ? AND kind = 'bus'`, busTs),
    train: ids(
      `SELECT route || ':' || vehicle_id FROM ${obs}
       WHERE ts = ? AND kind = 'train' AND COALESCE(approx, 0) = 0`,
      trainTs,
    ),
  };
}

// Persist one poll of both feeds. `resolveTrip(tripId)` returns sched_trips
// facts ({ directionId, direction, startSec, endSec }) or null.
function recordCtaRtPoll(
  { now = Date.now(), feedTs = null, vehicles = [], tripUpdates = [], tracker = null },
  { resolveTrip = () => null, db = getDb() } = {},
) {
  const canceled = new Map();
  for (const t of tripUpdates) {
    if (t.scheduleRelationship !== 'CANCELED' || !t.tripId || !t.route) continue;
    const serviceDate = t.startDate || chicagoServiceDate(now);
    canceled.set(keyOf(serviceDate, t.tripId), { ...t, serviceDate });
  }

  const upsertCx = db.prepare(`
    INSERT INTO cta_trip_cancellations
      (service_date, trip_id, kind, route, direction_id, direction, sched_start_sec,
       sched_end_sec, run, first_seen_ts, last_seen_ts, seen_count)
    VALUES (@serviceDate, @tripId, @kind, @route, @directionId, @direction, @startSec,
            @endSec, @run, @now, @now, 1)
    ON CONFLICT (service_date, trip_id) DO UPDATE SET
      last_seen_ts = excluded.last_seen_ts,
      seen_count = seen_count + 1,
      run = COALESCE(cta_trip_cancellations.run, excluded.run),
      direction_id = COALESCE(cta_trip_cancellations.direction_id, excluded.direction_id),
      direction = COALESCE(cta_trip_cancellations.direction, excluded.direction),
      sched_start_sec = COALESCE(cta_trip_cancellations.sched_start_sec, excluded.sched_start_sec),
      sched_end_sec = COALESCE(cta_trip_cancellations.sched_end_sec, excluded.sched_end_sec)
  `);
  const upsertVehicle = db.prepare(`
    INSERT OR REPLACE INTO cta_vehicle_trips
      (kind, vehicle_id, route, trip_id, start_time, start_date, direction_id, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const revoke = db.prepare(
    'UPDATE cta_trip_cancellations SET revoked_ts = ? WHERE service_date = ? AND trip_id = ? AND revoked_ts IS NULL',
  );
  const insertPoll = db.prepare(`
    INSERT OR REPLACE INTO cta_rt_polls
      (ts, feed_ts, bus_vehicles, train_vehicles, trip_updates, bus_canceled, train_canceled,
       bus_tracker, bus_matched, train_tracker, train_matched)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let revoked = 0;
  db.transaction(() => {
    for (const t of canceled.values()) {
      const sched = resolveTrip(t.tripId);
      upsertCx.run({
        serviceDate: t.serviceDate,
        tripId: t.tripId,
        kind: t.kind,
        route: t.route,
        directionId: t.directionId ?? sched?.directionId ?? null,
        direction: sched?.direction ?? null,
        startSec: sched?.startSec ?? gtfsTimeToSec(t.startTime),
        endSec: sched?.endSec ?? null,
        run: t.vehicleId ?? null,
        now,
      });
    }

    // Revoked = a vehicle actually reports running the trip. Predictions alone
    // don't count: upcoming trips on a bus's block carry them before it starts.
    const open = new Set(
      db
        .prepare(
          `SELECT service_date || '|' || trip_id FROM cta_trip_cancellations
           WHERE revoked_ts IS NULL AND last_seen_ts >= ?`,
        )
        .pluck()
        .all(now - DAY_MS),
    );
    for (const v of vehicles) {
      if (v.vehicleId != null)
        upsertVehicle.run(
          v.kind,
          String(v.vehicleId),
          v.route,
          v.tripId,
          v.startTime,
          v.startDate,
          v.directionId,
          now,
        );
      if (!v.tripId || v.scheduleRelationship === 'CANCELED') continue;
      const serviceDate = v.startDate || chicagoServiceDate(now);
      const key = keyOf(serviceDate, v.tripId);
      if (open.has(key) && !canceled.has(key)) {
        revoked += revoke.run(now, serviceDate, v.tripId).changes;
        open.delete(key);
      }
    }

    const agreement = trackerAgreement(vehicles, tracker);
    const count = (list, kind) => list.filter((x) => x.kind === kind).length;
    const cx = [...canceled.values()];
    insertPoll.run(
      now,
      feedTs,
      count(vehicles, 'bus'),
      count(vehicles, 'train'),
      tripUpdates.length,
      count(cx, 'bus'),
      count(cx, 'train'),
      agreement.busTracker,
      agreement.busMatched,
      agreement.trainTracker,
      agreement.trainMatched,
    );
  })();

  return { canceled: canceled.size, revoked };
}

// Confirmed cancellations for one route on one service date.
function getCancellations(
  { kind, route, serviceDate, confirmedOnly = true },
  { db = getDb() } = {},
) {
  const rows = db
    .prepare(
      `SELECT trip_id AS tripId, kind, route, direction_id AS directionId, direction,
              sched_start_sec AS startSec, sched_end_sec AS endSec, run,
              first_seen_ts AS firstSeenTs, last_seen_ts AS lastSeenTs,
              seen_count AS seenCount, revoked_ts AS revokedTs
       FROM cta_trip_cancellations WHERE kind = ? AND route = ? AND service_date = ?`,
    )
    .all(kind, String(route), serviceDate);
  return confirmedOnly ? rows.filter(isConfirmed) : rows;
}

const isConfirmed = (c) => c.seenCount >= MIN_SEEN && c.revokedTs == null;

// Confirmed cancellations for every route of one mode on a service date,
// grouped by route.
function getCancellationsByRoute({ kind, serviceDate }, { db = getDb() } = {}) {
  const rows = db
    .prepare(
      `SELECT trip_id AS tripId, route, direction_id AS directionId, direction,
              sched_start_sec AS startSec, sched_end_sec AS endSec
       FROM cta_trip_cancellations
       WHERE kind = ? AND service_date = ? AND seen_count >= ? AND revoked_ts IS NULL`,
    )
    .all(kind, serviceDate, MIN_SEEN);
  const byRoute = new Map();
  for (const r of rows) {
    if (!byRoute.has(r.route)) byRoute.set(r.route, []);
    byRoute.get(r.route).push(r);
  }
  return byRoute;
}

// The trip a bus (vid) / train (rn) on `route` is running per the GTFS-rt
// vehicle feed, if seen within `maxAgeMs`: { tripId, startTime, startDate,
// directionId, ts } or null.
function getVehicleTrip(
  { kind, vehicleId, route, now = Date.now(), maxAgeMs = 3 * 60 * 1000 },
  { db = getDb() } = {},
) {
  if (vehicleId == null) return null;
  return (
    db
      .prepare(
        `SELECT trip_id AS tripId, start_time AS startTime, start_date AS startDate,
                direction_id AS directionId, ts
         FROM cta_vehicle_trips
         WHERE kind = ? AND vehicle_id = ? AND route = ? AND ts >= ? AND trip_id IS NOT NULL`,
      )
      .get(kind, String(vehicleId), String(route), now - maxAgeMs) ?? null
  );
}

// --- Daily cancellation-rate inputs (bin/export-cancellations.js) ---

// A day polled at least this fully counts as complete (website + recaps).
const FULL_COVERAGE = 0.95;
const POLL_INTERVAL_MS = 30 * 1000;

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

// Upsert one service date's scheduled-trip counts: [{ kind, route, scheduled }].
function snapshotScheduledTrips(serviceDate, counts, { db = getDb() } = {}) {
  const upsert = db.prepare(
    `INSERT INTO cta_scheduled_trips_daily (service_date, kind, route, scheduled)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (service_date, kind, route) DO UPDATE SET scheduled = excluded.scheduled`,
  );
  db.transaction(() => {
    for (const c of counts) upsert.run(serviceDate, c.kind, String(c.route), c.scheduled);
  })();
}

// Fold cta_rt_polls (7-day rolloff) into per-service-date poll counts, never
// lowering a stored count (an older day's polls may already be partly gone).
function updateDailyCoverage({ db = getDb() } = {}) {
  const byDate = new Map();
  for (const ts of db.prepare('SELECT ts FROM cta_rt_polls').pluck().all()) {
    const d = chicagoServiceDate(ts);
    byDate.set(d, (byDate.get(d) || 0) + 1);
  }
  const upsert = db.prepare(
    `INSERT INTO cta_rt_daily_coverage (service_date, polls) VALUES (?, ?)
     ON CONFLICT (service_date) DO UPDATE SET polls = MAX(polls, excluded.polls)`,
  );
  db.transaction(() => {
    for (const [d, n] of byDate) upsert.run(d, n);
  })();
}

// Confirmed cancellations per (service_date, kind, route, hour of scheduled
// start on the Chicago clock) since `sinceDate`, plus the stored denominators.
function readDailyCancellationInputs(sinceDate, { db = getDb() } = {}) {
  return {
    cancellations: db
      .prepare(
        `SELECT service_date AS serviceDate, kind, route,
                CASE WHEN sched_start_sec IS NULL THEN NULL ELSE (sched_start_sec / 3600) % 24 END AS hour,
                COUNT(*) AS n
         FROM cta_trip_cancellations
         WHERE service_date >= ? AND seen_count >= ? AND revoked_ts IS NULL
         GROUP BY service_date, kind, route, hour`,
      )
      .all(sinceDate, MIN_SEEN),
    scheduled: db
      .prepare(
        `SELECT service_date AS serviceDate, kind, route, scheduled
         FROM cta_scheduled_trips_daily WHERE service_date >= ?`,
      )
      .all(sinceDate),
    coverage: db
      .prepare(
        'SELECT service_date AS serviceDate, polls FROM cta_rt_daily_coverage WHERE service_date >= ?',
      )
      .all(sinceDate),
  };
}

// An episode closes once it has gone this long without matching.
const SERVICE_CUT_CLOSE_MS = 6 * 60 * 1000;

// Fold one detector run into service_cuts. `cuts`: [{ line, directionId,
// towards, cancelled, scheduled, share, cancelledTripIds, text }]. Extends the
// open episode for the same line/direction (keeping the peak share's text and
// the union of cancelled trips), reopens today's closed one if it shares a
// cancelled trip (a share hovering at the threshold flickers as the window
// slides), opens a new one otherwise, and closes open episodes that haven't
// matched for SERVICE_CUT_CLOSE_MS. Returns the ids of episodes opened this run.
function recordServiceCuts({ kind, serviceDate, cuts, now = Date.now() }, { db = getDb() } = {}) {
  const findOpen = db.prepare(
    `SELECT * FROM service_cuts WHERE kind = ? AND line = ? AND direction_id IS ?
     AND service_date = ? AND closed_ts IS NULL ORDER BY id DESC LIMIT 1`,
  );
  const findClosed = db.prepare(
    `SELECT * FROM service_cuts WHERE kind = ? AND line = ? AND direction_id IS ?
     AND service_date = ? AND closed_ts IS NOT NULL ORDER BY id DESC LIMIT 1`,
  );
  const reopen = db.prepare('UPDATE service_cuts SET closed_ts = NULL WHERE id = ?');
  const insert = db.prepare(`
    INSERT INTO service_cuts (kind, line, direction_id, towards, service_date, opened_ts, last_ts,
      peak_cancelled, peak_scheduled, peak_share, cancelled_trip_ids, text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const extend = db.prepare(`
    UPDATE service_cuts SET last_ts = ?, cancelled_trip_ids = ?, peak_cancelled = ?,
      peak_scheduled = ?, peak_share = ?, text = ? WHERE id = ?
  `);
  const opened = [];
  db.transaction(() => {
    db.prepare(
      'UPDATE service_cuts SET closed_ts = last_ts WHERE kind = ? AND closed_ts IS NULL AND last_ts < ?',
    ).run(kind, now - SERVICE_CUT_CLOSE_MS);
    for (const c of cuts) {
      let open = findOpen.get(kind, c.line, c.directionId ?? null, serviceDate);
      if (!open) {
        const prev = findClosed.get(kind, c.line, c.directionId ?? null, serviceDate);
        if (
          prev &&
          JSON.parse(prev.cancelled_trip_ids).some((id) => c.cancelledTripIds.includes(id))
        ) {
          reopen.run(prev.id);
          open = prev;
        }
      }
      if (!open) {
        const r = insert.run(
          kind,
          c.line,
          c.directionId ?? null,
          c.towards ?? null,
          serviceDate,
          now,
          now,
          c.cancelled,
          c.scheduled,
          c.share,
          JSON.stringify(c.cancelledTripIds),
          c.text,
        );
        opened.push(Number(r.lastInsertRowid));
        continue;
      }
      const trips = [...new Set([...JSON.parse(open.cancelled_trip_ids), ...c.cancelledTripIds])];
      const peak = c.share > open.peak_share;
      extend.run(
        now,
        JSON.stringify(trips),
        peak ? c.cancelled : open.peak_cancelled,
        peak ? c.scheduled : open.peak_scheduled,
        peak ? c.share : open.peak_share,
        peak ? c.text : open.text,
        open.id,
      );
    }
  })();
  return opened;
}

function openServiceCut({ kind, line, directionId, serviceDate }, { db = getDb() } = {}) {
  return db
    .prepare(
      `SELECT * FROM service_cuts WHERE kind = ? AND line = ? AND direction_id IS ?
       AND service_date = ? AND closed_ts IS NULL ORDER BY id DESC LIMIT 1`,
    )
    .get(kind, line, directionId ?? null, serviceDate);
}

function markServiceCutPosted(id, postUri, { db = getDb() } = {}) {
  db.prepare('UPDATE service_cuts SET posted = 1, post_uri = ? WHERE id = ?').run(postUri, id);
}

// observe-cta-rt delivered polls continuously over the window. Without that,
// "no cancellations" can't be told apart from "not watching".
function isCtaRtFeedHealthy(now, windowMs, { db = getDb() } = {}) {
  const { isFeedHealthy } = require('../metra/cancellations');
  const ts = db
    .prepare('SELECT ts FROM cta_rt_polls WHERE ts >= ?')
    .pluck()
    .all(now - windowMs);
  return isFeedHealthy(ts, now, { windowMs, maxStaleMs: 5 * 60 * 1000, maxGapMs: 8 * 60 * 1000 });
}

// Cancelled trips expressed as vehicles-in-service over [fromSec, toSec)
// (seconds of the service day): each trip's overlap with the window ÷ window
// length. The same area-under-the-curve unit as the ghost detectors'
// expectedActive, so the two compare directly. Trips without a scheduled
// window are skipped.
function cancelledActiveEquivalent(cancellations, fromSec, toSec) {
  const span = toSec - fromSec;
  if (!(span > 0)) return 0;
  let sum = 0;
  for (const c of cancellations) {
    if (c.startSec == null || c.endSec == null) continue;
    const overlap = Math.min(c.endSec, toSec) - Math.max(c.startSec, fromSec);
    if (overlap > 0) sum += overlap / span;
  }
  return sum;
}

module.exports = {
  MIN_SEEN,
  chicagoServiceDate,
  serviceSecondsOfDay,
  gtfsTimeToSec,
  trackerAgreement,
  readTrackerSnapshot,
  recordCtaRtPoll,
  getCancellations,
  isConfirmed,
  getCancellationsByRoute,
  isCtaRtFeedHealthy,
  recordServiceCuts,
  openServiceCut,
  markServiceCutPosted,
  FULL_COVERAGE,
  serviceDayStartMs,
  coverageFor,
  getVehicleTrip,
  snapshotScheduledTrips,
  updateDailyCoverage,
  readDailyCancellationInputs,
  SERVICE_CUT_CLOSE_MS,
  cancelledActiveEquivalent,
};
