#!/usr/bin/env node
// Re-derive station name, slug and lines on stored accessibility outages with the
// fixed matcher (src/shared/accessibility.js). The old one took the longest
// station name anywhere in the alert, so "Elevator at Damen" became Kimball.
// Previous values are kept in the history_repairs table.
//
// Usage:
//   node bin/backfill-accessibility-stations.js            # dry run, no writes
//   node bin/backfill-accessibility-stations.js --apply    # back up, then repair
//
// Idempotent. HISTORY_DB_PATH overrides the database.

require('../src/shared/env');

const Path = require('node:path');
const Database = require('better-sqlite3');

const {
  ctaStationCandidates,
  metraStationCandidates,
  parseStationAndUnit,
} = require('../src/shared/accessibility');
const { backupDb, ensureRepairLog, logRepair } = require('../src/shared/repair');

const DB_PATH =
  process.env.HISTORY_DB_PATH || Path.join(__dirname, '..', 'state', 'history.sqlite');
const REPAIR = 'accessibility-stations';

const sameLines = (a, b) =>
  a.split(',').filter(Boolean).sort().join() === b.split(',').filter(Boolean).sort().join();

function planStations(db) {
  const candidates = { cta: ctaStationCandidates(), metra: metraStationCandidates() };
  const rows = db
    .prepare(`
      SELECT source_id, agency, station_name, station_slug, lines, headline, description
      FROM accessibility_outages
      WHERE headline IS NOT NULL
      ORDER BY first_seen_ts, source_id
    `)
    .all();
  const out = [];
  for (const row of rows) {
    if (!candidates[row.agency]) continue;
    const found = parseStationAndUnit(
      row.agency,
      { headline: row.headline, description: row.description, routeLines: [] },
      candidates[row.agency],
    );
    const lines = found.stationLines.length ? found.stationLines.join(',') : row.lines || '';
    const next = { station_name: found.stationName, station_slug: found.stationSlug, lines };
    if (
      next.station_name === row.station_name &&
      next.station_slug === row.station_slug &&
      sameLines(next.lines, row.lines || '')
    ) {
      continue;
    }
    out.push({ row, next });
  }
  return out;
}

function repair(db, { apply, log = console.log, now = Date.now() }) {
  const changes = planStations(db);
  const show = (r) => `${r.station_name ?? '-'} [${r.lines || ''}] ${r.station_slug ?? '-'}`;
  for (const { row, next } of changes) {
    log(`${row.source_id} "${row.headline}": ${show(row)} → ${show(next)}`);
  }
  if (apply) {
    const update = db.prepare(`
      UPDATE accessibility_outages SET station_name = ?, station_slug = ?, lines = ?
      WHERE source_id = ?
    `);
    for (const { row, next } of changes) {
      logRepair(db, REPAIR, 'accessibility_outages', row.source_id, row, now);
      update.run(next.station_name, next.station_slug, next.lines, row.source_id);
    }
  }
  const summary = { cta: 0, metra: 0 };
  for (const { row } of changes) summary[row.agency]++;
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
  const run = db.transaction(() => repair(db, { apply }));
  const summary = apply ? run.immediate() : run();
  console.log(`changed rows: ${JSON.stringify(summary)}`);
  if (!apply) console.log('Nothing written. Re-run with --apply to make these changes.');
  db.close();
}

if (require.main === module) main();

module.exports = { repair, planStations };
