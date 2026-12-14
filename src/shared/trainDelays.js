// L on-time performance from CTA GTFS-realtime trip updates (record-only):
// each running train's delay = its predicted arrival at the next stop minus
// that stop's scheduled time on its trip, plus the forecast at the trip's last
// stop. One row per trip in cta_train_delays. docs/CTA_GTFS_RT.md.

const { chicagoWallTime } = require('./chicagoTime');
const { getDb } = require('./history');

// A trip finished on time if it reached its last stop no more than 1 min
// early and 5 min late.
const ON_TIME_EARLY_SEC = 60;
const ON_TIME_LATE_SEC = 5 * 60;
// The last-stop forecast stands in for the actual arrival once the train is
// this close to the end.
const FINAL_MAX_STOPS_LEFT = 3;
// Gone from the feed this long = the trip is over.
const FINISHED_AFTER_MS = 5 * 60 * 1000;
const MAX_ABS_DELAY_SEC = 3 * 60 * 60;
// CTA's feed sometimes tags a train with a later trip than it's running (seen
// 2026-12-13: an Orange train finishing a round trip at Midway tagged with the
// trip starting 10 min earlier, reading 48 min early). L trains don't run more
// than ~5 min early, so anything earlier than this is a wrong tag, not data.
const MAX_EARLY_SEC = 10 * 60;

// GTFS times count from noon minus 12 h on the service date.
function gtfsDayStartMs(serviceDate) {
  const y = +serviceDate.slice(0, 4);
  const m = +serviceDate.slice(4, 6);
  const d = +serviceDate.slice(6, 8);
  return chicagoWallTime(y, m, d, 12, 0, 0).getTime() - 12 * 60 * 60 * 1000;
}

function nearest(values, target) {
  let best = null;
  for (const v of values)
    if (best == null || Math.abs(v - target) < Math.abs(best - target)) best = v;
  return best;
}

// Samples for trains a vehicle is running right now (a trip update alone can
// be a future block trip). `stopTimes(tripId)` → gtfs.railStopTimes shape.
function trainDelaySamples({ tripUpdates, vehicles, stopTimes }) {
  const running = new Map();
  for (const v of vehicles || [])
    if (v.kind === 'train' && v.tripId) running.set(v.tripId, v.vehicleId);
  const out = [];
  for (const tu of tripUpdates || []) {
    if (tu.kind !== 'train' || !tu.nextStop || !tu.startDate || !running.has(tu.tripId)) continue;
    const st = stopTimes(tu.tripId);
    const times = st?.byStop.get(tu.nextStop.stopId);
    if (!times) continue;
    const base = gtfsDayStartMs(tu.startDate);
    const predictedSec = (tu.nextStop.timeMs - base) / 1000;
    const delaySec = Math.round(predictedSec - nearest(times, predictedSec));
    if (delaySec < -MAX_EARLY_SEC || delaySec > MAX_ABS_DELAY_SEC) continue;
    const finalDelaySec =
      tu.finalStop?.stopId === st.lastStopId
        ? Math.round((tu.finalStop.timeMs - base) / 1000 - st.lastSec)
        : null;
    out.push({
      serviceDate: tu.startDate,
      tripId: tu.tripId,
      route: tu.route,
      directionId: tu.directionId,
      run: running.get(tu.tripId) ?? null,
      startSec: st.firstSec,
      endSec: st.lastSec,
      delaySec,
      finalDelaySec:
        finalDelaySec != null &&
        finalDelaySec >= -MAX_EARLY_SEC &&
        finalDelaySec <= MAX_ABS_DELAY_SEC
          ? finalDelaySec
          : null,
      stopsLeft: tu.stopUpdates,
    });
  }
  return out;
}

function recordTrainDelays(samples, now = Date.now(), { db = getDb() } = {}) {
  if (samples.length === 0) return 0;
  const upsert = db.prepare(`
    INSERT INTO cta_train_delays (service_date, trip_id, route, direction_id, run, sched_start_sec,
      sched_end_sec, first_ts, last_ts, samples, sum_delay_sec, max_delay_sec, first_delay_sec,
      last_delay_sec, final_delay_sec, final_stops_left)
    VALUES (@serviceDate, @tripId, @route, @directionId, @run, @startSec, @endSec, @now, @now, 1,
      @delaySec, @delaySec, @delaySec, @delaySec, @finalDelaySec, @finalStopsLeft)
    ON CONFLICT (service_date, trip_id) DO UPDATE SET
      last_ts = excluded.last_ts,
      run = COALESCE(excluded.run, run),
      samples = samples + 1,
      sum_delay_sec = sum_delay_sec + excluded.sum_delay_sec,
      max_delay_sec = MAX(max_delay_sec, excluded.max_delay_sec),
      last_delay_sec = excluded.last_delay_sec,
      final_delay_sec = COALESCE(excluded.final_delay_sec, final_delay_sec),
      final_stops_left = COALESCE(excluded.final_stops_left, final_stops_left)
  `);
  db.transaction(() => {
    for (const s of samples)
      upsert.run({
        ...s,
        directionId: s.directionId ?? null,
        run: s.run == null ? null : String(s.run),
        now,
        finalStopsLeft: s.finalDelaySec == null ? null : s.stopsLeft,
      });
  })();
  return samples.length;
}

const median = (xs) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const isOnTime = (sec) => sec >= -ON_TIME_EARLY_SEC && sec <= ON_TIME_LATE_SEC;

// Per line for one service date: trains running now and their median delay,
// and trips finished so far with their on-time share and median final delay.
function summarizeTrainDelays({ serviceDate, now = Date.now() }, { db = getDb() } = {}) {
  const rows = db
    .prepare(
      `SELECT route, last_ts AS lastTs, last_delay_sec AS lastDelay, final_delay_sec AS finalDelay,
              final_stops_left AS stopsLeft
       FROM cta_train_delays WHERE service_date = ?`,
    )
    .all(serviceDate);
  const byLine = new Map();
  for (const r of rows) {
    if (!byLine.has(r.route)) byLine.set(r.route, { running: [], finished: [] });
    const g = byLine.get(r.route);
    if (r.lastTs >= now - 2 * 60 * 1000) g.running.push(r.lastDelay);
    else if (
      r.lastTs < now - FINISHED_AFTER_MS &&
      r.finalDelay != null &&
      r.stopsLeft <= FINAL_MAX_STOPS_LEFT
    )
      g.finished.push(r.finalDelay);
  }
  return [...byLine].map(([line, g]) => ({
    line,
    running: g.running.length,
    runningMedianDelaySec: median(g.running),
    finished: g.finished.length,
    onTimeShare: g.finished.length ? g.finished.filter(isOnTime).length / g.finished.length : null,
    finishedMedianDelaySec: median(g.finished),
  }));
}

module.exports = {
  MAX_EARLY_SEC,
  ON_TIME_EARLY_SEC,
  ON_TIME_LATE_SEC,
  FINAL_MAX_STOPS_LEFT,
  gtfsDayStartMs,
  trainDelaySamples,
  recordTrainDelays,
  summarizeTrainDelays,
};
