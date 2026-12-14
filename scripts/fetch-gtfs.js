// Builds a headway index for gap detection. Bot runtime reads the precomputed
// JSON so it doesn't re-parse GTFS on every invocation.
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env') });
const axios = require('axios');
const Fs = require('fs-extra');
const Database = require('better-sqlite3');
const Path = require('node:path');
const { exec, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const readline = require('node:readline');

const execAsync = promisify(exec);

const GTFS_URL = 'https://www.transitchicago.com/downloads/sch_data/google_transit.zip';
const ZIP_PATH = '/tmp/cta-gtfs.zip';
const OUT_PATH = Path.join(__dirname, '..', 'data', 'gtfs', 'index.json');
// Per-trip scheduled stop curves for bus schedule-adherence (scheduleDeviationMin).
// Kept in SQLite, not index.json — it's ~1M+ rows (every bus trip × every stop).
const SCHED_DB_PATH = Path.join(__dirname, '..', 'data', 'gtfs', 'schedule.sqlite');

// Index every active CTA bus route so any consumer (bunching, speedmap,
// pulse, gaps, ghosts) can resolve schedule data without per-list bookkeeping.
// Rail is always all 8 lines.
const { allRoutes } = require('../src/bus/routes');
const BUS_ROUTES = [...allRoutes].sort();
const RAIL_ROUTES = ['Red', 'Blue', 'Brn', 'G', 'Org', 'P', 'Pink', 'Y'];

async function downloadGtfs() {
  if (Fs.existsSync(ZIP_PATH)) {
    const age = Date.now() - Fs.statSync(ZIP_PATH).mtimeMs;
    if (age < 24 * 60 * 60 * 1000) {
      console.log('Using cached GTFS zip (< 1 day old)');
      return;
    }
  }
  console.log(`Downloading GTFS from ${GTFS_URL}...`);
  const resp = await axios.get(GTFS_URL, { responseType: 'arraybuffer', timeout: 120000 });
  Fs.writeFileSync(ZIP_PATH, resp.data);
  console.log(`  ${(resp.data.length / 1024 / 1024).toFixed(1)} MB`);
}

async function readFromZip(filename) {
  const { stdout } = await execAsync(`unzip -p "${ZIP_PATH}" "${filename}"`, {
    maxBuffer: 512 * 1024 * 1024,
  });
  return stdout;
}

function streamFromZip(filename, onLine) {
  return new Promise((resolve, reject) => {
    const proc = spawn('unzip', ['-p', ZIP_PATH, filename]);
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', onLine);
    rl.on('close', resolve);
    proc.on('error', reject);
    proc.stderr.on('data', (d) => process.stderr.write(d));
  });
}

// RFC 4180-aware — stops.txt has quoted fields with embedded commas.
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else cur += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ',') {
        out.push(cur);
        cur = '';
      } else cur += c;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

function parseCsv(text) {
  const lines = text.split('\n').filter((l) => l.length > 0);
  const header = parseCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = parseCsvLine(lines[i]);
    const row = {};
    for (let j = 0; j < header.length; j++) row[header[j]] = parts[j];
    rows.push(row);
  }
  return rows;
}

// GTFS times can exceed 24h ("25:15:00" = 1:15am next day). Caller mods by 86400.
function parseGtfsTime(s) {
  if (!s) return null;
  const [h, m, sec] = s.split(':').map((x) => parseInt(x, 10));
  return h * 3600 + m * 60 + (sec || 0);
}

function median(arr) {
  if (arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

// Cap on the reported headway: past this, service has effectively stopped and
// the exact number doesn't matter to any consumer.
const MAX_MEANINGFUL_GAP_MIN = 90;

// The headway a rider actually experiences during `hour`, from the pattern's
// full-day sorted first-departure list (seconds since service-day start). For a
// rider arriving at a uniformly-random second of the hour that has service
// ahead of it, integrate the wait until the next departure; the experienced
// headway is twice that mean wait. This reads the real spacing whether the hour
// clusters departures then goes quiet (Route 9 NB 2 PM: 7 buses in :39–:59 after
// a 25-min hole — a median-of-gaps reads 5.5 min, a rider at :20 waits ~19) or
// starts raggedly (one 4 AM tripper then frequent service from 7:28 — the long
// pre-service gap isn't a 3-hour headway, a 7:15 rider waits 13 min). Windows
// cover the after-midnight wrap (a "25:xx" owl departure is display hour 1).
function occupancyWeightedHeadwayMin(sortedDeps, hour) {
  const windows = [
    [hour * 3600, hour * 3600 + 3600],
    [(hour + 24) * 3600, (hour + 24) * 3600 + 3600],
  ];
  let coveredSec = 0;
  let waitIntegral = 0; // ∫ (nextDeparture − t) dt over the covered seconds
  for (let i = 1; i < sortedDeps.length; i++) {
    const d0 = sortedDeps[i - 1];
    const d1 = sortedDeps[i];
    if (d1 <= d0) continue;
    for (const [ws, we] of windows) {
      const a = Math.max(d0, ws);
      const b = Math.min(d1, we);
      if (b <= a) continue;
      coveredSec += b - a;
      waitIntegral += d1 * (b - a) - (b * b - a * a) / 2;
    }
  }
  if (coveredSec <= 0) return null;
  return Math.min((2 * waitIntegral) / coveredSec / 60, MAX_MEANINGFUL_GAP_MIN);
}

const DOW_COL = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function ymdToDate(ymd) {
  return new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8), 12));
}
function ymdShift(ymd, days) {
  const d = ymdToDate(ymd);
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}
function ymdDow(ymd) {
  return ymdToDate(ymd).getUTCDay(); // 0=Sun … 6=Sat
}

// One representative date per bucket, near the build date, so every bucket
// reflects a real instance of that day even though the index is built once a
// day. weekday = today if a weekday, else the most recent Friday; saturday /
// sunday = the nearest one (today if it is that day).
function nearestDow(todayStr, targetDow) {
  const fwd = (targetDow - ymdDow(todayStr) + 7) % 7; // 0..6 days ahead
  return ymdShift(todayStr, fwd > 3 ? fwd - 7 : fwd); // prefer the closer direction
}
function referenceDates(todayStr) {
  const n = ymdDow(todayStr);
  return {
    weekday: n >= 1 && n <= 5 ? todayStr : ymdShift(todayStr, n === 0 ? -2 : -1),
    saturday: nearestDow(todayStr, 6),
    sunday: nearestDow(todayStr, 0),
  };
}

// Which day-type bucket(s) each service_id feeds. A service is in a bucket iff
// it runs on that bucket's representative date — by calendar.txt day-of-week +
// date range, then calendar_dates.txt add/remove overrides for that date. A
// service that spans the boundary (e.g. a Tue–Sat owl) lands in both buckets it
// serves rather than being dropped, which is what the old "must be exactly
// Mon–Fri / Sat / Sun" rule did (silently losing single-day trippers, M–Th
// service, Friday-only trips, …).
function resolveServiceDayTypes({ calendars, calendarDates, todayStr }) {
  const refs = referenceDates(todayStr);
  const serviceDayType = new Map(); // service_id -> Set<'weekday'|'saturday'|'sunday'>
  const addForToday = new Set();
  const removeForToday = new Set();

  const put = (sid, dt) => {
    if (!serviceDayType.has(sid)) serviceDayType.set(sid, new Set());
    serviceDayType.get(sid).add(dt);
  };

  for (const [dayType, refDate] of Object.entries(refs)) {
    const dowCol = DOW_COL[ymdDow(refDate)];
    const add = new Set();
    const remove = new Set();
    for (const r of calendarDates) {
      if (r.date !== refDate) continue;
      if (r.exception_type === '1') add.add(r.service_id);
      else if (r.exception_type === '2') remove.add(r.service_id);
    }
    if (refDate === todayStr) {
      for (const s of add) addForToday.add(s);
      for (const s of remove) removeForToday.add(s);
    }
    for (const c of calendars) {
      if (refDate < c.start_date || refDate > c.end_date) continue;
      if (remove.has(c.service_id)) continue;
      if (c[dowCol] !== '1' && !add.has(c.service_id)) continue;
      put(c.service_id, dayType);
    }
    // Holiday-only service_ids that have no calendar.txt row at all.
    for (const sid of add) put(sid, dayType);
  }
  return { serviceDayType, addForToday, removeForToday };
}

// (service_id, date) for every date in [fromYmd, fromYmd + days) the service
// runs: calendar.txt day-of-week + date range, then calendar_dates.txt
// add (1) / remove (2) overrides. Lets realtime consumers count the trips that
// actually run on a given service date (sched_service_dates).
function activeServiceDates({ calendars, calendarDates, fromYmd, days }) {
  const out = [];
  for (let i = 0; i < days; i++) {
    const date = ymdShift(fromYmd, i);
    const dowCol = DOW_COL[ymdDow(date)];
    const add = new Set();
    const remove = new Set();
    for (const r of calendarDates) {
      if (r.date !== date) continue;
      if (r.exception_type === '1') add.add(r.service_id);
      else if (r.exception_type === '2') remove.add(r.service_id);
    }
    const active = new Set(add);
    for (const c of calendars) {
      if (date < c.start_date || date > c.end_date || remove.has(c.service_id)) continue;
      if (c[dowCol] === '1') active.add(c.service_id);
    }
    for (const sid of active) out.push([sid, date]);
  }
  return out;
}

// Patterns below this many trips are garage pull-outs, deadheads, or one-off
// specials — not rider-facing service. Emitting them lets matchPattern snap a
// live vehicle onto a "pattern" whose per-hour headway is really just two
// scheduled buses a minute apart (Route 87's 0.5-min bucket). A dropped pattern
// falls back to the direction's dominant headway, which is the better estimate
// for a minor short-turn anyway.
const MIN_PATTERN_TRIPS = 15;
// A 2-trip hour yields one gap with no central tendency. Trust it only when it's
// clearly a real service interval — a route that genuinely runs more often than
// this has far more than two departures in the hour, so a shorter lone gap is a
// scheduled bunched pair, not a headway. 3+ trips just get the absolute floor.
const TWO_TRIP_MIN_HEADWAY_MIN = 10;
const MIN_HEADWAY_MIN = { bus: 2, rail: 1.5 };

// Build the per-trip scheduled stop curves used by scheduleDeviationMin. One row
// per (bus trip, stop): keyed by (route, start_sec) where start_sec is the
// trip's first-stop departure — the value a live bus reports as `stst`, so the
// runtime joins a vehicle straight to its scheduled curve. Rebuilt from scratch
// each run so it tracks today's active service like index.json.
function writeScheduleDb({
  busTripStops,
  railTripStops = new Map(),
  tripMeta,
  firstDeparture,
  lastArrival,
  byStopId,
  serviceDates = [],
}) {
  console.log('Building schedule.sqlite (per-trip scheduled stop curves)...');
  Fs.ensureDirSync(Path.dirname(SCHED_DB_PATH));
  Fs.removeSync(SCHED_DB_PATH);
  const db = new Database(SCHED_DB_PATH);
  db.pragma('journal_mode = OFF');
  db.pragma('synchronous = OFF');
  db.exec(`
    CREATE TABLE sched_stops (
      route TEXT NOT NULL,
      start_sec INTEGER NOT NULL,
      trip_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      sched_sec INTEGER NOT NULL
    );
    -- Every in-scope bus + rail trip: resolves a GTFS-realtime trip_id
    -- (cancellations, src/shared/ctaRtStore.js) to its route, direction and
    -- scheduled window.
    CREATE TABLE sched_trips (
      trip_id TEXT PRIMARY KEY,
      route TEXT NOT NULL,
      mode TEXT NOT NULL,
      direction_id INTEGER,
      direction TEXT,
      service_id TEXT,
      start_sec INTEGER,
      end_sec INTEGER
    );
    -- Rail trips' scheduled stop curves, keyed by trip_id (the realtime feed
    -- binds each train run to one): train schedule adherence, and stop_id for
    -- matching trip-update predictions (src/shared/trainDelays.js).
    CREATE TABLE sched_rail_stops (
      trip_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      stop_id TEXT,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      sched_sec INTEGER NOT NULL,
      PRIMARY KEY (trip_id, seq)
    ) WITHOUT ROWID;
    CREATE TABLE sched_service_dates (
      service_id TEXT NOT NULL,
      date TEXT NOT NULL,
      PRIMARY KEY (date, service_id)
    );
  `);
  const insert = db.prepare(
    'INSERT INTO sched_stops (route, start_sec, trip_id, seq, lat, lon, sched_sec) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  let trips = 0;
  let rows = 0;
  const tx = db.transaction(() => {
    for (const [tripId, stopList] of busTripStops) {
      const meta = tripMeta.get(tripId);
      const startSec = firstDeparture.get(tripId);
      if (!meta || startSec == null || stopList.length < 2) continue;
      const ordered = [...stopList].sort((a, b) => a.seq - b.seq);
      let wrote = 0;
      for (const s of ordered) {
        const stop = byStopId.get(s.stopId);
        if (!stop || s.schedSec == null) continue;
        const lat = parseFloat(stop.stop_lat);
        const lon = parseFloat(stop.stop_lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        insert.run(meta.route, startSec, tripId, s.seq, lat, lon, s.schedSec);
        wrote++;
      }
      if (wrote >= 2) {
        trips++;
        rows += wrote;
      }
    }
  });
  tx();
  const insertTrip = db.prepare(
    'INSERT INTO sched_trips (trip_id, route, mode, direction_id, direction, service_id, start_sec, end_sec) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  db.transaction(() => {
    for (const [tripId, meta] of tripMeta) {
      const dir = parseInt(meta.dir, 10);
      insertTrip.run(
        tripId,
        meta.route,
        meta.mode,
        Number.isInteger(dir) ? dir : null,
        meta.direction,
        meta.serviceId,
        firstDeparture.get(tripId) ?? null,
        lastArrival.get(tripId) ?? null,
      );
    }
  })();
  const insertRail = db.prepare(
    'INSERT OR REPLACE INTO sched_rail_stops (trip_id, seq, stop_id, lat, lon, sched_sec) VALUES (?, ?, ?, ?, ?, ?)',
  );
  let railRows = 0;
  db.transaction(() => {
    for (const [tripId, stopList] of railTripStops) {
      for (const st of stopList) {
        const stop = byStopId.get(st.stopId);
        const lat = parseFloat(stop?.stop_lat);
        const lon = parseFloat(stop?.stop_lon);
        if (st.schedSec == null || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        insertRail.run(tripId, st.seq, st.stopId, lat, lon, st.schedSec);
        railRows++;
      }
    }
  })();
  const insertDate = db.prepare('INSERT INTO sched_service_dates (service_id, date) VALUES (?, ?)');
  db.transaction(() => {
    for (const [sid, date] of serviceDates) insertDate.run(sid, date);
  })();
  db.exec('CREATE INDEX idx_sched_route_start ON sched_stops(route, start_sec)');
  db.exec('CREATE INDEX idx_sched_trips_route_start ON sched_trips(route, start_sec)');
  db.close();
  const bytes = Fs.statSync(SCHED_DB_PATH).size;
  console.log(
    `  wrote ${rows} stop rows across ${trips} bus trips, ${railRows} rail stop rows, ${tripMeta.size} sched_trips (${(bytes / 1024 / 1024).toFixed(1)} MB)`,
  );
}

async function main() {
  console.log(`Indexing ${BUS_ROUTES.length} bus routes: ${BUS_ROUTES.join(', ')}`);
  await downloadGtfs();

  console.log('Reading calendar.txt...');
  const calendars = parseCsv(await readFromZip('calendar.txt'));
  // Chicago calendar date — the schedule's own timezone, not the server's.
  const todayStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(new Date())
    .replace(/-/g, '');

  // Holiday service: exception_type=1 force-adds, =2 force-removes. Without
  // this, holidays (Memorial Day, Thanksgiving) ghost-fire en masse.
  console.log('Reading calendar_dates.txt...');
  let calendarDates = [];
  try {
    calendarDates = parseCsv(await readFromZip('calendar_dates.txt'));
  } catch (e) {
    console.warn(
      `  could not read calendar_dates.txt: ${e.message} — proceeding without exceptions`,
    );
  }
  const { serviceDayType, addForToday, removeForToday } = resolveServiceDayTypes({
    calendars,
    calendarDates,
    todayStr,
  });
  console.log(
    `  ${serviceDayType.size} service_ids active around ${todayStr} (+${addForToday.size} added / -${removeForToday.size} removed via calendar_dates today)`,
  );

  console.log('Reading trips.txt...');
  const trips = parseCsv(await readFromZip('trips.txt'));
  const busRouteSet = new Set(BUS_ROUTES);
  const railRouteSet = new Set(RAIL_ROUTES);
  // tripMeta.mode (bus|rail) routes results to `routes` or `lines` output bucket.
  const tripMeta = new Map();
  for (const t of trips) {
    let mode = null;
    if (busRouteSet.has(t.route_id)) mode = 'bus';
    else if (railRouteSet.has(t.route_id)) mode = 'rail';
    if (!mode) continue;
    const dayTypes = serviceDayType.get(t.service_id);
    if (!dayTypes || dayTypes.size === 0) continue;
    tripMeta.set(t.trip_id, {
      route: t.route_id,
      dir: t.direction_id,
      dayTypes, // Set — a boundary-spanning service (Tue–Sat owl) feeds 2 buckets
      serviceId: t.service_id,
      headsign: t.trip_headsign || t.direction || '',
      direction: t.direction || null,
      mode,
    });
  }
  const busCount = [...tripMeta.values()].filter((m) => m.mode === 'bus').length;
  const railCount = tripMeta.size - busCount;
  console.log(`  ${busCount} bus trips, ${railCount} rail trips in scope`);

  console.log('Streaming stop_times.txt...');
  // Per trip: first-stop departure (min stop_sequence) and last-stop id (max).
  const firstDeparture = new Map(); // trip_id → seconds
  const firstSeq = new Map();
  const firstStopId = new Map(); // trip_id → stop_id (origin)
  const lastStopId = new Map(); // trip_id → stop_id
  const lastArrival = new Map(); // trip_id → seconds (last-stop arrival)
  const lastSeq = new Map();
  // Every stop of every in-scope trip, for the schedule-adherence curves:
  // trip_id → [{ seq, stopId, schedSec }]. Bus → sched_stops (keyed by the
  // live bus's stst); rail → sched_rail_stops (keyed by trip_id, which the
  // GTFS-realtime feed binds each train run to). Rail is ~5k trips, small.
  const busTripStops = new Map();
  const railTripStops = new Map();

  let header = null;
  let tripIdIdx = -1;
  let stopIdIdx = -1;
  let depIdx = -1;
  let arrIdx = -1;
  let seqIdx = -1;
  await streamFromZip('stop_times.txt', (line) => {
    if (!header) {
      header = line.split(',').map((s) => s.replace(/"/g, '').trim());
      tripIdIdx = header.indexOf('trip_id');
      stopIdIdx = header.indexOf('stop_id');
      depIdx = header.indexOf('departure_time');
      arrIdx = header.indexOf('arrival_time');
      seqIdx = header.indexOf('stop_sequence');
      return;
    }
    const parts = line.split(',');
    const tripId = parts[tripIdIdx];
    if (!tripMeta.has(tripId)) return;
    const seq = parseInt(parts[seqIdx], 10);
    const stopsByTrip = tripMeta.get(tripId).mode === 'bus' ? busTripStops : railTripStops;
    if (!stopsByTrip.has(tripId)) stopsByTrip.set(tripId, []);
    stopsByTrip.get(tripId).push({
      seq,
      stopId: parts[stopIdIdx],
      schedSec: parseGtfsTime(parts[arrIdx]),
    });
    const prevFirst = firstSeq.get(tripId);
    if (prevFirst === undefined || seq < prevFirst) {
      firstSeq.set(tripId, seq);
      firstDeparture.set(tripId, parseGtfsTime(parts[depIdx]));
      firstStopId.set(tripId, parts[stopIdIdx]);
    }
    const prevLast = lastSeq.get(tripId);
    if (prevLast === undefined || seq > prevLast) {
      lastSeq.set(tripId, seq);
      lastStopId.set(tripId, parts[stopIdIdx]);
      lastArrival.set(tripId, parseGtfsTime(parts[arrIdx]));
    }
  });
  console.log(`  first/last stop times captured for ${firstDeparture.size} trips`);

  console.log('Reading stops.txt...');
  const stops = parseCsv(await readFromZip('stops.txt'));
  const byStopId = new Map(stops.map((s) => [s.stop_id, s]));

  // Within each day-type, collapse schedule-identical trips (same route,
  // direction, terminals, exact times) to one: across a schedule change CTA can
  // publish the outgoing and incoming service_id family with overlapping date
  // ranges, both classed the same day-type, which would otherwise double every
  // active count and headway sample for the ~1–2 week overlap. A run that
  // operates *both* weekdays and Saturdays is two different services and is
  // NOT collapsed — the signature is scoped per day-type.
  const seenSig = new Map(); // dayType -> Set<sig>
  let dupSamples = 0;
  for (const [tripId, meta] of [...tripMeta]) {
    const sig = `${meta.route}|${meta.dir}|${firstDeparture.get(tripId)}|${lastArrival.get(tripId)}|${firstStopId.get(tripId)}|${lastStopId.get(tripId)}`;
    const keep = new Set();
    for (const dt of meta.dayTypes) {
      if (!seenSig.has(dt)) seenSig.set(dt, new Set());
      if (seenSig.get(dt).has(sig)) {
        dupSamples++;
        continue;
      }
      seenSig.get(dt).add(sig);
      keep.add(dt);
    }
    if (keep.size === 0) tripMeta.delete(tripId);
    else meta.dayTypes = keep;
  }
  if (dupSamples)
    console.log(`  collapsed ${dupSamples} duplicate trip-samples across service families`);

  writeScheduleDb({
    busTripStops,
    railTripStops,
    tripMeta,
    firstDeparture,
    lastArrival,
    byStopId,
    // Yesterday (owl trips still running after midnight) through a week out.
    serviceDates: activeServiceDates({
      calendars,
      calendarDates,
      fromYmd: ymdShift(todayStr, -1),
      days: 9,
    }),
  });

  // Concurrent service_ids (daytime + Owl) overlap one dayType — resolve
  // dominance per hour so each picks the right one.
  const serviceTripCounts = new Map(); // key: route|dir|dayType|hour|serviceId → count
  for (const [tripId, meta] of tripMeta) {
    const dep = firstDeparture.get(tripId);
    if (dep == null) continue;
    const hour = Math.floor(dep / 3600) % 24;
    for (const dayType of meta.dayTypes) {
      const k = `${meta.route}|${meta.dir}|${dayType}|${hour}|${meta.serviceId}`;
      serviceTripCounts.set(k, (serviceTripCounts.get(k) || 0) + 1);
    }
  }
  const dominantService = new Map(); // key: route|dir|dayType|hour → serviceId
  for (const [k, c] of serviceTripCounts) {
    const [route, dir, dayType, hour, serviceId] = k.split('|');
    const rdth = `${route}|${dir}|${dayType}|${hour}`;
    const prev = dominantService.get(rdth);
    if (!prev || c > prev.count) dominantService.set(rdth, { serviceId, count: c });
  }

  // Ground-truth active-trip count: trips whose [dep, arr] overlaps each hour.
  // Keyed per direction (NOT per pattern) and counts EVERY revenue trip —
  // short-turns and overlay service still put vehicles on the street, so
  // "how many should be active right now" must include them. Replaces the old
  // `duration / headway` approximation that broke during ramp-up.
  const activeBuckets = new Map(); // route|dir|dayType|hour → fractional count
  const activeKey = (route, dir, dayType, hour) => `${route}|${dir}|${dayType}|${hour}`;
  for (const [tripId, meta] of tripMeta) {
    const dep = firstDeparture.get(tripId);
    const arr = lastArrival.get(tripId);
    if (dep == null || arr == null || arr <= dep) continue;
    const startHour = Math.floor(dep / 3600);
    const endHour = Math.floor((arr - 1) / 3600);
    for (const dayType of meta.dayTypes) {
      for (let h = startHour; h <= endHour; h++) {
        const hStart = h * 3600;
        const hEnd = hStart + 3600;
        const overlap = Math.min(arr, hEnd) - Math.max(dep, hStart);
        if (overlap <= 0) continue;
        const k = activeKey(meta.route, meta.dir, dayType, h % 24);
        activeBuckets.set(k, (activeBuckets.get(k) || 0) + overlap / 3600);
      }
    }
  }

  // Collect first-departure times PER PATTERN — grouped by (origin terminal →
  // destination terminal), not per direction. A direction runs several patterns
  // at once (a through route plus owl short-turns or branches); mixing their
  // departures corrupted the old per-direction median — owl short-turns made the
  // 66 read ~6 min against a true 30, and a route with two start terminals (87)
  // collapsed to <1 min. Each per-hour headway (below) is then the occupancy-
  // weighted spacing over the pattern's whole-day list; the direction-level
  // number re-merges the kept patterns. `dominantService` drops the losing
  // service_id where daytime + owl overlap one day-type.
  const patternDeps = new Map(); // route|dir|origin|dest|dayType → [dep,...] (full day)
  const patternHourCount = new Map(); // same key → Map(hour → count of departures starting in it)
  const durationBuckets = new Map(); // route|dir|origin|dest|dayType|hour → [durMin,...]
  const patternTripCount = new Map(); // route|dir|origin|dest → sample count
  const patternHeadsign = new Map(); // route|dir|origin|dest → headsign
  for (const [tripId, meta] of tripMeta) {
    const dep = firstDeparture.get(tripId);
    if (dep == null) continue;
    const hour = Math.floor(dep / 3600) % 24;
    const origin = firstStopId.get(tripId);
    const dest = lastStopId.get(tripId);
    if (!origin || !dest) continue;
    const pk = `${meta.route}|${meta.dir}|${origin}|${dest}`;
    for (const dayType of meta.dayTypes) {
      const dominant = dominantService.get(`${meta.route}|${meta.dir}|${dayType}|${hour}`);
      if (!dominant || dominant.serviceId !== meta.serviceId) continue;
      patternTripCount.set(pk, (patternTripCount.get(pk) || 0) + 1);
      if (!patternHeadsign.has(pk)) patternHeadsign.set(pk, meta.headsign || '');
      const pdk = `${pk}|${dayType}`;
      if (!patternDeps.has(pdk)) {
        patternDeps.set(pdk, []);
        patternHourCount.set(pdk, new Map());
      }
      patternDeps.get(pdk).push(dep);
      const hc = patternHourCount.get(pdk);
      hc.set(hour, (hc.get(hour) || 0) + 1);
      const arr = lastArrival.get(tripId);
      if (arr != null && arr > dep) {
        const dkey = `${pdk}|${hour}`;
        if (!durationBuckets.has(dkey)) durationBuckets.set(dkey, []);
        durationBuckets.get(dkey).push((arr - dep) / 60);
      }
    }
  }

  // Bucket keys are mode-agnostic — split into routes/lines at output time.
  const routeMode = new Map();
  for (const meta of tripMeta.values()) routeMode.set(meta.route, meta.mode);

  // Fold into per-pattern headway/duration maps. Headway per hour is the
  // occupancy-weighted spacing over the pattern's whole-day departure list.
  const patternData = new Map(); // route|dir → Map(origin|dest → { origin, dest, headways, durations })
  for (const [pdk, deps] of patternDeps) {
    const [route, dir, origin, dest, dayType] = pdk.split('|');
    deps.sort((a, b) => a - b);
    const floor = MIN_HEADWAY_MIN[routeMode.get(route)] ?? MIN_HEADWAY_MIN.bus;
    for (const [hour, count] of patternHourCount.get(pdk)) {
      if (count < 2) continue; // need 2 departures in the hour to publish it
      const hwMin = occupancyWeightedHeadwayMin(deps, hour);
      if (hwMin == null || hwMin < floor) continue;
      // A 2-departure hour with an implausibly short result is a scheduled
      // bunched pair, not a headway.
      if (count === 2 && hwMin < TWO_TRIP_MIN_HEADWAY_MIN) continue;
      const rd = `${route}|${dir}`;
      if (!patternData.has(rd)) patternData.set(rd, new Map());
      const pm = patternData.get(rd);
      const pk = `${origin}|${dest}`;
      if (!pm.has(pk)) pm.set(pk, { origin, dest, headways: {}, durations: {} });
      const pat = pm.get(pk);
      if (!pat.headways[dayType]) pat.headways[dayType] = {};
      pat.headways[dayType][hour] = Math.round(hwMin * 10) / 10;
      const durations = durationBuckets.get(`${pdk}|${hour}`);
      if (durations && durations.length > 0) {
        const medDur = median(durations);
        if (medDur != null) {
          if (!pat.durations[dayType]) pat.durations[dayType] = {};
          pat.durations[dayType][hour] = Math.round(medDur * 10) / 10;
        }
      }
    }
  }

  // Occupancy-weighted headway per hour over the merged departure list of a set
  // of patterns — used for the direction-level number. A route that alternates
  // patterns by time of day (Route 79 WB: a different pattern fills 6:39–7:46)
  // leaves each individual pattern with schedule-window holes, so hoisting the
  // dominant pattern's headway reads "every 40 min" at 7 AM; merging first puts
  // the frequency back.
  function mergedHeadways(route, dir, patternKeys) {
    const floor = MIN_HEADWAY_MIN[routeMode.get(route)] ?? MIN_HEADWAY_MIN.bus;
    const byDayType = {};
    for (const dayType of ['weekday', 'saturday', 'sunday']) {
      const deps = [];
      const hourCount = new Map();
      for (const pk of patternKeys) {
        const pdk = `${route}|${dir}|${pk}|${dayType}`;
        const d = patternDeps.get(pdk);
        if (!d) continue;
        deps.push(...d);
        for (const [h, c] of patternHourCount.get(pdk))
          hourCount.set(h, (hourCount.get(h) || 0) + c);
      }
      if (deps.length < 2) continue;
      deps.sort((a, b) => a - b);
      const hours = {};
      for (const [hour, count] of hourCount) {
        if (count < 2) continue;
        const hw = occupancyWeightedHeadwayMin(deps, hour);
        if (hw == null || hw < floor) continue;
        if (count === 2 && hw < TWO_TRIP_MIN_HEADWAY_MIN) continue;
        hours[hour] = Math.round(hw * 10) / 10;
      }
      if (Object.keys(hours).length) byDayType[dayType] = hours;
    }
    return byDayType;
  }

  // Emit. Each direction carries its full pattern list (consumers match a live
  // pattern's endpoints to the right group), the dominant pattern's
  // terminals/duration, and a direction-level headway merged across all the
  // kept patterns' departures.
  const out = { generatedAt: Date.now(), routes: {}, lines: {} };
  for (const [rd, pm] of patternData) {
    const [route, dir] = rd.split('|');
    let list = [];
    for (const pat of pm.values()) {
      if (Object.keys(pat.headways).length === 0) continue;
      const pk = `${route}|${dir}|${pat.origin}|${pat.dest}`;
      const o = byStopId.get(pat.origin);
      const d = byStopId.get(pat.dest);
      list.push({
        origin: pat.origin,
        dest: pat.dest,
        headsign: patternHeadsign.get(pk) || '',
        tripCount: patternTripCount.get(pk) || 0,
        originLat: o ? parseFloat(o.stop_lat) : null,
        originLon: o ? parseFloat(o.stop_lon) : null,
        terminalLat: d ? parseFloat(d.stop_lat) : null,
        terminalLon: d ? parseFloat(d.stop_lon) : null,
        headways: pat.headways,
        durations: pat.durations,
      });
    }
    if (list.length === 0) continue;
    list.sort((a, b) => b.tripCount - a.tripCount); // dominant pattern first
    // Drop pull-out / deadhead / one-off "patterns" so matchPattern can't snap a
    // live vehicle onto one. Keep the top pattern regardless — a direction whose
    // every pattern is tiny is still worth a (best-effort) entry.
    const real = list.filter((p) => p.tripCount >= MIN_PATTERN_TRIPS);
    list = real.length ? real : list.slice(0, 1);
    const dom = list[0];
    const bucket = routeMode.get(route) === 'rail' ? out.lines : out.routes;
    if (!bucket[route]) bucket[route] = {};
    bucket[route][dir] = {
      headsign: dom.headsign,
      terminalLat: dom.terminalLat,
      terminalLon: dom.terminalLon,
      originLat: dom.originLat,
      originLon: dom.originLon,
      headways: mergedHeadways(
        route,
        dir,
        list.map((p) => `${p.origin}|${p.dest}`),
      ),
      durations: dom.durations,
      patterns: list.map(({ origin: _o, dest: _d, ...rest }) => rest),
    };
  }

  // Active-trip counts emit separately — hours with zero starts can still
  // have trips in progress that began earlier.
  for (const [key, count] of activeBuckets) {
    const [route, dir, dayType, hourStr] = key.split('|');
    const hour = parseInt(hourStr, 10);
    const bucket = routeMode.get(route) === 'rail' ? out.lines : out.routes;
    if (!bucket[route]?.[dir]) continue;
    if (!bucket[route][dir].activeByHour) bucket[route][dir].activeByHour = {};
    if (!bucket[route][dir].activeByHour[dayType]) bucket[route][dir].activeByHour[dayType] = {};
    bucket[route][dir].activeByHour[dayType][hour] = Math.round(count * 10) / 10;
  }

  Fs.ensureDirSync(Path.dirname(OUT_PATH));
  Fs.writeJsonSync(OUT_PATH, out);
  const bytes = Fs.statSync(OUT_PATH).size;
  const routeCount = Object.keys(out.routes).length;
  const lineCount = Object.keys(out.lines).length;
  console.log(
    `Wrote ${OUT_PATH} (${(bytes / 1024).toFixed(1)} KB, ${routeCount} bus routes, ${lineCount} rail lines)`,
  );
}

module.exports = {
  activeServiceDates,
  resolveServiceDayTypes,
  referenceDates,
  occupancyWeightedHeadwayMin,
  MIN_PATTERN_TRIPS,
  TWO_TRIP_MIN_HEADWAY_MIN,
  MIN_HEADWAY_MIN,
  MAX_MEANINGFUL_GAP_MIN,
};

if (require.main === module) {
  main().catch((e) => {
    console.error(e.stack || e);
    process.exit(1);
  });
}
