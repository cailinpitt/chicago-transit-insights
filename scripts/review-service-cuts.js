#!/usr/bin/env node
// Review record-only service-cut episodes (src/train/serviceCuts.js) before
// they're allowed to post: for each episode, did the cancelled trips stay
// cancelled (none revoked), and did any other detector see the gap riders
// would feel? Read-only.
//
//   node scripts/review-service-cuts.js [--days=7] [--json]

require('../src/shared/env');
const argv = require('minimist')(process.argv.slice(2));
const Database = require('better-sqlite3');
const Path = require('node:path');

const DB_PATH =
  process.env.HISTORY_DB_PATH || Path.join(__dirname, '..', 'state', 'history.sqlite');
// Corroborating events may land a little before the cut opens (pulse can see
// the hole as cancellations accumulate) and up to an hour after it closes
// (the last cancelled departure's gap travels down the line).
const BEFORE_MS = 15 * 60 * 1000;
const AFTER_MS = 60 * 60 * 1000;

function reviewServiceCuts(db, { since, now = Date.now() }) {
  const has = (t) =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
  const count = (table, sql, ...args) =>
    has(table)
      ? db
          .prepare(sql)
          .pluck()
          .get(...args)
      : null;
  return db
    .prepare('SELECT * FROM service_cuts WHERE opened_ts >= ? ORDER BY opened_ts')
    .all(since)
    .map((e) => {
      const from = e.opened_ts - BEFORE_MS;
      const to = (e.closed_ts ?? now) + AFTER_MS;
      const trips = JSON.parse(e.cancelled_trip_ids);
      const revoked = trips.filter((id) =>
        db
          .prepare(
            'SELECT 1 FROM cta_trip_cancellations WHERE service_date = ? AND trip_id = ? AND revoked_ts IS NOT NULL',
          )
          .get(e.service_date, id),
      ).length;
      const evidence = {
        gaps: count(
          'gap_events',
          "SELECT COUNT(*) FROM gap_events WHERE kind = 'train' AND route = ? AND ts BETWEEN ? AND ?",
          e.line,
          from,
          to,
        ),
        ghosts: count(
          'ghost_events',
          "SELECT COUNT(*) FROM ghost_events WHERE kind = 'train' AND route = ? AND ts BETWEEN ? AND ?",
          e.line,
          from,
          to,
        ),
        pulse: count(
          'disruption_events',
          `SELECT COUNT(*) FROM disruption_events WHERE kind = 'train' AND line = ?
           AND source IN ('observed', 'observed-held', 'observed-thin') AND ts BETWEEN ? AND ?`,
          e.line,
          from,
          to,
        ),
        nearMisses: count(
          'meta_signals',
          "SELECT COUNT(*) FROM meta_signals WHERE kind = 'train' AND line = ? AND ts BETWEEN ? AND ?",
          e.line,
          from,
          to,
        ),
      };
      return {
        id: e.id,
        line: e.line,
        towards: e.towards,
        opened: new Date(e.opened_ts).toISOString(),
        minutesOpen: Math.round(((e.closed_ts ?? now) - e.opened_ts) / 60000),
        peak: `${e.peak_cancelled}/${e.peak_scheduled}`,
        cancelledTrips: trips.length,
        revoked,
        corroborated: Object.values(evidence).some((n) => n > 0),
        evidence,
        text: e.text,
      };
    });
}

function main() {
  const now = Date.now();
  const days = Number(argv.days) || 7;
  const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  const rows = reviewServiceCuts(db, { since: now - days * 86400000, now });
  if (argv.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  for (const r of rows) {
    const ev = Object.entries(r.evidence)
      .filter(([, n]) => n)
      .map(([k, n]) => `${k}=${n}`)
      .join(' ');
    console.log(
      `#${r.id} ${r.opened} ${r.line}${r.towards ? ` → ${r.towards}` : ''} peak ${r.peak}, open ${r.minutesOpen} min, ` +
        `revoked ${r.revoked}/${r.cancelledTrips} | ${r.corroborated ? `corroborated (${ev})` : 'NOT corroborated'}`,
    );
  }
  const n = rows.length;
  const corroborated = rows.filter((r) => r.corroborated).length;
  const trips = rows.reduce((a, r) => a + r.cancelledTrips, 0);
  const revoked = rows.reduce((a, r) => a + r.revoked, 0);
  console.log(
    `\n${n} episode(s) in ${days} day(s): ${corroborated} corroborated by another detector, ` +
      `${revoked}/${trips} cancelled trips later seen running.`,
  );
}

module.exports = { reviewServiceCuts };

if (require.main === module) main();
