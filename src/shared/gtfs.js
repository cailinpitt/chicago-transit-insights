const Path = require('node:path');
const Fs = require('fs-extra');
const Database = require('better-sqlite3');
const { haversineFt } = require('./geo');

const INDEX_PATH = Path.join(__dirname, '..', '..', 'data', 'gtfs', 'index.json');
// Warn at 2d because calendar_dates.txt makes the index date-specific — it
// now represents *today*, not a week. Fatal at 7d so a cron outage produces a
// visible failure instead of silent under-reporting against a stale schedule.
const STALE_WARN_MS = 2 * 24 * 60 * 60 * 1000;
const STALE_FATAL_MS = 7 * 24 * 60 * 60 * 1000;

let _index = null;

function loadIndex() {
  if (_index) return _index;
  if (!Fs.existsSync(INDEX_PATH)) {
    throw new Error(`GTFS index not found at ${INDEX_PATH}. Run: node scripts/fetch-gtfs.js`);
  }
  _index = Fs.readJsonSync(INDEX_PATH);
  const age = Date.now() - (_index.generatedAt || 0);
  const days = Math.round(age / (24 * 60 * 60 * 1000));
  if (age > STALE_FATAL_MS) {
    throw new Error(
      `GTFS index is ${days} days old (>${STALE_FATAL_MS / (24 * 60 * 60 * 1000)}d) — re-run scripts/fetch-gtfs.js before retrying`,
    );
  }
  if (age > STALE_WARN_MS) {
    console.warn(
      `GTFS index is ${days} days old — re-run fetch-gtfs.js (calendar_dates makes it date-specific)`,
    );
  }
  return _index;
}

// Day-type bucket for a given instant in Chicago time. Matches the keys
// produced by fetch-gtfs.js (weekday/saturday/sunday/weekend).
function dayTypeFor(now = new Date()) {
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    weekday: 'short',
  }).format(now);
  if (weekday === 'Sat') return 'saturday';
  if (weekday === 'Sun') return 'sunday';
  return 'weekday';
}

function chicagoHour(now = new Date()) {
  const h = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hour: '2-digit',
    hour12: false,
  }).format(now);
  return parseInt(h, 10);
}

function chicagoMinuteOfHour(now = new Date()) {
  const m = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    minute: '2-digit',
  }).format(now);
  return parseInt(m, 10);
}

// Service-day transition is fuzzy around 4 AM: CTA encodes a trip that runs
// at 1:15 AM Sunday as "25:15:00" under Saturday's service_id, so at 1 AM
// Sunday wall-clock the right bucket is Saturday's. We always consult both
// yesterday's and today's dayType — the only question is which to prefer.
// Before 4 AM: prefer prior (today's service hasn't really started).
// After 4 AM: prefer today (but fall back to prior if today has no entry and
// yesterday's service is still running mid-route).
const LATE_NIGHT_CUTOFF_HOUR = 4;

// Resolve an hourly value from a {dayType: {hour: value}} map. Returns null
// if neither today's nor yesterday's bucket has an entry for the current hour
// — that means "no scheduled service," which callers should treat as "skip,"
// not "interpolate from another hour."
function hourlyLookup(byDayType, now) {
  if (!byDayType) return null;
  const hour = chicagoHour(now);
  const todayDt = dayTypeFor(now);
  const priorDt = dayTypeFor(new Date(now.getTime() - 24 * 60 * 60 * 1000));

  // Before 4 AM, prefer prior day's bucket — yesterday's service is still
  // running its late-night tail (CTA encodes 1:15 AM Sunday as 25:15:00 under
  // Saturday's service_id). After 4 AM, today's bucket is authoritative; do
  // NOT fall back to prior day, because an M-F-only route would otherwise
  // pick up Friday's counts on Saturday morning and look "scheduled."
  const candidates = hour < LATE_NIGHT_CUTOFF_HOUR ? [priorDt, todayDt] : [todayDt];
  if (candidates.some((dt) => dt === 'saturday' || dt === 'sunday')) candidates.push('weekend');

  for (const dt of candidates) {
    const byHour = byDayType[dt];
    if (byHour && byHour[hour] != null) return byHour[hour];
  }
  return null;
}

/**
 * Resolve a pattern to a GTFS direction_id ("0" or "1") by comparing the
 * pattern's last point (the route's end terminal) to each direction's last
 * stop from GTFS. Returns null if the route isn't indexed or if no terminal
 * data exists. Cached by pid since pattern geometry rarely changes.
 */
const _directionCache = new Map();
function resolveDirection(pattern) {
  // Cache positive hits only. Caching null would freeze a "missing route"
  // lookup forever, so a route added to a freshly regenerated index would
  // never resolve in a long-running process.
  const cached = _directionCache.get(pattern.pid);
  if (cached) return cached;
  const index = loadIndex();
  const byDir = index.routes[pattern.route];
  if (!byDir) return null;
  const first = pattern.points[0];
  const end = pattern.points[pattern.points.length - 1];
  // Score each GTFS direction by (end-of-pattern → end terminal) PLUS
  // (start-of-pattern → origin terminal). Short-turn patterns that end mid-
  // route previously scored by end-distance alone and could land on the wrong
  // direction; adding the origin term forces the right pick when origin data
  // is present. Fall back to end-only when origin is absent (older index).
  let best = null;
  let bestScore = Infinity;
  for (const dir of ['0', '1']) {
    const info = byDir[dir];
    if (!info || info.terminalLat == null) continue;
    const endDist = haversineFt({ lat: info.terminalLat, lon: info.terminalLon }, end);
    const originDist =
      info.originLat != null && first
        ? haversineFt({ lat: info.originLat, lon: info.originLon }, first)
        : 0;
    const score = endDist + originDist;
    if (score < bestScore) {
      bestScore = score;
      best = dir;
    }
  }
  if (best) _directionCache.set(pattern.pid, best);
  return best;
}

// Resolve the directional bucket of an indexed bus route, then pull `field`
// (`headways` or `durations`) and look it up by hour. Single source of truth
// for both `expectedHeadwayMin` and `expectedTripMinutes`.
function busLookup(route, pattern, field, now) {
  const index = loadIndex();
  const byDir = index.routes[route];
  if (!byDir) return null;
  const dir = resolveDirection({ ...pattern, route });
  if (!dir) return null;
  const dirInfo = byDir[dir];
  if (!dirInfo?.[field]) return null;
  return hourlyLookup(dirInfo[field], now);
}

// Treat each hour's value as anchored at the hour's midpoint and linearly
// blend toward the neighboring hour based on minute-of-hour. Smooths the
// ramp-down/ramp-up around hour boundaries (e.g. 72 eastbound averages 4.8 min
// in hour 21 but 9.5 min in hour 22 — at 9:50 the indexed value is wildly
// optimistic). Only meaningful for rate-like fields (headways, durations); not
// applied to count-like fields like activeByHour.
function interpolatedHourlyLookup(byDayType, now) {
  const cur = hourlyLookup(byDayType, now);
  if (cur == null) return null;
  const m = chicagoMinuteOfHour(now);
  const offsetMs = (m < 30 ? -1 : 1) * 60 * 60 * 1000;
  const neighbor = hourlyLookup(byDayType, new Date(now.getTime() + offsetMs));
  if (neighbor == null) return cur;
  const alpha = m < 30 ? (30 - m) / 60 : (m - 30) / 60;
  return cur * (1 - alpha) + neighbor * alpha;
}

// Combined origin+dest endpoint distance beyond which a live pattern is judged
// to match NO indexed pattern group, so we fall back to the direction-level
// (dominant pattern) headway rather than snap to a wrong group.
const PATTERN_MATCH_TOLERANCE_FT = 3960; // 0.75 mi

// Match a live pattern to the indexed pattern group (origin→dest) whose
// endpoints are closest. Headway/duration are measured within a single pattern,
// so a group isn't corrupted by short-turns/branches that share the direction
// (the old per-direction median read the 66 at ~6 min vs a true 30). Falls back
// to the direction-level dominant pattern when the route has no pattern list
// (older index) or nothing matches within tolerance.
// Pure: pick the pattern group whose (origin → dest) endpoints best match the
// given first/last points, or null when none is within `tolerance`. Scores
// dest-distance plus origin-distance so a short-turn that shares the origin but
// ends mid-route doesn't snap to the through pattern. Exported for testing.
function matchPattern(patterns, first, last, tolerance = PATTERN_MATCH_TOLERANCE_FT) {
  let best = null;
  let bestScore = Infinity;
  for (const p of patterns || []) {
    if (p.terminalLat == null || !last) continue;
    const destD = haversineFt(
      { lat: p.terminalLat, lon: p.terminalLon },
      { lat: last.lat, lon: last.lon },
    );
    const origD =
      p.originLat != null && first
        ? haversineFt({ lat: p.originLat, lon: p.originLon }, { lat: first.lat, lon: first.lon })
        : 0;
    const score = destD + origD;
    if (score < bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return best && bestScore <= tolerance ? best : null;
}

const _patternGroupCache = new Map(); // pid → resolved group
function resolvePatternGroup(pattern) {
  const cached = _patternGroupCache.get(pattern.pid);
  if (cached) return cached;
  const dir = resolveDirection(pattern);
  if (!dir) return null;
  const dirInfo = loadIndex().routes[pattern.route]?.[dir];
  if (!dirInfo) return null;
  if (!dirInfo.patterns?.length) return dirInfo; // older index — direction-level only
  const first = pattern.points[0];
  const last = pattern.points[pattern.points.length - 1];
  // Fall back to the direction-level dominant pattern when nothing matches.
  const resolved = matchPattern(dirInfo.patterns, first, last) || dirInfo;
  _patternGroupCache.set(pattern.pid, resolved);
  return resolved;
}

function expectedHeadwayMin(route, pattern, now = new Date()) {
  const grp = resolvePatternGroup({ ...pattern, route });
  if (!grp?.headways) return null;
  return interpolatedHourlyLookup(grp.headways, now);
}

function expectedTripMinutes(route, pattern, now = new Date()) {
  const grp = resolvePatternGroup({ ...pattern, route });
  if (!grp?.durations) return null;
  return interpolatedHourlyLookup(grp.durations, now);
}

// Ground-truth count of trips scheduled to be in-progress at some point during
// the current hour — the correct target for ghost-vs-observed comparison.
// Replaces `duration / headway`, which was biased during service ramp-up.
function expectedActiveTrips(route, pattern, now = new Date()) {
  return busLookup(route, pattern, 'activeByHour', now);
}

// Route-level active trips: sums activeByHour across every GTFS direction for
// the given route, no pattern required. Returns null when the route is
// unindexed or has no entry for the hour (= no scheduled service). Used by
// speedmap to filter out routes that won't be running during a collection
// window.
function expectedBusRouteActiveTrips(route, now = new Date()) {
  const index = loadIndex();
  const byDir = index.routes[route];
  if (!byDir) return null;
  let sum = 0;
  let any = false;
  for (const dirInfo of Object.values(byDir)) {
    const v = hourlyLookup(dirInfo.activeByHour, now);
    if (v != null) {
      sum += v;
      any = true;
    }
  }
  return any ? sum : null;
}

// Route-level headway, no pattern required. Picks the LONGER scheduled headway
// across directions so that a "no observations" window is sized conservatively
// (longer window → fewer false fires when one direction is much sparser than
// the other). Returns null when the route is unindexed or has no entry for the
// current hour. Used by the thin-gap detector.
function expectedBusRouteHeadwayMin(route, now = new Date()) {
  const index = loadIndex();
  const byDir = index.routes[route];
  if (!byDir) return null;
  let max = null;
  for (const dirInfo of Object.values(byDir)) {
    const v = hourlyLookup(dirInfo.headways, now);
    if (v != null && (max == null || v > max)) max = v;
  }
  return max;
}

// Train Tracker line codes (lowercase) → GTFS route_id in the index. These
// are the only eight rail "routes" CTA publishes and the mapping is static.
const TRAIN_LINE_TO_GTFS = {
  red: 'Red',
  blue: 'Blue',
  brn: 'Brn',
  g: 'G',
  org: 'Org',
  p: 'P',
  pink: 'Pink',
  y: 'Y',
};

// Pick the GTFS direction whose terminal is closest to `destination` ({lat,
// lon}). Loop lines (Brown/Orange/Purple/Pink/Yellow) ship one direction so
// the match is trivial.
// Returns [directionId, info] (index keys are GTFS direction_id).
function pickTrainDirEntry(line, destination) {
  const index = loadIndex();
  const gtfsId = TRAIN_LINE_TO_GTFS[line];
  if (!gtfsId) return null;
  const byDir = index.lines?.[gtfsId];
  if (!byDir) return null;
  const entries = Object.entries(byDir);
  if (entries.length === 1) return entries[0];
  if (!destination || destination.lat == null) return null;
  let best = null;
  let bestDist = Infinity;
  for (const entry of entries) {
    const info = entry[1];
    if (info.terminalLat == null) continue;
    const d = haversineFt({ lat: info.terminalLat, lon: info.terminalLon }, destination);
    if (d < bestDist) {
      bestDist = d;
      best = entry;
    }
  }
  return best;
}

function pickTrainDirInfo(line, destination) {
  return pickTrainDirEntry(line, destination)?.[1] ?? null;
}

// GTFS direction_id the ghost/pulse lookups resolve `destination` to, so
// realtime trip data (cancellations) can be matched to the same group.
function trainDirectionId(line, destination) {
  const id = Number(pickTrainDirEntry(line, destination)?.[0]);
  return Number.isInteger(id) ? id : null;
}

function trainLookup(line, destination, field, now) {
  const dirInfo = pickTrainDirInfo(line, destination);
  if (!dirInfo?.[field]) return null;
  return hourlyLookup(dirInfo[field], now);
}

// Refine pickTrainDirInfo to the indexed pattern group whose terminal is
// closest to `destination` — short-turns (e.g. Howard→Roosevelt) carry their
// own headway, distinct from the through run. Falls back to the direction-level
// dominant pattern when there's no destination or no pattern list.
function pickTrainPattern(line, destination) {
  const dirInfo = pickTrainDirInfo(line, destination);
  if (!dirInfo) return null;
  if (!dirInfo.patterns?.length || !destination || destination.lat == null) return dirInfo;
  let best = null;
  let bestDist = Infinity;
  for (const p of dirInfo.patterns) {
    if (p.terminalLat == null) continue;
    const d = haversineFt({ lat: p.terminalLat, lon: p.terminalLon }, destination);
    if (d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  return best && bestDist <= PATTERN_MATCH_TOLERANCE_FT ? best : dirInfo;
}

function expectedTrainHeadwayMin(line, destination, now = new Date()) {
  const grp = pickTrainPattern(line, destination);
  if (!grp?.headways) return null;
  return interpolatedHourlyLookup(grp.headways, now);
}

// Line-wide headway when no destination is available — used by the pulse
// detector on bi-directional lines (Red/Blue/Green) where pickTrainDirInfo
// can't pick a side. Returns the slower of the two GTFS directions so the
// resulting cold threshold doesn't undershoot during off-peak hours.
function expectedTrainHeadwayMinAnyDir(line, now = new Date()) {
  const index = loadIndex();
  const gtfsId = TRAIN_LINE_TO_GTFS[line];
  if (!gtfsId) return null;
  const byDir = index.lines?.[gtfsId];
  if (!byDir) return null;
  let max = null;
  for (const info of Object.values(byDir)) {
    if (!info?.headways) continue;
    const v = interpolatedHourlyLookup(info.headways, now);
    if (!Number.isFinite(v)) continue;
    if (max == null || v > max) max = v;
  }
  return max;
}

function expectedTrainTripMinutes(line, destination, now = new Date()) {
  const grp = pickTrainPattern(line, destination);
  if (!grp?.durations) return null;
  return interpolatedHourlyLookup(grp.durations, now);
}

function expectedTrainActiveTrips(line, destination, now = new Date()) {
  return trainLookup(line, destination, 'activeByHour', now);
}

// Sum activeByHour across every GTFS direction of a line for the current
// hour. Returns 0 when the line is between service hours (Brown/Pink/Yellow/
// Purple Express drop to 0 outside their schedule). Used by train pulse to
// avoid false-flagging end-of-service cold stretches as outages.
function expectedTrainActiveTripsAnyDir(line, now = new Date()) {
  const index = loadIndex();
  const gtfsId = TRAIN_LINE_TO_GTFS[line];
  if (!gtfsId) return 0;
  const byDir = index.lines?.[gtfsId];
  if (!byDir) return 0;
  let total = 0;
  for (const info of Object.values(byDir)) {
    if (!info?.activeByHour) continue;
    const v = hourlyLookup(info.activeByHour, now);
    if (Number.isFinite(v)) total += v;
  }
  return total;
}

// Approximate scheduled trip starts toward `destinationDir` between `sinceTs`
// and `untilTs`. Uses activeByHour (count of trips active at minute=30 of each
// hour) as a proxy for "how many distinct trips this hour" — divides by 1 when
// active count >=1 to model that the hour saw at least one trip start. For the
// pulse dispatch-continuity check this is conservative: if GTFS says service
// is running at all in the window, we assume at least one dispatch.
function expectedTrainDispatchesInWindow(line, _trDr, sinceTs, untilTs) {
  const index = loadIndex();
  const gtfsId = TRAIN_LINE_TO_GTFS[line];
  if (!gtfsId) return null;
  const byDir = index.lines?.[gtfsId];
  if (!byDir) return null;
  const start = sinceTs;
  const end = untilTs;
  if (!(end > start)) return 0;
  let total = 0;
  for (let t = start; t < end; t += 60 * 60 * 1000) {
    let hourActive = 0;
    for (const info of Object.values(byDir)) {
      if (!info?.activeByHour) continue;
      const v = hourlyLookup(info.activeByHour, new Date(t));
      if (Number.isFinite(v)) hourActive += v;
    }
    const fraction = Math.min(1, (Math.min(end, t + 60 * 60 * 1000) - t) / (60 * 60 * 1000));
    if (hourActive >= 1) total += fraction;
  }
  return total;
}

// Peak-only express-overlay model for a line that runs a base shuttle all day
// plus a rush-hour express continuation. Currently this is *only* Purple:
// the Linden↔Howard shuttle runs all day, and a weekday-rush Express round
// trip (Linden→Loop→Linden) overlays on top, serving Howard→Loop only at peak.
//
// The cold detector treats the whole Linden→Loop polyline as one corridor
// gated by *observed* trains, which leaks "cold segment" false positives south
// of Howard whenever the Express overlay isn't actually serving that stretch
// in that direction (evenings, midday, off-peak direction on a shoulder hour) —
// a lone deadhead/return-leg train keeps the observed corridor open. This
// returns the schedule truth the detector needs to clip / raise-threshold the
// stretch beyond the base terminal. Returns null for any line without such an
// overlay (i.e. every line except Purple).
//
//   baseLat/baseLon    — base-shuttle terminal (Howard). South of it (toward
//                        the Loop) is Express-only territory.
//   expressHeadwayMin  — Express round-trip headway at `now` (null off-peak).
//   southLiveInbound   — is south-of-base service live NOW for inbound trains
//                        (toward the Loop)? Express is inbound-dominant AM.
//   southLiveOutbound  — same for outbound trains (toward the outer terminal);
//                        Express is outbound-dominant PM.
// Lines with a base-shuttle + rush-express-overlay structure. Purple is the
// only one (Evanston Linden↔Howard shuttle + Howard→Loop Express). Loop lines
// like Brown/Orange encode their main service as a round-trip pattern too, so
// the structural detection below would otherwise false-match them — the
// allowlist keeps this scoped to the line the model actually describes.
const OVERLAY_LINES = new Set(['p']);

function trainOverlayInfo(line, now = new Date()) {
  if (!OVERLAY_LINES.has(line)) return null;
  const dir = pickTrainDirInfo(line, null);
  const patterns = dir?.patterns;
  if (!Array.isArray(patterns) || patterns.length < 2) return null;
  const near = (aLat, aLon, bLat, bLon) =>
    aLat != null &&
    bLat != null &&
    haversineFt({ lat: aLat, lon: aLon }, { lat: bLat, lon: bLon }) < 1500;
  // Overlay = the round-trip pattern (origin ≈ terminal). Shuttles are one-way
  // (origin ≠ terminal); only Purple's Express starts and ends at the same
  // outer terminal with the Loop as a mid-trip turn.
  const overlay = patterns.find((p) =>
    near(p.originLat, p.originLon, p.terminalLat, p.terminalLon),
  );
  if (!overlay) return null;
  const outerLat = overlay.originLat;
  const outerLon = overlay.originLon;
  // Base terminal = the shuttle endpoint that ISN'T the outer terminal (Howard
  // for Purple — the shuttles run Howard↔Linden).
  let baseLat = null;
  let baseLon = null;
  for (const p of patterns) {
    if (p === overlay) continue;
    for (const [la, lo] of [
      [p.originLat, p.originLon],
      [p.terminalLat, p.terminalLon],
    ]) {
      if (la != null && !near(la, lo, outerLat, outerLon)) {
        baseLat = la;
        baseLon = lo;
      }
    }
  }
  if (baseLat == null) return null;
  const daytype = dayTypeFor(now);
  const hour = chicagoHour(now);
  const serviceHours = Object.keys(overlay.headways?.[daytype] || {}).map(Number);
  if (serviceHours.length === 0) return null;
  return {
    baseLat,
    baseLon,
    expressHeadwayMin: interpolatedHourlyLookup(overlay.headways, now),
    southLiveInbound: hour < 12 && serviceHours.includes(hour),
    southLiveOutbound: hour >= 12 && serviceHours.includes(hour),
  };
}

// Loop lines (Brown/Orange/Pink/Purple/Yellow) ship a single GTFS direction_id
// covering the full Midway→Loop→Midway round trip. Bi-directional lines
// (Red/Blue/Green) have two. Ghost detection uses this to decide whether to
// split observations by Train Tracker direction or aggregate line-wide.
function isTrainLoopLine(line) {
  const index = loadIndex();
  const gtfsId = TRAIN_LINE_TO_GTFS[line];
  if (!gtfsId) return false;
  const byDir = index.lines?.[gtfsId];
  if (!byDir) return false;
  return Object.keys(byDir).length === 1;
}

// --- Bus schedule adherence (how late/early a specific bus is) ---
//
// A live vehicle self-reports the scheduled start of the trip it's running
// (getvehicles `stst`/`stsd`, surfaced as schedStartSec/schedStartDate). That
// plus the route uniquely identifies the GTFS trip — its first-stop
// departure_time equals stst — so we never have to guess which scheduled trip a
// bus belongs to. This is what makes adherence work even inside a bunch, where
// several buses sit at the same place at the same time: each carries its own
// anchor. The per-trip scheduled (stop position → time) curves live in the
// SQLite schedule built by scripts/fetch-gtfs.js (too large for index.json).

const SCHED_DB_PATH =
  process.env.GTFS_SCHEDULE_DB_PATH ||
  Path.join(__dirname, '..', '..', 'data', 'gtfs', 'schedule.sqlite');
// Equirectangular ft-per-degree, good enough for the few-hundred-foot
// projection distances we care about (matches geo.js's EARTH_RADIUS_FT).
const R_FT = 20902231;
const FT_PER_DEG = (Math.PI / 180) * R_FT;
// Beyond this from the trip's stop path the bus isn't credibly on this trip
// (GPS junk, wrong-trip match, off-route deadhead) — we omit rather than guess.
const MAX_OFFROUTE_FT = 600;
// Adherence larger than this is almost always a bad match or a service-day
// wrap (after-midnight trips the daily index doesn't carry); omit instead.
const MAX_PLAUSIBLE_DEV_MIN = 45;

let _schedDb; // undefined = not tried, null = absent, else Database
let _schedStmt = null;
function schedDb() {
  if (_schedDb !== undefined) return _schedDb;
  _schedDb = Fs.existsSync(SCHED_DB_PATH)
    ? new Database(SCHED_DB_PATH, { readonly: true, fileMustExist: true })
    : null;
  return _schedDb;
}

// Scheduled stop curves for every GTFS trip sharing a (route, start_sec)
// anchor, grouped by trip_id. `start_sec` is the trip's first-stop departure —
// what a live bus reports as `stst`. Two trips can share the anchor (distinct
// service_ids, often identical geometry). Null when the DB is absent or no
// trip matches.
function schedStopsByTrip(route, startSec) {
  const db = schedDb();
  if (!db) return null;
  if (!_schedStmt) {
    _schedStmt = db.prepare(
      'SELECT trip_id AS tripId, lat, lon, sched_sec AS schedSec FROM sched_stops WHERE route = ? AND start_sec = ? ORDER BY trip_id, seq',
    );
  }
  const rows = _schedStmt.all(String(route), startSec);
  if (rows.length === 0) return null;
  const byTrip = new Map();
  for (const r of rows) {
    if (!byTrip.has(r.tripId)) byTrip.set(r.tripId, []);
    byTrip.get(r.tripId).push(r);
  }
  return byTrip;
}

// One trip's schedule facts from sched_trips (all bus + rail trips), or null
// when the DB is absent or predates the table.
let _schedTripStmt;
function schedTrip(tripId) {
  const db = schedDb();
  if (!db || tripId == null) return null;
  if (_schedTripStmt === undefined) {
    try {
      _schedTripStmt = db.prepare(
        `SELECT route, mode, direction_id AS directionId, direction, service_id AS serviceId,
                start_sec AS startSec, end_sec AS endSec
         FROM sched_trips WHERE trip_id = ?`,
      );
    } catch {
      _schedTripStmt = null;
    }
  }
  return _schedTripStmt?.get(String(tripId)) ?? null;
}

// Trips of a rail line that run on `serviceDate` (YYYYMMDD) and leave their
// origin in [fromSec, toSec) on the service-day clock: [{ tripId, directionId,
// startSec }], sorted. Null when the schedule DB predates sched_service_dates.
let _departuresStmt;
function scheduledTrainDepartures(line, serviceDate, fromSec, toSec) {
  const db = schedDb();
  const gtfsId = TRAIN_LINE_TO_GTFS[line];
  if (!db || !gtfsId) return null;
  if (_departuresStmt === undefined) {
    try {
      _departuresStmt = db.prepare(
        `SELECT t.trip_id AS tripId, t.direction_id AS directionId, t.start_sec AS startSec
         FROM sched_trips t
         JOIN sched_service_dates d ON d.service_id = t.service_id AND d.date = ?
         WHERE t.route = ? AND t.start_sec >= ? AND t.start_sec < ?
         ORDER BY t.start_sec`,
      );
    } catch {
      _departuresStmt = null;
    }
  }
  return _departuresStmt ? _departuresStmt.all(serviceDate, gtfsId, fromSec, toSec) : null;
}

// Trips scheduled per route on `serviceDate` (YYYYMMDD), bus and rail:
// [{ mode: 'bus'|'rail', route (GTFS route_id), scheduled }]. Null when the
// schedule DB doesn't cover the date or predates sched_service_dates.
function scheduledTripCounts(serviceDate) {
  const db = schedDb();
  if (!db) return null;
  try {
    const rows = db
      .prepare(
        `SELECT t.mode AS mode, t.route AS route, COUNT(*) AS scheduled
         FROM sched_trips t
         JOIN sched_service_dates d ON d.service_id = t.service_id AND d.date = ?
         GROUP BY t.mode, t.route`,
      )
      .all(serviceDate);
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

// [{ lat, lon }] of the terminals a rail direction runs toward: every pattern
// with at least `minShare` of the busiest pattern's trips, so both Green Line
// southbound branches are named but Blue's UIC-Halsted short-turns aren't.
function trainDirectionTerminals(line, directionId, { minShare = 0.4 } = {}) {
  const info = loadIndex().lines?.[TRAIN_LINE_TO_GTFS[line]]?.[String(directionId)];
  if (!info) return [];
  const patterns = (info.patterns || []).filter((p) => p.terminalLat != null);
  if (patterns.length === 0)
    return info.terminalLat != null ? [{ lat: info.terminalLat, lon: info.terminalLon }] : [];
  const top = Math.max(...patterns.map((p) => p.tripCount || 0));
  return patterns
    .filter((p) => (p.tripCount || 0) >= minShare * top)
    .map((p) => ({ lat: p.terminalLat, lon: p.terminalLon }));
}

// Seconds since midnight in Chicago wall-clock for `now`. Matches the base of
// GTFS scheduled times (and stst) for daytime trips; the plausibility cap above
// absorbs the after-midnight service-day wrap that this doesn't model.
function chicagoSecondsOfDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const g = (k) => +parts.find((p) => p.type === k).value;
  return (g('hour') % 24) * 3600 + g('minute') * 60 + g('second');
}

// Project a bus's (lat, lon) onto a trip's ordered stop path and read off the
// scheduled time at that point. `stops` = [{ lat, lon, schedSec }] in sequence.
// Returns { distFt, schedSec } for the closest segment — distFt is the
// off-path distance (our confidence gate), schedSec the interpolated scheduled
// time. Null if fewer than two stops. Pure; exported for testing.
function deviationFromStops(
  stops,
  lat,
  lon,
  { ftPerDegLon = FT_PER_DEG * Math.cos((lat * Math.PI) / 180) } = {},
) {
  if (!stops || stops.length < 2) return null;
  const px = lon * ftPerDegLon;
  const py = lat * FT_PER_DEG;
  let best = null;
  for (let i = 0; i < stops.length - 1; i++) {
    const ax = stops[i].lon * ftPerDegLon;
    const ay = stops[i].lat * FT_PER_DEG;
    const bx = stops[i + 1].lon * ftPerDegLon;
    const by = stops[i + 1].lat * FT_PER_DEG;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const distFt = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (!best || distFt < best.distFt) {
      const schedSec = stops[i].schedSec + t * (stops[i + 1].schedSec - stops[i].schedSec);
      best = { distFt, schedSec };
    }
  }
  return best;
}

// How late (+) or early (−) a bus is, in minutes, or null when we can't say
// confidently. `vehicle` needs { route, schedStartSec, lat, lon }. `now` is the
// snapshot clock the position was observed at.
function scheduleDeviationMin(vehicle, now = new Date()) {
  if (!vehicle || vehicle.schedStartSec == null || vehicle.route == null) return null;
  if (!Number.isFinite(vehicle.lat) || !Number.isFinite(vehicle.lon)) return null;
  // Two trips can share a (route, start_sec); the bus's own direction's stop
  // path is the one it actually lies along, so projection distance disambiguates.
  const byTrip = schedStopsByTrip(vehicle.route, vehicle.schedStartSec);
  if (!byTrip) return null;
  let best = null;
  for (const stops of byTrip.values()) {
    const res = deviationFromStops(stops, vehicle.lat, vehicle.lon);
    if (res && (!best || res.distFt < best.distFt)) best = res;
  }
  if (!best || best.distFt > MAX_OFFROUTE_FT) return null;
  const dev = (chicagoSecondsOfDay(now) - best.schedSec) / 60;
  if (!Number.isFinite(dev) || Math.abs(dev) > MAX_PLAUSIBLE_DEV_MIN) return null;
  return dev;
}

// --- Train schedule adherence (trip_id from CTA GTFS-realtime) ---

// Stations are far apart and track curves between them, so a train sits
// farther off the straight station-to-station chord than a bus does off its
// stop path. Same tolerance pulse uses for "on the line".
const MAX_RAIL_OFFROUTE_FT = 1500;
// A segment counts only if it runs within this of the train's heading: loop
// lines (Brown/Orange/Pink) schedule the round trip as one trip, so the same
// track appears twice, once per direction.
const MAX_HEADING_DIFF_DEG = 90;

// One rail trip's scheduled stop curve [{ lat, lon, schedSec }], or null when
// the schedule DB predates sched_rail_stops or lacks the trip.
let _railStopsStmt;
let _railStopTimesStmt;
// A rail trip's scheduled stop times by GTFS stop_id ({ byStop: Map stopId →
// [sched_sec…] (a loop trip can call at a stop twice), firstSec, lastSec,
// lastStopId }), or null. Null too for a schedule DB built before stop_id.
function railStopTimes(tripId) {
  const db = schedDb();
  if (!db || tripId == null) return null;
  if (_railStopTimesStmt === undefined) {
    try {
      _railStopTimesStmt = db.prepare(
        'SELECT stop_id AS stopId, sched_sec AS schedSec FROM sched_rail_stops WHERE trip_id = ? ORDER BY seq',
      );
    } catch {
      _railStopTimesStmt = null;
    }
  }
  const rows = _railStopTimesStmt?.all(String(tripId)) ?? [];
  if (rows.length < 2 || rows.some((r) => r.stopId == null)) return null;
  const byStop = new Map();
  for (const r of rows) {
    if (!byStop.has(r.stopId)) byStop.set(r.stopId, []);
    byStop.get(r.stopId).push(r.schedSec);
  }
  const last = rows[rows.length - 1];
  return { byStop, firstSec: rows[0].schedSec, lastSec: last.schedSec, lastStopId: last.stopId };
}

function railStopsForTrip(tripId) {
  const db = schedDb();
  if (!db || tripId == null) return null;
  if (_railStopsStmt === undefined) {
    try {
      _railStopsStmt = db.prepare(
        'SELECT lat, lon, sched_sec AS schedSec FROM sched_rail_stops WHERE trip_id = ? ORDER BY seq',
      );
    } catch {
      _railStopsStmt = null;
    }
  }
  const rows = _railStopsStmt?.all(String(tripId)) ?? [];
  return rows.length >= 2 ? rows : null;
}

// Every segment's projection of (lat, lon): { distFt, schedSec, bearing }.
// Pure; exported for testing.
function segmentProjections(stops, lat, lon) {
  const ftPerDegLon = FT_PER_DEG * Math.cos((lat * Math.PI) / 180);
  const px = lon * ftPerDegLon;
  const py = lat * FT_PER_DEG;
  const out = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const ax = stops[i].lon * ftPerDegLon;
    const ay = stops[i].lat * FT_PER_DEG;
    const dx = stops[i + 1].lon * ftPerDegLon - ax;
    const dy = stops[i + 1].lat * FT_PER_DEG - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 === 0) continue;
    const t = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / len2));
    out.push({
      distFt: Math.hypot(px - (ax + t * dx), py - (ay + t * dy)),
      schedSec: stops[i].schedSec + t * (stops[i + 1].schedSec - stops[i].schedSec),
      bearing: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360,
    });
  }
  return out;
}

const headingDiff = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

// Minutes late (+) / early (−) for a train at { lat, lon, heading } on the
// trip `stops`, at `nowSec` on the service-day clock; null when it can't be
// placed confidently. Among segments the train is on (and heading along), the
// one scheduled nearest `nowSec` wins, which picks the right leg of a loop
// line's round trip. Pure.
function railDeviationMin(stops, { lat, lon, heading }, nowSec) {
  if (!stops || stops.length < 2 || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const candidates = segmentProjections(stops, lat, lon).filter(
    (c) =>
      c.distFt <= MAX_RAIL_OFFROUTE_FT &&
      (!Number.isFinite(heading) || headingDiff(c.bearing, heading) <= MAX_HEADING_DIFF_DEG),
  );
  if (candidates.length === 0) return null;
  const best = candidates.reduce((b, c) =>
    Math.abs(nowSec - c.schedSec) < Math.abs(nowSec - b.schedSec) ? c : b,
  );
  const dev = (nowSec - best.schedSec) / 60;
  return Number.isFinite(dev) && Math.abs(dev) <= MAX_PLAUSIBLE_DEV_MIN ? dev : null;
}

// How long CTA's timetable says a bus takes to travel from `from` to `to`
// (both { lat, lon }), read off the scheduled trip curve anchored by
// `{ route, schedStartSec }` — normally the trailing bus's own trip. This is
// the schedule-honest cost of the empty stretch in a gap: a flat "typical
// speed" constant overstates it ~2x on routes that run long Lake Shore Drive
// express segments (147, 6, 26, 146…), which CTA schedules at highway speed.
//
// When several trips share the anchor their traverse times are combined by
// median (robust to one odd booking). A short-turn trip that ends before `to`
// puts `to` well off its path, so the MAX_OFFROUTE_FT gate drops it. Returns
// null when the DB is absent or no trip carries both points close to its path;
// callers fall back to their distance estimate.
function scheduledTraverseMin({ route, schedStartSec } = {}, from, to) {
  if (route == null || schedStartSec == null) return null;
  if (!from || !to) return null;
  if (!Number.isFinite(from.lat) || !Number.isFinite(from.lon)) return null;
  if (!Number.isFinite(to.lat) || !Number.isFinite(to.lon)) return null;
  const byTrip = schedStopsByTrip(route, schedStartSec);
  if (!byTrip) return null;
  const traverses = [];
  for (const stops of byTrip.values()) {
    const a = deviationFromStops(stops, from.lat, from.lon);
    const b = deviationFromStops(stops, to.lat, to.lon);
    if (!a || !b) continue;
    if (Math.max(a.distFt, b.distFt) > MAX_OFFROUTE_FT) continue;
    const min = (b.schedSec - a.schedSec) / 60;
    if (Number.isFinite(min) && min > 0) traverses.push(min);
  }
  if (traverses.length === 0) return null;
  traverses.sort((x, y) => x - y);
  const mid = traverses.length >> 1;
  return traverses.length % 2 ? traverses[mid] : (traverses[mid - 1] + traverses[mid]) / 2;
}

module.exports = {
  loadIndex,
  scheduleDeviationMin,
  railStopsForTrip,
  railStopTimes,
  segmentProjections,
  railDeviationMin,
  schedTrip,
  trainDirectionId,
  scheduledTrainDepartures,
  scheduledTripCounts,
  trainDirectionTerminals,
  scheduledTraverseMin,
  deviationFromStops,
  chicagoSecondsOfDay,
  expectedHeadwayMin,
  expectedTrainHeadwayMin,
  expectedTrainHeadwayMinAnyDir,
  expectedTripMinutes,
  expectedTrainTripMinutes,
  expectedActiveTrips,
  expectedBusRouteActiveTrips,
  expectedBusRouteHeadwayMin,
  expectedTrainActiveTrips,
  expectedTrainActiveTripsAnyDir,
  expectedTrainDispatchesInWindow,
  trainOverlayInfo,
  isTrainLoopLine,
  resolveDirection,
  matchPattern,
  dayTypeFor,
  chicagoHour,
  chicagoMinuteOfHour,
  hourlyLookup,
};
