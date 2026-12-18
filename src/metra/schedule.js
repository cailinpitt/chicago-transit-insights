// Metra schedule resolution: which trips are scheduled to run, and when, from
// the GTFS static index (data/metra-gtfs/index.json). The foundation for
// inferred-cancellation detection (Phase 2) and delay tracking (Phase 3) — both
// need to map a scheduled `trip_id` to a concrete wall-clock departure on a
// given service day. Pure (the index + `now` are injected) so it's unit-testable.
//
// GTFS service-day notes:
//   - A trip's stop times are seconds since *noon minus 12h* on the service day
//     (serviceDayStartMs). That is midnight except on DST change days, where
//     midnight + seconds is an hour off. They can
//     exceed 86400 (a "25:30:00" owl trip departs 1:30 AM the next calendar day
//     but belongs to the prior service date). We therefore consider both today's
//     and yesterday's service dates so post-midnight trips resolve correctly.
//   - `service_id` activity is calendar.txt (day-of-week + date range) overlaid
//     with calendar_dates.txt exceptions (type 1 = added, 2 = removed).

// Match key that ignores the trailing service-variant letter on a Metra trip_id.
// Metra's GTFS-realtime feed and the static schedule agree on the run number and
// version (`BNSF_BN1275_V2`) but DISAGREE on the trailing `_A`/`_B`/… service
// suffix: the static index resolves today's calendar service to (say) `_A`,
// while the live feed tags the very same train `_B`. Matching full trip_ids would
// make every scheduled train look unobserved (→ a flood of false-positive
// inferred cancellations). Stripping the trailing `_<letter>` gives a stable
// per-day identity both sides agree on. (The run number is unique within a day,
// so this can't collide two distinct trains.)
function tripKey(tripId) {
  return tripId == null ? tripId : String(tripId).replace(/_[A-Z]$/, '');
}

// 'YYYYMMDD' Chicago calendar date for an epoch ms.
function chicagoDateStr(ms) {
  // en-CA formats as YYYY-MM-DD.
  const s = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
  return s.replace(/-/g, '');
}

// Epoch ms of 00:00 America/Chicago for a 'YYYYMMDD' date. Round-trips a UTC
// guess through the Chicago wall clock to recover the offset (same technique as
// parseBusTime in src/bus/api.js) so it's correct across DST without a tz lib.
function chicagoMidnightMs(dateStr) {
  const y = +dateStr.slice(0, 4);
  const mo = +dateStr.slice(4, 6);
  const da = +dateStr.slice(6, 8);
  const utcGuess = Date.UTC(y, mo - 1, da, 0, 0, 0);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(utcGuess));
  const get = (k) => +parts.find((p) => p.type === k).value;
  const seenAsUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour') % 24,
    get('minute'),
    get('second'),
  );
  const offset = utcGuess - seenAsUtc;
  return utcGuess + offset;
}

// 'YYYYMMDD' shifted by whole calendar days (not 24h steps, which skip or
// repeat a date around DST changes).
function addDays(dateStr, days) {
  const d = new Date(
    Date.UTC(+dateStr.slice(0, 4), +dateStr.slice(4, 6) - 1, +dateStr.slice(6, 8) + days),
  );
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

// The instant GTFS stop times count from on a service date: noon minus 12h.
// Every "service date + stop time → epoch" conversion must go through this.
function serviceDayStartMs(dateStr) {
  // Noon is after that day's 2 AM transition, so it shares a UTC offset with the
  // following midnight, which is unambiguous.
  const next = addDays(dateStr, 1);
  const nextUtc = Date.UTC(+next.slice(0, 4), +next.slice(4, 6) - 1, +next.slice(6, 8));
  const offset = chicagoMidnightMs(next) - nextUtc;
  const noonUtc = nextUtc - 12 * 60 * 60 * 1000;
  return noonUtc + offset - 12 * 60 * 60 * 1000;
}

const DOW_INDEX = { Sun: 6, Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5 };

// 0 = Monday … 6 = Sunday, to index calendar.txt's day array
// [mon,tue,wed,thu,fri,sat,sun] for a 'YYYYMMDD' date (parsed as Chicago noon
// to dodge any DST edge at midnight).
function dayOfWeekIndex(dateStr) {
  const noon = chicagoMidnightMs(dateStr) + 12 * 60 * 60 * 1000;
  const wd = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    weekday: 'short',
  }).format(new Date(noon));
  return DOW_INDEX[wd];
}

// Set of service_ids active on a 'YYYYMMDD' date: calendar base (day-of-week +
// date range) ∪ calendar_dates additions − calendar_dates removals.
function activeServiceIds(index, dateStr) {
  const active = new Set();
  const dow = dayOfWeekIndex(dateStr);
  for (const [sid, cal] of Object.entries(index.calendar || {})) {
    if (!cal.days?.[dow]) continue;
    if (cal.start_date && dateStr < cal.start_date) continue;
    if (cal.end_date && dateStr > cal.end_date) continue;
    active.add(sid);
  }
  for (const ex of index.calendarDates || []) {
    if (ex.date !== dateStr) continue;
    if (ex.exception_type === 1) active.add(ex.service_id);
    else if (ex.exception_type === 2) active.delete(ex.service_id);
  }
  return active;
}

// The two service dates whose trips can be in progress "around now": today and
// yesterday (the latter covers owl trips with >24h stop times).
function candidateServiceDates(now = Date.now()) {
  const today = chicagoDateStr(now);
  return [today, addDays(today, -1)];
}

// Resolve every scheduled trip whose first-stop departure falls in [fromMs, toMs],
// across the candidate service dates. Returns one record per trip with a concrete
// `scheduledDepMs`, the origin/destination, and direction. Trips with no stop
// times are skipped (can't place them in time).
function scheduledDeparturesInWindow(index, fromMs, toMs, now = Date.now()) {
  const out = [];
  const seen = new Set(); // (tripId|serviceDate) guard against the two dates overlapping
  for (const dateStr of candidateServiceDates(now)) {
    const active = activeServiceIds(index, dateStr);
    const dayStart = serviceDayStartMs(dateStr);
    for (const [tripId, trip] of Object.entries(index.trips || {})) {
      if (!active.has(trip.service_id)) continue;
      const stops = trip.stop_times;
      if (!stops || stops.length === 0) continue;
      const depSec = stops[0].departure ?? stops[0].arrival;
      if (depSec == null) continue;
      const scheduledDepMs = dayStart + depSec * 1000;
      if (scheduledDepMs < fromMs || scheduledDepMs > toMs) continue;
      const key = `${tripId}|${dateStr}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const last = stops[stops.length - 1];
      out.push({
        tripId,
        route: trip.route_id,
        serviceDate: dateStr,
        scheduledDepMs,
        headsign: trip.headsign || null,
        originStopId: stops[0].stop_id,
        destStopId: last.stop_id,
        directionId: trip.direction_id,
      });
    }
  }
  return out;
}

// A trip scheduled further ahead than this can't be what a realtime event with
// no start_date refers to, so tomorrow's instance only wins when it's imminent.
const NEXT_DAY_HORIZON_MS = 6 * 60 * 60 * 1000;

// Per-index lookups: resolveTripInstance runs once per prediction row, so it
// can't rescan the trip table or recompute the calendar each time.
const _lookups = new WeakMap();

function lookupsFor(index) {
  let l = _lookups.get(index);
  if (l) return l;
  const byKey = new Map();
  for (const [id, trip] of Object.entries(index.trips || {})) {
    const key = tripKey(id);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push([id, trip]);
  }
  const days = new Map();
  const day = (dateStr) => {
    if (!days.has(dateStr)) {
      days.set(dateStr, {
        active: activeServiceIds(index, dateStr),
        start: serviceDayStartMs(dateStr),
      });
    }
    return days.get(dateStr);
  };
  l = { byKey, day };
  _lookups.set(index, l);
  return l;
}

// Which service day's run of a trip is a realtime event about? Uses the feed's
// start_date when present; otherwise the date whose scheduled time (at `stopId`,
// else the first departure) is closest to `targetMs`. Returns a
// scheduledDeparturesInWindow-shaped record plus `scheduledMs`, or null.
function resolveTripInstance(index, tripId, { startDate, targetMs, stopId } = {}) {
  if (!index) return null;
  const { byKey, day } = lookupsFor(index);
  const variants = byKey.get(tripKey(tripId));
  if (!variants) return null;
  let dates;
  if (startDate) {
    dates = [String(startDate)];
  } else {
    const today = chicagoDateStr(targetMs);
    dates = [addDays(today, -1), today, addDays(today, 1)];
  }
  let best = null;
  for (const dateStr of dates) {
    const { active, start: dayStart } = day(dateStr);
    for (const [id, trip] of variants) {
      if (!active.has(trip.service_id)) continue;
      const stops = trip.stop_times;
      if (!stops || stops.length === 0) continue;
      const depSec = stops[0].departure ?? stops[0].arrival;
      const atSec = stopId ? stops.find((s) => s.stop_id === stopId)?.arrival : depSec;
      if (depSec == null || atSec == null) continue;
      const scheduledMs = dayStart + atSec * 1000;
      const scheduledDepMs = dayStart + depSec * 1000;
      if (!startDate && !stopId && scheduledDepMs - targetMs > NEXT_DAY_HORIZON_MS) continue;
      if (best && Math.abs(scheduledMs - targetMs) >= Math.abs(best.scheduledMs - targetMs)) {
        continue;
      }
      best = {
        tripId: id,
        route: trip.route_id,
        serviceDate: dateStr,
        scheduledMs,
        scheduledDepMs,
        headsign: trip.headsign || null,
        originStopId: stops[0].stop_id,
        destStopId: stops[stops.length - 1].stop_id,
        directionId: trip.direction_id,
      };
    }
  }
  return best;
}

module.exports = {
  addDays,
  serviceDayStartMs,
  resolveTripInstance,
  tripKey,
  chicagoDateStr,
  chicagoMidnightMs,
  dayOfWeekIndex,
  activeServiceIds,
  candidateServiceDates,
  scheduledDeparturesInWindow,
};
