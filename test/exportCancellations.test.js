const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Os = require('node:os');
const Path = require('node:path');

const {
  CTA_RT_DATA_START_TS,
  coverageFor,
  serviceDayStartMs,
  buildCancellationsPayload,
} = require('../bin/export-cancellations');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

test('serviceDayStartMs is 3 AM Chicago', () => {
  assert.equal(serviceDayStartMs('20261205'), Date.parse('2026-12-05T03:00:00-06:00'));
});

test('coverageFor measures polls against the observed part of the day', () => {
  const day = '20261205';
  const start = serviceDayStartMs(day);
  // A full past day polled every 30s.
  assert.equal(coverageFor(day, 2880, start + 2 * DAY), 1);
  // Half the polls.
  assert.equal(coverageFor(day, 1440, start + 2 * DAY), 0.5);
  // Today, 6 hours in, fully polled.
  assert.equal(coverageFor(day, 720, start + 6 * HOUR), 1);
  // The first day (tracking began 14:26 CST on Dec 4) is partial.
  const first = '20261204';
  const polls = (serviceDayStartMs(first) + DAY - CTA_RT_DATA_START_TS) / 30000;
  const cov = coverageFor(first, polls, serviceDayStartMs(first) + 2 * DAY);
  assert.ok(cov > 0.5 && cov < 0.6, `first-day coverage ${cov}`);
  // Never above 1, null before the day starts.
  assert.equal(coverageFor(day, 99999, start + 2 * DAY), 1);
  assert.equal(coverageFor(day, 0, start - HOUR), null);
});

test('buildCancellationsPayload: per day, per line/route, full train line names', () => {
  const now = Date.parse('2026-12-06T12:00:00-06:00');
  const payload = buildCancellationsPayload({
    now,
    inputs: {
      cancellations: [
        { serviceDate: '20261205', kind: 'train', route: 'blue', hour: 13, n: 2 },
        { serviceDate: '20261205', kind: 'train', route: 'blue', hour: 14, n: 1 },
        { serviceDate: '20261205', kind: 'train', route: 'brn', hour: null, n: 1 },
        { serviceDate: '20261205', kind: 'bus', route: '95', hour: 7, n: 4 },
        { serviceDate: '20261101', kind: 'bus', route: '95', hour: 7, n: 9 }, // before the window
      ],
      scheduled: [
        { serviceDate: '20261205', kind: 'train', route: 'blue', scheduled: 300 },
        { serviceDate: '20261205', kind: 'train', route: 'red', scheduled: 320 },
        { serviceDate: '20261205', kind: 'bus', route: '95', scheduled: 180 },
      ],
      coverage: [{ serviceDate: '20261205', polls: 1440 }],
    },
  });
  assert.equal(payload.schema_version, 1);
  assert.equal(payload.data_start_ts, CTA_RT_DATA_START_TS);
  assert.deepEqual(
    payload.days.map((d) => d.date),
    ['2026-12-05'],
  );
  const [day] = payload.days;
  assert.equal(day.coverage, 0.5);
  assert.deepEqual(day.train.blue, { cancelled: 3, scheduled: 300, by_hour: { 13: 2, 14: 1 } });
  assert.deepEqual(day.train.red, { cancelled: 0, scheduled: 320 });
  assert.deepEqual(day.train.brown, { cancelled: 1, scheduled: null });
  assert.deepEqual(day.bus['95'], { cancelled: 4, scheduled: 180, by_hour: { 7: 4 } });
});

test('snapshotDenominators + export read real tables (temp DB)', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'ctabot-exportcx-'));
  process.env.HISTORY_DB_PATH = Path.join(dir, 'history.sqlite');
  const mods = ['../src/shared/history', '../src/shared/ctaRtStore', '../bin/export-cancellations'];
  for (const m of mods) delete require.cache[require.resolve(m)];
  const history = require('../src/shared/history');
  const store = require('../src/shared/ctaRtStore');
  const exp = require('../bin/export-cancellations');
  try {
    const now = Date.parse('2026-12-05T15:00:00-06:00');
    exp.snapshotDenominators(now, {
      counts: (date) =>
        date === '20261205'
          ? [
              { mode: 'rail', route: 'Brn', scheduled: 180 },
              { mode: 'bus', route: '95', scheduled: 175 },
            ]
          : null,
    });
    // Confirmed Brown cancellation (two sightings) + one seen once (not counted).
    const tu = (tripId) => ({
      kind: 'train',
      route: 'brn',
      tripId,
      startDate: '20261205',
      scheduleRelationship: 'CANCELED',
    });
    const resolveTrip = () => ({ directionId: 0, startSec: 14 * 3600, endSec: 15 * 3600 });
    store.recordCtaRtPoll({ now: now - 60000, tripUpdates: [tu('A'), tu('B')] }, { resolveTrip });
    store.recordCtaRtPoll({ now: now - 30000, tripUpdates: [tu('A')] }, { resolveTrip });
    store.updateDailyCoverage();
    const day = exp.buildCancellationsPayload({ now }).days.find((d) => d.date === '2026-12-05');
    assert.deepEqual(day.train.brown, { cancelled: 1, scheduled: 180, by_hour: { 14: 1 } });
    assert.deepEqual(day.bus['95'], { cancelled: 0, scheduled: 175 });
    assert.equal(
      history
        .getDb()
        .prepare("SELECT polls FROM cta_rt_daily_coverage WHERE service_date = '20261205'")
        .pluck()
        .get(),
      2,
    );
  } finally {
    history.getDb().close();
    delete process.env.HISTORY_DB_PATH;
    for (const m of mods) delete require.cache[require.resolve(m)];
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});
