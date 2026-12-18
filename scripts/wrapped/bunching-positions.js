#!/usr/bin/env node
// "This fall": a census of every bus and train bunch in the public position
// archive, using the live detectors' own rules, counting each bunch once.
//
//   node scripts/wrapped/bunching-positions.js [--cache DIR] [--out FILE] [--year 2026]
//
// Unlike the bot's posts (capped per route per day), this looks at every poll.
// Buses: src/bus/bunching.js (800 ft along the route, same pattern), plus the
// bot's parked-bus and terminal gates. Trains: src/train/bunching.js (2,000 ft
// along the line, same direction, terminal zones and heading check). Cross-route
// pileups are not included.
//
// Only current positions count (MAX_FIX_AGE_MS: the feed's own timestamp at
// most 45 s old for buses, 90 s for trains, whose timestamps refresh less
// often). The live detectors allow older fixes; here that would let a vehicle
// that stopped reporting look like it stayed put. Days whose train positions
// carry no timestamp (before Nov 1, 2026) can't be checked and are left out.
//
// One bunch = vehicles the detector has together, on the same route and
// direction, for at least MIN_TOGETHER_MS (buses 10 minutes, trains 5):
//  - Seen together: missed polls up to SEGMENT_GAP_MS (90 s) count as together.
//  - A split that re-forms within REFORM_MS (10 minutes) is the same bunch.
//  - Its length is the time seen together, first to last sighting of each
//    stretch, added up. Time apart is not counted, so for buses two 4-minute
//    pieces are 8 minutes and don't count, while two 6-minute pieces are 12 and
//    count once.
// Clusters that share a vehicle are one bunch. A vehicle joining grows it, and
// two bunches that come to share a vehicle merge.
//
// Writes chicago-transit-alerts/scripts/wrapped/bunching-positions-<year>.json.
// Needs CTA_BUS_KEY (pattern geometry is fetched once and cached).

const Fs = require('node:fs');
const Path = require('node:path');
const Os = require('node:os');
const Crypto = require('node:crypto');
const { gapMinutes } = require('./positions-stats');
const {
  detectAllBunching,
  findParkedBusVids,
  terminalReason,
  PARKED_WINDOW_MS,
} = require('../../src/bus/bunching');
const { detectAllTrainBunching } = require('../../src/train/bunching');

const BASE = 'https://data.chicagotransitalerts.app/';
// Bump when the per-day reduction changes, to invalidate cached segments.
const REDUCE_VERSION = 3;
const MAX_GAP_MINUTES = 60;
// Oldest position, by the feed's timestamp, that still counts as current.
const MAX_FIX_AGE_MS = {
  bus: Number(process.env.WRAPPED_BUS_FIX_AGE_MS || 45_000),
  train: Number(process.env.WRAPPED_TRAIN_FIX_AGE_MS || 90_000),
};
// The archive stamped positions an hour early for a few hours after the
// Nov 1, 2026 clock change.
const CLOCK_BUG = [Date.UTC(2026, 10, 1, 7), Date.UTC(2026, 10, 1, 14)];
// A bunch that breaks up and re-forms within this is the same bunch.
const REFORM_MS = 10 * 60 * 1000;
// Least time seen together for a bunch to count.
const MIN_TOGETHER_MS = { bus: 10 * 60 * 1000, train: 5 * 60 * 1000 };
// "Stayed together longest" follows one pair of vehicles, allowing only brief
// separations, so a stream of different buses through a slow spot isn't one.
const PAIR_GAP_MS = 5 * 60 * 1000;
// Other values reported, to show how much the total depends on each choice.
const SENSITIVITY_MIN = [5, 10, 15];
// Polls are ~30 s apart; a run of identical clusters is stored as one segment.
const SEGMENT_GAP_MS = 90 * 1000;
const POLL_MS = 30 * 1000;
// A route needs this many observed vehicle-hours to be ranked per service hour.
const MIN_RATE_HOURS = { bus: 1000, train: 200 };

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};

/** Age of a position at its poll, or null when the feed gave no timestamp. */
function fixAgeMs(ts, vehicleTs) {
  if (vehicleTs == null) return null;
  const age = ts - Number(vehicleTs);
  const skewed = ts >= CLOCK_BUG[0] && ts < CLOCK_BUG[1] && age >= 3600_000;
  return skewed ? age - 3600_000 : age;
}

function isCurrent(ts, vehicleTs, mode) {
  const age = fixAgeMs(ts, vehicleTs);
  return age != null && age <= MAX_FIX_AGE_MS[mode];
}

/**
 * Turn poll-by-poll clusters into stored segments. `add` takes the clusters of
 * one poll; identical membership on consecutive polls extends a segment.
 */
function segmenter(gapMs = SEGMENT_GAP_MS) {
  const open = new Map();
  const done = [];
  return {
    add(ts, c) {
      const vids = c.vids.map(String).sort();
      const key = `${c.route}|${c.dir}|${vids.join(',')}`;
      let s = open.get(key);
      if (s && ts - s.end <= gapMs) {
        s.end = ts;
        if (c.spanFt < s.spanFt) Object.assign(s, { spanFt: c.spanFt, near: c.near });
        return;
      }
      if (s) done.push(s);
      s = { start: ts, end: ts, route: c.route, dir: c.dir, vids, spanFt: c.spanFt, near: c.near };
      open.set(key, s);
    },
    finish: () => [...done, ...open.values()].sort((a, b) => a.start - b.start),
  };
}

/** Join segments into bunches. See the header for the rule. */
function buildEpisodes(segments, reformMs = REFORM_MS) {
  const open = new Map();
  const all = new Set();
  for (const s of [...segments].sort((a, b) => a.start - b.start)) {
    const key = `${s.route}|${s.dir}`;
    let list = open.get(key) ?? [];
    list = list.filter((e) => s.start - e.end <= reformMs);
    const hits = list.filter((e) => s.vids.some((v) => e.vids.has(v)));
    let e = hits[0];
    if (!e) {
      e = { route: s.route, dir: s.dir, start: s.start, end: s.end, vids: new Set(), max: 0 };
      e.spans = [];
      list.push(e);
      all.add(e);
    }
    for (const other of hits.slice(1)) {
      if (other.start < e.start) e.start = other.start;
      e.end = Math.max(e.end, other.end);
      for (const v of other.vids) e.vids.add(v);
      e.spans.push(...other.spans);
      if (other.max > e.max) Object.assign(e, { max: other.max, peak: other.peak });
      list.splice(list.indexOf(other), 1);
      all.delete(other);
    }
    e.end = Math.max(e.end, s.end);
    e.spans.push([s.start, s.end]);
    for (const v of s.vids) e.vids.add(v);
    if (s.vids.length > e.max) Object.assign(e, { max: s.vids.length, peak: s });
    open.set(key, list);
  }
  return [...all]
    .map(({ spans, ...e }) => ({ ...e, together: togetherMs(spans) }))
    .sort((a, b) => a.start - b.start);
}

/** Bunches that lasted long enough to count. */
function countBunches(segments, minMs, reformMs = REFORM_MS) {
  return buildEpisodes(segments, reformMs).filter((e) => e.together >= minMs);
}

/** Time covered by the spans a bunch was observed in, not counting breaks. */
function togetherMs(spans) {
  let total = 0;
  let cover = -Infinity;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (start - cover > SEGMENT_GAP_MS) total += end - start;
    else total += Math.max(0, end - cover);
    cover = Math.max(cover, end);
  }
  return total;
}

/** Stretches during which one pair of vehicles stayed bunched, longest first. */
function longestPairs(segments, gapMs = PAIR_GAP_MS, n = 10) {
  const open = new Map();
  const done = [];
  for (const s of [...segments].sort((a, b) => a.start - b.start)) {
    for (let i = 0; i < s.vids.length; i++) {
      for (let j = i + 1; j < s.vids.length; j++) {
        const key = `${s.route}|${s.dir}|${s.vids[i]}|${s.vids[j]}`;
        let run = open.get(key);
        if (run && s.start - run.end > gapMs) {
          done.push(run);
          run = null;
        }
        if (run) run.end = Math.max(run.end, s.end);
        else {
          const numbers = [s.vids[i], s.vids[j]];
          open.set(key, { route: s.route, start: s.start, end: s.end, near: s.near, numbers });
        }
      }
    }
  }
  const seen = new Set();
  return [...done, ...open.values()]
    .sort((a, b) => b.end - b.start - (a.end - a.start))
    .filter((r) => {
      // One entry per group of vehicles that ran together.
      const fresh = !r.numbers.some((v) => seen.has(`${r.route}|${r.start}|${v}`));
      for (const v of r.numbers) seen.add(`${r.route}|${r.start}|${v}`);
      return fresh;
    })
    .slice(0, n)
    .map(({ start, end, ...r }) => ({
      ...r,
      ts: start,
      minutes: Math.round((end - start) / 60_000),
    }));
}

async function fetchBytes(path) {
  const res = await fetch(BASE + path);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function cachedFile(cache, file, feed, date) {
  const dest = Path.join(cache, 'parquet', `${feed}-${date}.${file.sha256}.parquet`);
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

// CTA pattern geometry by pid. A pattern CTA no longer serves is stored as null
// and rebuilt from the day's own positions (length = furthest reported pdist).
async function loadPatterns(cache, pids) {
  require('../../src/shared/env');
  const { getPattern } = require('../../src/bus/api');
  const dir = Path.join(cache, 'patterns');
  Fs.mkdirSync(dir, { recursive: true });
  const out = new Map();
  for (const pid of pids) {
    const file = Path.join(dir, `${pid}.json`);
    if (!Fs.existsSync(file)) {
      let pattern = null;
      try {
        pattern = await getPattern(pid);
      } catch (e) {
        if (!/No pattern returned|No data found/i.test(e.message)) throw e;
      }
      Fs.writeFileSync(file, JSON.stringify(pattern));
    }
    out.set(pid, JSON.parse(Fs.readFileSync(file, 'utf8')));
  }
  return out;
}

function nearestStop(pattern, pdist) {
  let best = null;
  for (const p of pattern.points) {
    if (p.type !== 'S' || !p.stopName) continue;
    if (!best || Math.abs(p.pdist - pdist) < Math.abs(best.pdist - pdist)) best = p;
  }
  return best;
}

const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

function byPoll(list) {
  const polls = new Map();
  for (const r of list) {
    if (!polls.has(r[0])) polls.set(r[0], []);
    polls.get(r[0]).push(r);
  }
  return polls;
}

async function reduceBus(query, file, cache) {
  const src = `read_parquet(${sqlStr(file)})`;
  const list = await query(`SELECT ts, route, pid, vehicle_id, lat, lon, pdist,
      vehicle_ts FROM ${src}
    WHERE pid IS NOT NULL AND pdist IS NOT NULL AND lat IS NOT NULL ORDER BY ts`);
  const maxd = new Map(
    (await query(`SELECT pid, max(pdist) FROM ${src} WHERE pid IS NOT NULL GROUP BY pid`)).map(
      ([pid, d]) => [pid, Number(d)],
    ),
  );
  const patterns = await loadPatterns(cache, [...maxd.keys()]);
  // A retired pattern (usually a past detour) takes its direction from current
  // patterns of the same route and headsign, and its length from the positions.
  const headsigns = await query(
    `SELECT DISTINCT route, destination, pid FROM ${src} WHERE pid IS NOT NULL`,
  );
  const directionOf = new Map();
  for (const [route, destination, pid] of headsigns) {
    const known = patterns.get(pid)?.direction;
    if (known) directionOf.set(`${route}|${destination}`, known);
  }
  const retired = new Map(
    headsigns
      .filter(([, , pid]) => !patterns.get(pid))
      .map(([route, destination, pid]) => [pid, directionOf.get(`${route}|${destination}`)]),
  );
  const patternFor = (pid) =>
    patterns.get(pid) ?? {
      direction: retired.get(pid) ?? `pid ${pid}`,
      lengthFt: maxd.get(pid),
      points: [],
    };

  const history = new Map(); // vid → [{ t, pdist }] over the parked window
  const seg = segmenter();
  const vehicleSlots = new Map(); // route → set of "vid|30s slot"
  for (const [rawTs, poll] of byPoll(list)) {
    const ts = Number(rawTs);
    const vehicles = new Map();
    for (const [, route, pid, vid, lat, lon, pdist, vts] of poll) {
      vehicles.set(vid, {
        vid,
        route,
        pid,
        lat,
        lon,
        pdist: Number(pdist),
        // Already checked for age here, so the detector sees it as fresh.
        tmstmp: ts,
        current: isCurrent(ts, vts, 'bus'),
      });
      if (!history.has(vid)) history.set(vid, []);
      const h = history.get(vid);
      h.push({ t: ts, vid, pdist: Number(pdist) });
      while (h[0].t < ts - PARKED_WINDOW_MS) h.shift();
      if (!vehicleSlots.has(route)) vehicleSlots.set(route, new Set());
      vehicleSlots.get(route).add(`${vid}|${Math.floor(ts / POLL_MS)}`);
    }
    const current = [...vehicles.values()].filter((v) => v.current);
    for (const b of detectAllBunching(current, ts)) {
      const rows = b.vehicles.flatMap((v) => history.get(v.vid));
      const parked = findParkedBusVids(rows);
      if (b.vehicles.filter((v) => !parked.has(v.vid)).length < 2) continue;
      const pattern = patternFor(b.pid);
      const mid = (b.vehicles[0].pdist + b.vehicles.at(-1).pdist) / 2;
      const stop = nearestStop(pattern, mid);
      if (terminalReason(b, pattern, stop)) continue;
      seg.add(ts, {
        route: b.route,
        dir: pattern.direction,
        vids: b.vehicles.map((v) => v.vid),
        spanFt: b.spanFt,
        near: stop?.stopName ?? null,
      });
    }
  }
  return {
    segments: seg.finish(),
    vehicleHours: Object.fromEntries(
      [...vehicleSlots].map(([r, s]) => [r, (s.size * POLL_MS) / 3600_000]),
    ),
  };
}

const bearing = (a, b) =>
  ((Math.atan2((b.lon - a.lon) * Math.cos((a.lat * Math.PI) / 180), b.lat - a.lat) * 180) /
    Math.PI +
    360) %
  360;

async function reduceTrain(query, file) {
  const trainLines = require('../../src/train/data/trainLines.json');
  // One poll per 30 s, real positions only, as the live detector reads them.
  const list = await query(`SELECT ts, route, direction, vehicle_id, lat, lon, heading,
      next_station, vehicle_ts FROM read_parquet(${sqlStr(file)})
    WHERE approx = 0 AND lat IS NOT NULL
      AND ts IN (SELECT min(ts) FROM read_parquet(${sqlStr(file)}) GROUP BY ts // 30000)
    ORDER BY ts`);
  const last = new Map(); // route|run → { lat, lon, heading }
  const seg = segmenter();
  const vehicleSlots = new Map();
  const timed = list.filter((r) => r[8] != null).length;
  for (const [rawTs, poll] of byPoll(list)) {
    const ts = Number(rawTs);
    const trains = new Map();
    for (const [, line, trDr, rn, lat, lon, heading, near, vts] of poll) {
      const key = `${line}|${rn}`;
      // Before Nov 2026 the archive has no heading; take it from the movement.
      const prev = last.get(key);
      let h = heading == null ? null : Number(heading);
      const moved = prev && Math.hypot(lat - prev.lat, lon - prev.lon) > 0.0003;
      if (h == null) h = moved ? bearing(prev, { lat, lon }) : (prev?.heading ?? null);
      if (!prev || moved) last.set(key, { lat, lon, heading: h });
      if (isCurrent(ts, vts, 'train')) {
        trains.set(key, { line, trDr, rn, lat, lon, heading: h, near });
      }
      if (!vehicleSlots.has(line)) vehicleSlots.set(line, new Set());
      vehicleSlots.get(line).add(`${rn}|${Math.floor(ts / POLL_MS)}`);
    }
    for (const b of detectAllTrainBunching([...trains.values()], trainLines)) {
      seg.add(ts, {
        route: b.line,
        dir: b.trDr,
        vids: b.trains.map((t) => t.rn),
        spanFt: Math.round(b.spanFt),
        near: b.trains[0].near,
      });
    }
  }
  return {
    timedShare: list.length ? timed / list.length : 0,
    segments: seg.finish(),
    vehicleHours: Object.fromEntries(
      [...vehicleSlots].map(([r, s]) => [r, (s.size * POLL_MS) / 3600_000]),
    ),
  };
}

const hourFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  hour: 'numeric',
  hourCycle: 'h23',
});
const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function summarize(mode, days) {
  const segments = days.flatMap((d) => d.segments);
  const all = buildEpisodes(segments);
  const episodes = all.filter((e) => e.together >= MIN_TOGETHER_MS[mode]);
  const hours = new Map();
  for (const d of days) {
    for (const [r, h] of Object.entries(d.vehicleHours)) hours.set(r, (hours.get(r) ?? 0) + h);
  }
  const routes = new Map();
  const byHour = Array(24).fill(0);
  const daily = Object.fromEntries(days.map((d) => [d.date, 0]));
  const bySize = {};
  for (const e of episodes) {
    routes.set(e.route, (routes.get(e.route) ?? 0) + 1);
    byHour[Number(hourFmt.format(e.start))] += 1;
    daily[dayFmt.format(e.start)] += 1;
    bySize[e.max] = (bySize[e.max] ?? 0) + 1;
  }
  const describe = (e) => ({
    route: e.route,
    ts: e.start,
    minutes: Math.round(e.together / 60_000),
    vehicles: e.max,
    vehiclesEver: e.vids.size,
    near: e.peak.near,
    withinFt: Math.round(e.peak.spanFt),
    numbers: e.peak.vids,
  });
  return {
    days: days.map((d) => d.date),
    bunches: episodes.length,
    droppedBrief: all.length - episodes.length,
    medianMinutes:
      Math.round(
        (episodes.map((e) => e.together).sort((a, b) => a - b)[episodes.length >> 1] ?? 0) / 6000,
      ) / 10,
    sensitivity: {
      minTogether: SENSITIVITY_MIN.map((minutes) => ({
        minutes,
        bunches: countBunches(segments, minutes * 60_000).length,
      })),
      reform: SENSITIVITY_MIN.map((minutes) => ({
        minutes,
        bunches: countBunches(segments, MIN_TOGETHER_MS[mode], minutes * 60_000).length,
      })),
    },
    routes: [...routes]
      .map(([route, n]) => {
        const h = hours.get(route) ?? 0;
        return {
          route,
          bunches: n,
          vehicleHours: Math.round(h),
          ...(h >= MIN_RATE_HOURS[mode] && { per100Hours: Math.round((n / h) * 1000) / 10 }),
        };
      })
      .sort((a, b) => b.bunches - a.bunches),
    byHour,
    daily,
    bySize,
    longest: longestPairs(segments),
    biggest: [...episodes]
      .sort((a, b) => b.max - a.max || b.together - a.together)
      .slice(0, 10)
      .map(describe),
  };
}

async function main() {
  const { DuckDBInstance } = require('@duckdb/node-api');
  const year = Number(arg('year', 2026));
  const cache = Path.resolve(
    arg('cache', process.env.WRAPPED_CACHE_DIR || Path.join(Os.tmpdir(), 'cta-wrapped-positions')),
  );
  const out = Path.resolve(
    arg(
      'out',
      Path.join(
        __dirname,
        `../../../chicago-transit-alerts/scripts/wrapped/bunching-positions-${year}.json`,
      ),
    ),
  );
  Fs.mkdirSync(Path.join(cache, 'parquet'), { recursive: true });
  Fs.mkdirSync(Path.join(cache, 'days'), { recursive: true });
  const pointer = JSON.parse(await fetchBytes('positions/index.json'));
  const manifest = JSON.parse(await fetchBytes(pointer.path));
  const connection = await (await DuckDBInstance.create(':memory:')).connect();
  const query = async (sql) => (await connection.runAndReadAll(sql)).getRows();

  const list = manifest.days
    .filter((d) => d.date.startsWith(`${year}-`))
    .sort((a, b) => a.date.localeCompare(b.date));
  const result = { schema_version: 1, year, generated_at: Date.now(), manifest: pointer.path };
  result.from = list[0]?.date ?? null;
  result.to = list.at(-1)?.date ?? null;
  result.reformMinutes = REFORM_MS / 60_000;
  result.minTogetherMinutes = {
    bus: MIN_TOGETHER_MS.bus / 60_000,
    train: MIN_TOGETHER_MS.train / 60_000,
  };
  for (const mode of ['bus', 'train']) {
    const days = [];
    const excluded = [];
    const untimed = [];
    for (const day of list) {
      if (gapMinutes(manifest.known_gaps, mode, day.date) >= MAX_GAP_MINUTES) {
        excluded.push(day.date);
        continue;
      }
      const file = day.files[mode];
      const saved = Path.join(
        cache,
        'days',
        `bunch${REDUCE_VERSION}-${mode}-${MAX_FIX_AGE_MS[mode]}-${file.sha256}.json`,
      );
      if (!Fs.existsSync(saved)) {
        const local = await cachedFile(cache, file, mode, day.date);
        const reduced =
          mode === 'bus' ? await reduceBus(query, local, cache) : await reduceTrain(query, local);
        Fs.writeFileSync(saved, JSON.stringify(reduced));
        console.log(`reduced ${day.date} ${mode}: ${reduced.segments.length} segments`);
      }
      const reduced = JSON.parse(Fs.readFileSync(saved));
      if (mode === 'train' && reduced.timedShare < 0.5) untimed.push(day.date);
      else days.push({ date: day.date, ...reduced });
    }
    result[mode] = {
      ...summarize(mode, days),
      maxFixAgeSeconds: MAX_FIX_AGE_MS[mode] / 1000,
      excludedDays: excluded,
      untimedDays: untimed,
    };
    console.log(
      `${mode}: ${result[mode].bunches} bunches on ${days.length} days`,
      result[mode].sensitivity,
    );
  }
  Fs.writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
  console.log(`wrote ${out}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  segmenter,
  buildEpisodes,
  countBunches,
  fixAgeMs,
  isCurrent,
  longestPairs,
  togetherMs,
  REFORM_MS,
  MIN_TOGETHER_MS,
  SEGMENT_GAP_MS,
};
