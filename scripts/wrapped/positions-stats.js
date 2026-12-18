#!/usr/bin/env node
// Year-in-review service stats from the public Parquet position archive.
//
//   node scripts/wrapped/positions-stats.js [--cache DIR] [--out FILE] [--year 2026]
//
// Downloads each archived day listed in the public manifest (checksummed, cached
// by content hash), reduces it to a small per-day aggregate (also cached), then
// writes one JSON that chicago-transit-alerts/scripts/generate-wrapped.js merges
// into the "service" section. Safe to re-run: only new or revised days are
// processed. Needs @duckdb/node-api (`npm ci`).
//
// What the numbers mean:
//   - bus speed: along-route distance (CTA's `pdist`) over elapsed time between
//     consecutive reports of one bus on one trip. Includes stops and traffic;
//     excludes the first/last 1,000 ft of each pattern (terminal layovers).
//   - train speed: straight-line distance between consecutive real positions
//     (30 s apart), excluding 0.25 mi around line terminals. Slightly under-reads
//     on curves, so compare lines with each other, not with a timetable.

const Fs = require('node:fs');
const Path = require('node:path');
const Os = require('node:os');
const Crypto = require('node:crypto');

const BASE = 'https://data.chicagotransitalerts.app/';
const TZ = 'America/Chicago';
// Bump when the per-day reduction changes, to invalidate cached aggregates.
const REDUCE_VERSION = 3;
// A day with at least this much known-gap time for a feed is left out of that feed.
const MAX_GAP_MINUTES = 60;

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const YEAR = Number(arg('year', 2026));
const CACHE = Path.resolve(
  arg('cache', process.env.WRAPPED_CACHE_DIR || Path.join(Os.tmpdir(), 'cta-wrapped-positions')),
);
const OUT = Path.resolve(
  arg(
    'out',
    Path.join(__dirname, `../../../chicago-transit-alerts/scripts/wrapped/positions-${YEAR}.json`),
  ),
);

const TERMINALS = {
  red: ['Howard', '95th/Dan Ryan'],
  blue: ["O'Hare", 'Forest Park'],
  brn: ['Kimball'],
  g: ['Harlem/Lake', 'Cottage Grove', 'Ashland/63rd'],
  org: ['Midway'],
  p: ['Linden', 'Howard'],
  pink: ['54th/Cermak'],
  y: ['Howard', 'Dempster-Skokie'],
};
const TRAIN_NAMES = {
  red: 'Red Line',
  blue: 'Blue Line',
  brn: 'Brown Line',
  g: 'Green Line',
  org: 'Orange Line',
  p: 'Purple Line',
  pink: 'Pink Line',
  y: 'Yellow Line',
};

async function fetchBytes(path) {
  const res = await fetch(BASE + path);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function cachedFile(file, feed, date) {
  const dest = Path.join(CACHE, 'parquet', `${feed}-${date}.${file.sha256}.parquet`);
  if (Fs.existsSync(dest) && Fs.statSync(dest).size === file.bytes) return dest;
  const body = await fetchBytes(file.path);
  const sha = Crypto.createHash('sha256').update(body).digest('hex');
  if (body.length !== file.bytes || sha !== file.sha256) {
    throw new Error(`checksum mismatch for ${file.path}`);
  }
  Fs.writeFileSync(`${dest}.part`, body);
  Fs.renameSync(`${dest}.part`, dest);
  return dest;
}

// Chicago's UTC offset (ms) at noon of `date`; good enough for hour-of-day.
function offsetMs(date) {
  const noonUtc = Date.parse(`${date}T18:00:00Z`);
  const hour = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(
      noonUtc,
    ),
  );
  return (hour - 18) * 3600_000;
}

function gapMinutes(gaps, feed, date) {
  const off = offsetMs(date);
  const start = Date.parse(`${date}T00:00:00Z`) - off;
  const end = start + 86400_000;
  let ms = 0;
  for (const g of gaps) {
    if (!g.feeds.includes(feed)) continue;
    ms += Math.max(0, Math.min(end, Date.parse(g.end)) - Math.max(start, Date.parse(g.start)));
  }
  return ms / 60_000;
}

const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

async function reduceBus(rows, file, off) {
  const src = `read_parquet(${sqlStr(file)})`;
  const hour = `CAST(floor((ts + (${off})) / 3600000) % 24 AS INTEGER)`;
  await rows(`CREATE OR REPLACE TEMP TABLE seg AS
    WITH p AS (
      SELECT route, pid, vehicle_id, sched_start_sec, pdist,
             coalesce(vehicle_ts, ts) AS t, min(ts) AS ts
      FROM ${src} WHERE pdist IS NOT NULL AND pid IS NOT NULL
      GROUP BY ALL
    ), ends AS (
      SELECT route, pid, quantile_cont(pdist, 0.999) AS maxd FROM p GROUP BY ALL
    ), l AS (
      SELECT *, lag(pdist) OVER w AS d0, lag(t) OVER w AS t0,
             lag(pid) OVER w AS pid0, lag(sched_start_sec) OVER w AS s0
      FROM p WINDOW w AS (PARTITION BY route, vehicle_id ORDER BY t)
    )
    SELECT l.route, l.vehicle_id, l.ts, (l.pdist - d0) AS ft, (l.t - t0) / 1000.0 AS s
    FROM l JOIN ends e ON e.route = l.route AND e.pid = l.pid
    WHERE pid0 = l.pid AND s0 IS NOT DISTINCT FROM l.sched_start_sec
      AND (l.t - t0) BETWEEN 10000 AND 200000
      AND l.pdist >= d0 AND (l.pdist - d0) / ((l.t - t0) / 1000.0) <= 103
      AND d0 >= 1000 AND l.pdist <= e.maxd - 1000`);
  return {
    speed: await rows(
      `SELECT route, ${hour} AS h, sum(ft)/5280 AS mi, sum(s)/3600 AS hr FROM seg GROUP BY ALL`,
    ),
    onRoad: await rows(`SELECT h, avg(n) AS n FROM (
        SELECT ${hour} AS h, ts, count(DISTINCT vehicle_id) AS n FROM ${src} GROUP BY ALL
      ) GROUP BY h ORDER BY h`),
    vehicles: (await rows(`SELECT count(DISTINCT vehicle_id) AS n FROM ${src}`))[0].n,
  };
}

async function reduceTrain(rows, file, off, stations) {
  const hour = `CAST(floor((ts + (${off})) / 3600000) % 24 AS INTEGER)`;
  const terms = Object.entries(TERMINALS).flatMap(([route, names]) =>
    names.map((name) => {
      const code = route === 'brn' ? 'brn' : route;
      const st = stations.find(
        (s) => (s.name === name || s.name.startsWith(`${name} (`)) && s.lines.includes(code),
      );
      if (!st) throw new Error(`terminal not found: ${route} ${name}`);
      return `(${sqlStr(route)}, ${st.lat}, ${st.lon})`;
    }),
  );
  const miles = (la1, lo1, la2, lo2) =>
    `7917.5 * asin(sqrt(pow(sin(radians(${la2} - ${la1}) / 2), 2) +
      cos(radians(${la1})) * cos(radians(${la2})) * pow(sin(radians(${lo2} - ${lo1}) / 2), 2)))`;
  await rows(`CREATE OR REPLACE TEMP TABLE pts AS
    SELECT route, vehicle_id, arg_min(lat, ts) AS lat, arg_min(lon, ts) AS lon,
           arg_min(approx, ts) AS approx, min(ts) AS ts
    FROM read_parquet(${sqlStr(file)})
    GROUP BY route, vehicle_id, floor(ts / 30000)`);
  await rows(`CREATE OR REPLACE TEMP TABLE seg AS
    WITH l AS (
      SELECT *, lag(lat) OVER w AS lat0, lag(lon) OVER w AS lon0,
             lag(ts) OVER w AS t0, lag(approx) OVER w AS a0
      FROM pts WINDOW w AS (PARTITION BY route, vehicle_id ORDER BY ts)
    ), d AS (
      SELECT route, vehicle_id, ts, lat, lon, ${miles('lat0', 'lon0', 'lat', 'lon')} AS mi,
             (ts - t0) / 1000.0 AS s
      FROM l WHERE approx = 0 AND a0 = 0 AND (ts - t0) BETWEEN 15000 AND 150000
    ), term(route, tlat, tlon) AS (VALUES ${terms.join(',')})
    SELECT * FROM d
    WHERE mi / (s / 3600) <= 70 AND NOT EXISTS (
      SELECT 1 FROM term t WHERE t.route = d.route
        AND ${miles('t.tlat', 't.tlon', 'd.lat', 'd.lon')} < 0.25)`);
  return {
    speed: await rows(
      `SELECT route, ${hour} AS h, sum(mi) AS mi, sum(s)/3600 AS hr FROM seg GROUP BY ALL`,
    ),
    onRoad: await rows(`SELECT h, avg(n) AS n FROM (
        SELECT ${hour} AS h, floor(ts / 60000) AS m, count(DISTINCT (route, vehicle_id)) AS n
        FROM pts, LATERAL (SELECT min(ts) OVER () AS _x) GROUP BY h, m
      ) GROUP BY h ORDER BY h`),
  };
}

async function reduceMetra(rows, file, off) {
  const hour = `CAST(floor((ts + (${off})) / 3600000) % 24 AS INTEGER)`;
  return {
    // Trips first seen after 3 AM, so a train that crosses midnight counts once.
    trips: await rows(`SELECT route, count(*) AS n FROM (
        SELECT route, trip_id, min(${hour} + 0) AS h0, min(ts) AS t0
        FROM read_parquet(${sqlStr(file)}) WHERE trip_id IS NOT NULL GROUP BY ALL
      ) WHERE CAST(floor((t0 + (${off})) / 3600000) % 24 AS INTEGER) >= 3 GROUP BY route`),
  };
}

const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const dow = (date) => (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7; // 0 = Monday

// US federal holidays that fall inside the archive; kept out of weekday baselines.
const HOLIDAYS = {
  '2026-10-12': 'Indigenous Peoples’ Day',
  '2026-11-11': 'Veterans Day',
  '2026-11-26': 'Thanksgiving',
  '2026-11-27': 'the day after Thanksgiving',
  '2026-12-24': 'Christmas Eve',
  '2026-12-25': 'Christmas Day',
  '2026-12-31': 'New Year’s Eve',
};
const isWorkday = (date) => dow(date) < 5 && !HOLIDAYS[date];

function speedTable(days, feed, filter) {
  const acc = new Map();
  for (const d of days) {
    for (const r of d[feed]?.speed ?? []) {
      if (!filter(d.date, r.h)) continue;
      const a = acc.get(r.route) ?? { mi: 0, hr: 0, days: new Set() };
      a.mi += r.mi;
      a.hr += r.hr;
      a.days.add(d.date);
      acc.set(r.route, a);
    }
  }
  return acc;
}

const sumSpeed = (list, filter = () => true) => {
  let mi = 0;
  let hr = 0;
  for (const r of list) {
    if (!filter(r)) continue;
    mi += r.mi;
    hr += r.hr;
  }
  return hr ? mi / hr : null;
};

function summarize(days, busNames) {
  const daytime = (date, h) => isWorkday(date) && h >= 6 && h < 20;
  const ranked = (feed, names, minHours, minDays) =>
    [...speedTable(days, feed, daytime)]
      .filter(([route, a]) => names[route] && a.hr >= minHours && a.days.size >= minDays)
      .map(([route, a]) => ({
        route,
        name: names[route],
        mph: round(a.mi / a.hr),
        vehicleHours: Math.round(a.hr),
      }))
      .sort((a, b) => a.mph - b.mph);

  const busDays = days.filter((d) => d.bus);
  const trainDays = days.filter((d) => d.train);
  const workBus = busDays.filter((d) => isWorkday(d.date));

  const byHour = Array.from({ length: 24 }, (_, h) =>
    round(
      sumSpeed(
        workBus.flatMap((d) => d.bus.speed),
        (r) => r.h === h,
      ),
    ),
  );
  const heatmap = Array.from({ length: 7 }, (_, w) => {
    const list = busDays
      .filter((d) => dow(d.date) === w && !HOLIDAYS[d.date])
      .flatMap((d) => d.bus.speed);
    return Array.from({ length: 24 }, (_, h) => round(sumSpeed(list, (r) => r.h === h) ?? 0));
  });
  const dailyBus = busDays.map((d) => ({ date: d.date, mph: round(sumSpeed(d.bus.speed), 2) }));

  const onRoad = (list, feed, filter) =>
    Array.from({ length: 24 }, (_, h) => {
      const xs = list
        .filter((d) => filter(d.date))
        .map((d) => d[feed].onRoad.find((r) => r.h === h)?.n)
        .filter((n) => n != null);
      return xs.length ? Math.round(median(xs)) : 0;
    });

  const holidays = Object.entries(HOLIDAYS).flatMap(([date, name]) => {
    const day = busDays.find((d) => d.date === date);
    if (!day) return [];
    const same = workBus.filter((d) => dow(d.date) === dow(date));
    if (same.length < 3) return [];
    const mph = sumSpeed(day.bus.speed);
    const typical = median(same.map((d) => sumSpeed(d.bus.speed)));
    const busesAt = (d) => Math.max(...d.bus.onRoad.map((r) => r.n));
    return [
      {
        date,
        name,
        mph: round(mph),
        typicalMph: round(typical),
        pctFaster: Math.round((mph / typical - 1) * 100),
        peakBuses: Math.round(busesAt(day)),
        typicalPeakBuses: Math.round(median(same.map(busesAt))),
      },
    ];
  });

  const metraTrips = {};
  const metraDays = days.filter((d) => d.metra);
  for (const d of metraDays) {
    for (const r of d.metra.trips) {
      metraTrips[r.route] ??= {};
      metraTrips[r.route][d.date] = r.n;
    }
  }

  return {
    bus: {
      days: busDays.map((d) => d.date),
      routes: ranked('bus', busNames, 1000, 20),
      systemMph: round(
        sumSpeed(
          workBus.flatMap((d) => d.bus.speed),
          (r) => r.h >= 6 && r.h < 20,
        ),
      ),
      byHour,
      heatmap,
      daily: dailyBus,
      onRoadWorkday: onRoad(busDays, 'bus', isWorkday),
      onRoadWeekend: onRoad(busDays, 'bus', (date) => dow(date) >= 5),
      holidays,
    },
    train: {
      days: trainDays.map((d) => d.date),
      lines: ranked('train', TRAIN_NAMES, 200, 20),
      onRoadWorkday: onRoad(trainDays, 'train', isWorkday),
    },
    metra: { days: metraDays.map((d) => d.date), tripsByLineDay: metraTrips },
  };
}

async function main() {
  const { DuckDBInstance } = require('@duckdb/node-api');
  const busNames = require('../../src/bus/routes').names;
  const stations = require('../../src/train/data/trainStations.json');
  Fs.mkdirSync(Path.join(CACHE, 'parquet'), { recursive: true });
  Fs.mkdirSync(Path.join(CACHE, 'days'), { recursive: true });

  const pointer = JSON.parse(await fetchBytes('positions/index.json'));
  const manifest = JSON.parse(await fetchBytes(pointer.path));
  const connection = await (await DuckDBInstance.create(':memory:')).connect();
  const rows = async (sql) => {
    const reader = await connection.runAndReadAll(sql);
    const names = reader.columnNames();
    return reader
      .getRows()
      .map((row) =>
        Object.fromEntries(row.map((v, i) => [names[i], typeof v === 'bigint' ? Number(v) : v])),
      );
  };

  const days = [];
  const excluded = [];
  const list = manifest.days
    .filter((d) => d.date.startsWith(`${YEAR}-`))
    .sort((a, b) => a.date.localeCompare(b.date));
  for (const day of list) {
    const out = { date: day.date };
    for (const feed of ['bus', 'train', 'metra']) {
      const minutes = gapMinutes(manifest.known_gaps, feed, day.date);
      if (minutes >= MAX_GAP_MINUTES) {
        excluded.push({ date: day.date, feed, gapMinutes: Math.round(minutes) });
        continue;
      }
      const file = day.files[feed];
      const cache = Path.join(CACHE, 'days', `v${REDUCE_VERSION}-${feed}-${file.sha256}.json`);
      if (!Fs.existsSync(cache)) {
        const local = await cachedFile(file, feed, day.date);
        const off = offsetMs(day.date);
        const reduce = { bus: reduceBus, train: reduceTrain, metra: reduceMetra }[feed];
        Fs.writeFileSync(cache, JSON.stringify(await reduce(rows, local, off, stations)));
        console.log(`reduced ${day.date} ${feed}`);
      }
      out[feed] = JSON.parse(Fs.readFileSync(cache, 'utf8'));
    }
    days.push(out);
  }

  const result = {
    schema_version: 1,
    year: YEAR,
    generated_at: Date.now(),
    manifest: pointer.path,
    from: list[0]?.date ?? null,
    to: list.at(-1)?.date ?? null,
    excluded,
    ...summarize(days, busNames),
  };
  Fs.mkdirSync(Path.dirname(OUT), { recursive: true });
  Fs.writeFileSync(OUT, `${JSON.stringify(result)}\n`);
  console.log(`wrote ${OUT}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { gapMinutes, offsetMs };
