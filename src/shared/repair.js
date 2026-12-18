// Shared plumbing for one-off history repairs: a pre-write backup, and a log of
// each changed row's previous values.

// Consistent online copy of the whole database, next to it.
function backupDb(db, dbPath, label, now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const out = `${dbPath}.before-${label}-${stamp}`;
  db.prepare('VACUUM INTO ?').run(out);
  return out;
}

function ensureRepairLog(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS history_repairs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      repair TEXT NOT NULL,
      table_name TEXT NOT NULL,
      row_key TEXT NOT NULL,
      before TEXT NOT NULL
    )
  `);
}

function logRepair(db, repair, table, key, before, now = Date.now()) {
  db.prepare(
    'INSERT INTO history_repairs (ts, repair, table_name, row_key, before) VALUES (?, ?, ?, ?, ?)',
  ).run(now, repair, table, String(key), JSON.stringify(before));
}

function wasRepaired(db, repair, table, key) {
  const has = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'history_repairs'")
    .get();
  if (!has) return false;
  return !!db
    .prepare('SELECT 1 FROM history_repairs WHERE repair = ? AND table_name = ? AND row_key = ?')
    .get(repair, table, String(key));
}

module.exports = { backupDb, ensureRepairLog, logRepair, wasRepaired };
