const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Os = require('node:os');
const Path = require('node:path');

process.env.HISTORY_DB_PATH = Path.join(
  Fs.mkdtempSync(Path.join(Os.tmpdir(), 'metra-repair-')),
  'history.sqlite',
);
const history = require('../../src/shared/history');
const { backupDb, ensureRepairLog } = require('../../src/shared/repair');
const times = require('../../bin/backfill-metra-event-times');
const stations = require('../../bin/backfill-accessibility-stations');

const at = (iso) => Date.parse(iso);
const quiet = { log: () => {} };

function add(source, tripId, serviceDate, ts, extra) {
  history.recordDisruption(
    { kind: 'metra', line: 'me', source, evidence: { tripId, serviceDate, ...extra } },
    ts,
  );
}

const rows = () =>
  history
    .getDb()
    .prepare('SELECT source, evidence FROM disruption_events ORDER BY id')
    .all()
    .map((r) => ({ source: r.source, ...JSON.parse(r.evidence) }));

test('Metra repair: wrong date, DST and repeats; dry run writes nothing; idempotent', () => {
  const db = history.getDb();
  // Old-code scheduled times on the DST day are an hour early (CDT midnight).
  const early = at('2026-11-01T08:00:00-05:00');
  // 0: exactly 24h "late" → on time, so retracted.
  add('delay', 'ME_A1_V1_A', '20260926', at('2026-09-27T09:00:00-05:00'), {
    scheduledDepTs: at('2026-09-26T08:00:00-05:00'),
    delaySec: 24 * 3600,
    delayMin: 1440,
  });
  // 1: 24h + 20 min → a real 20 min delay on the next day.
  add('delay', 'ME_A2_V1_A', '20260926', at('2026-09-27T09:00:00-05:00'), {
    scheduledDepTs: at('2026-09-26T08:00:00-05:00'),
    delaySec: 24 * 3600 + 1200,
    delayMin: 1460,
  });
  // 2: a repeat of 1 recorded an hour later.
  add('delay', 'ME_A2_V1_B', '20260926', at('2026-09-27T10:00:00-05:00'), {
    scheduledDepTs: at('2026-09-26T08:00:00-05:00'),
    delaySec: 24 * 3600 + 1200,
    delayMin: 1460,
  });
  // 3: "not seen" before the train was due; 4: its DST delay is +60 of nothing.
  add('cancellation-inferred', 'ME_A3_V1_A', '20261101', at('2026-11-01T07:14:00-06:00'), {
    scheduledDepTs: early,
  });
  add('delay', 'ME_A3_V1_A', '20261101', at('2026-11-01T09:14:00-06:00'), {
    scheduledDepTs: early,
    delaySec: 3660,
    delayMin: 61,
  });
  // 5: a real 20 min delay on the DST day.
  add('delay', 'ME_A4_V1_A', '20261101', at('2026-11-01T09:14:00-06:00'), {
    scheduledDepTs: early,
    delaySec: 4800,
    delayMin: 80,
  });
  // 6: "not seen", then seen running late.
  add('cancellation-inferred', 'ME_A5_V1_A', '20261208', at('2026-12-08T08:14:00-06:00'), {
    scheduledDepTs: at('2026-12-08T08:00:00-06:00'),
  });
  add('delay', 'ME_A5_V1_A', '20261208', at('2026-12-08T09:14:00-06:00'), {
    scheduledDepTs: at('2026-12-08T08:00:00-06:00'),
    delaySec: 1800,
    delayMin: 30,
  });
  history.recordAlertSeen({ alertId: 'd1', kind: 'metra', routes: 'me', headline: 'late' }, early);
  history.recordDelay({ alertId: 'd1', deadlineTs: early, delayMin: 20, trainNo: '1' });

  const original = rows();
  const planned = times.repair(db, { apply: false, ...quiet });
  assert.equal(planned.alerts, 1);
  assert.deepEqual(rows(), original);

  ensureRepairLog(db);
  times.repair(db, { apply: true, ...quiet });
  const after = rows();
  assert.deepEqual(
    after.map((r) => r.source),
    [
      'delay-retracted',
      'delay',
      'delay-retracted',
      'cancellation-inferred-retracted',
      'delay-retracted',
      'delay',
      'cancellation-inferred-retracted',
      'delay',
    ],
  );
  assert.equal(after[1].serviceDate, '20260927');
  assert.equal(after[1].delayMin, 20);
  assert.equal(after[1].scheduledDepTs, at('2026-09-27T08:00:00-05:00'));
  assert.equal(after[5].delayMin, 20);
  assert.equal(after[5].scheduledDepTs, at('2026-11-01T08:00:00-06:00'));
  assert.equal(history.getAlertPost('d1').delay_deadline_ts, at('2026-11-01T08:00:00-06:00'));

  const again = times.repair(db, { apply: true, ...quiet });
  assert.deepEqual(again, { moved: 0, retracted: {}, alerts: 0 });
  assert.deepEqual(rows(), after);
});

test('station repair fixes a misattributed outage once, after a backup', () => {
  const db = history.getDb();
  history.upsertAccessibilityOutages([
    {
      sourceId: 'cta-1',
      agency: 'cta',
      stationName: 'Kimball',
      stationSlug: 'kimball',
      lines: ['brn'],
      unitType: 'elevator',
      headline: 'Elevator at Damen Temporarily Out-of-Service',
      description: 'The Kimball-bound platform elevator at Damen (Brown Line) is out of service.',
    },
  ]);
  const backup = backupDb(db, process.env.HISTORY_DB_PATH, 'test');
  assert.ok(Fs.existsSync(backup));

  ensureRepairLog(db);
  assert.deepEqual(stations.repair(db, { apply: true, ...quiet }), { cta: 1, metra: 0 });
  const [row] = history.getAccessibilityOutages(0);
  assert.equal(row.stationName, 'Damen');
  assert.equal(row.stationSlug, 'damen-brown');
  assert.deepEqual(stations.repair(db, { apply: true, ...quiet }), { cta: 0, metra: 0 });
});
