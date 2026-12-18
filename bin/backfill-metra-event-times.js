#!/usr/bin/env node
// Repair Metra history written by the pre-fix detectors. Three faults:
//
//   - wrong service date: a prediction was compared with another day's run, so a
//     train reads ~24h late (or a cancellation is filed under the day before);
//   - DST: scheduled times were midnight + seconds instead of noon − 12h, so
//     everything on 2026-11-01 is an hour early (delays read +60 min, and "not
//     seen" fired before trains were due);
//   - repeats: the same train and service day recorded on several hourly runs,
//     and "not seen" rows for trains that then ran late.
//
// Events that shouldn't exist are retracted (source gets a '-retracted' suffix,
// which no export or recap selects), never deleted. Every changed row's previous
// values are kept in the history_repairs table.
//
// Usage:
//   node bin/backfill-metra-event-times.js                  # dry run, no writes
//   node bin/backfill-metra-event-times.js --apply          # back up, then repair
//
// Idempotent. HISTORY_DB_PATH overrides the database.

require('../src/shared/env');

const Path = require('node:path');
const Database = require('better-sqlite3');

const { addDays, chicagoMidnightMs, serviceDayStartMs, tripKey } = require('../src/metra/schedule');
const { DELAY_THRESHOLD_SEC } = require('../src/metra/delays');
const { formatTimeCT } = require('../src/shared/format');
const { backupDb, ensureRepairLog, logRepair, wasRepaired } = require('../src/shared/repair');

const DB_PATH =
  process.env.HISTORY_DB_PATH || Path.join(__dirname, '..', 'state', 'history.sqlite');

const REPAIR = 'metra-event-times';
const TIME_BASE = 'noon-12h';
const HOUR_MS = 60 * 60 * 1000;
const DAY_SEC = 24 * 60 * 60;
const GRACE_MS = 15 * 60 * 1000; // matches bin/metra/cancellations.js
// Past DST change days with data. Later ones are handled by the fixed code.
const DST_DATES = ['20261101'];

function parse(json) {
  try {
    return json ? JSON.parse(json) : null;
  } catch (_e) {
    return null;
  }
}

// Whole days the recorded service date is behind the run the event was about.
function daysBehind(row, ev) {
  if (row.source === 'delay') {
    return Math.abs(ev.delaySec) > DAY_SEC / 2 ? Math.round(ev.delaySec / DAY_SEC) : 0;
  }
  // A cancellation flagged hours ahead was matched to the previous day's run.
  if (row.source === 'cancellation' && ev.scheduledDepTs != null) {
    return row.ts - ev.scheduledDepTs > 12 * HOUR_MS ? 1 : 0;
  }
  return 0;
}

const runKey = (ev) => `${ev.serviceDate}|${tripKey(ev.tripId)}`;

// Work out every change to the Metra rows of disruption_events. Pure reads.
function planEvents(db) {
  const rows = db
    .prepare(`
      SELECT id, ts, line, source, evidence FROM disruption_events
      WHERE kind = 'metra' AND source IN
        ('delay', 'delay-retracted', 'cancellation', 'cancellation-inferred')
      ORDER BY ts, id
    `)
    .all();

  const items = [];
  const ran = new Set(); // runs with a delay reading, so the train did operate
  // Cancellations recorded on the date they stayed filed under.
  const filedRight = new Map();
  for (const row of rows) {
    const before = parse(row.evidence);
    if (!before?.tripId || !before.serviceDate) continue;
    if (row.source === 'delay-retracted') {
      ran.add(runKey(before));
      continue;
    }
    const item = { row, before, after: { ...before }, retract: null, moved: false };
    items.push(item);

    if (before.timeBase === TIME_BASE) {
      if (row.source === 'cancellation') filedRight.set(runKey(before), item);
      continue;
    }
    const days = daysBehind(row, before);
    if (row.source === 'cancellation') {
      // Still on the wire long after the run it was already recorded for: a
      // repeat, not the next day's cancellation.
      const earlier = filedRight.get(runKey(before));
      if (days && earlier) {
        item.retract = `repeat of #${earlier.row.id}`;
        continue;
      }
      if (!days) filedRight.set(runKey(before), item);
    }
    const serviceDate = addDays(before.serviceDate, days);
    const shiftMs = serviceDayStartMs(serviceDate) - chicagoMidnightMs(before.serviceDate);
    if (shiftMs === 0) continue;
    item.moved = true;
    item.after.serviceDate = serviceDate;
    item.after.timeBase = TIME_BASE;
    if (before.scheduledDepTs != null) {
      item.after.scheduledDepTs = before.scheduledDepTs + shiftMs;
      item.after.scheduledDepLabel = formatTimeCT(new Date(item.after.scheduledDepTs));
    }
    if (row.source === 'delay') {
      item.after.delaySec = before.delaySec - shiftMs / 1000;
      item.after.delayMin = Math.round(item.after.delaySec / 60);
      if (item.after.delaySec < DELAY_THRESHOLD_SEC) {
        item.retract = `not late: ${item.after.delayMin} min against the right schedule`;
      }
    }
  }

  for (const item of items) {
    if (item.row.source === 'delay') ran.add(runKey(item.after));
  }

  // "Not seen" that was premature (DST) or that the train later disproved.
  for (const item of items) {
    if (item.row.source !== 'cancellation-inferred') continue;
    const dep = item.after.scheduledDepTs;
    if (DST_DATES.includes(item.after.serviceDate) && dep != null && item.row.ts < dep + GRACE_MS) {
      item.retract = 'flagged before the train was due (DST)';
    } else if (ran.has(runKey(item.after))) {
      item.retract = 'the train ran (it has a delay reading)';
    }
  }

  // One delay and one cancellation per train per service day. Keep a row that
  // was right to begin with over a moved one, then Metra's own flag, then the
  // earliest.
  const groups = new Map();
  for (const item of items) {
    if (item.retract) continue;
    const kind = item.row.source === 'delay' ? 'delay' : 'cancel';
    const key = `${kind}|${runKey(item.after)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const rank = (i) => (i.moved ? 2 : 0) + (i.row.source === 'cancellation-inferred' ? 1 : 0);
  for (const group of groups.values()) {
    group.sort((a, b) => rank(a) - rank(b) || a.row.ts - b.row.ts || a.row.id - b.row.id);
    for (const item of group.slice(1)) item.retract = `repeat of #${group[0].row.id}`;
  }

  return items.filter((i) => i.moved || i.retract);
}

// Single-train alert deadlines stored on alert_posts for the DST day.
function planAlerts(db) {
  const out = [];
  const columns = ['cancel_dep_ts', 'cancel_arr_ts', 'delay_deadline_ts'];
  for (const date of DST_DATES) {
    const from = chicagoMidnightMs(date) + 3 * HOUR_MS;
    const to = chicagoMidnightMs(date) + 26 * HOUR_MS;
    const shift = serviceDayStartMs(date) - chicagoMidnightMs(date);
    const rows = db
      .prepare(`
        SELECT alert_id, ${columns.join(', ')} FROM alert_posts
        WHERE kind = 'metra' AND (${columns.map((c) => `(${c} >= ? AND ${c} < ?)`).join(' OR ')})
      `)
      .all(...columns.flatMap(() => [from, to]));
    for (const row of rows) {
      if (wasRepaired(db, REPAIR, 'alert_posts', row.alert_id)) continue;
      const set = {};
      // The departure decides which day a cancellation's pair belongs to.
      if (row.cancel_dep_ts >= from && row.cancel_dep_ts < to) {
        set.cancel_dep_ts = row.cancel_dep_ts + shift;
        if (row.cancel_arr_ts != null) set.cancel_arr_ts = row.cancel_arr_ts + shift;
      }
      if (row.delay_deadline_ts >= from && row.delay_deadline_ts < to) {
        set.delay_deadline_ts = row.delay_deadline_ts + shift;
      }
      if (Object.keys(set).length) out.push({ row, set });
    }
  }
  return out;
}

const iso = (ms) => (ms == null ? '-' : new Date(ms).toISOString());

function describe({ row, before, after, retract, moved }) {
  const parts = [`#${row.id} ${row.source} ${before.tripId}`];
  if (moved) {
    parts.push(`date ${before.serviceDate}→${after.serviceDate}`);
    parts.push(`dep ${iso(before.scheduledDepTs)}→${iso(after.scheduledDepTs)}`);
    if (row.source === 'delay') parts.push(`delay ${before.delayMin}→${after.delayMin} min`);
  } else parts.push(`date ${before.serviceDate}`);
  if (retract) parts.push(`RETRACT (${retract})`);
  return parts.join(' | ');
}

function repair(db, { apply, log = console.log, now = Date.now() }) {
  const events = planEvents(db);
  const alerts = planAlerts(db);
  for (const e of events) log(describe(e));
  for (const { row, set } of alerts) {
    const changes = Object.entries(set).map(([c, v]) => `${c} ${iso(row[c])}→${iso(v)}`);
    log(`alert ${row.alert_id} | ${changes.join(' | ')}`);
  }

  const summary = { moved: 0, retracted: {}, alerts: alerts.length };
  for (const e of events) {
    if (!e.retract) summary.moved++;
    else {
      const k = `${e.row.source}: ${e.retract.replace(/ of #\d+|:.*$/g, '')}`;
      summary.retracted[k] = (summary.retracted[k] || 0) + 1;
    }
  }
  if (!apply) return summary;

  const update = db.prepare('UPDATE disruption_events SET source = ?, evidence = ? WHERE id = ?');
  for (const e of events) {
    logRepair(
      db,
      REPAIR,
      'disruption_events',
      e.row.id,
      {
        source: e.row.source,
        evidence: e.before,
      },
      now,
    );
    update.run(
      e.retract ? `${e.row.source}-retracted` : e.row.source,
      JSON.stringify(e.moved ? e.after : e.before),
      e.row.id,
    );
  }
  for (const { row, set } of alerts) {
    logRepair(db, REPAIR, 'alert_posts', row.alert_id, row, now);
    const cols = Object.keys(set);
    db.prepare(
      `UPDATE alert_posts SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE alert_id = ?`,
    ).run(...cols.map((c) => set[c]), row.alert_id);
  }
  return summary;
}

function main(argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply');
  const db = new Database(DB_PATH, { readonly: !apply, fileMustExist: true });
  db.pragma('busy_timeout = 30000');
  console.log(`${apply ? 'APPLYING to' : 'DRY RUN (no writes) on'} ${DB_PATH}`);
  if (apply) {
    console.log(`backup: ${backupDb(db, DB_PATH, REPAIR)}`);
    ensureRepairLog(db);
  }
  // One write transaction, so live crons can't slip rows in between plan and write.
  const run = db.transaction(() => repair(db, { apply }));
  const summary = apply ? run.immediate() : run();
  console.log(JSON.stringify(summary, null, 2));
  if (!apply) console.log('Nothing written. Re-run with --apply to make these changes.');
  db.close();
}

if (require.main === module) main();

module.exports = { repair, planEvents, planAlerts };
