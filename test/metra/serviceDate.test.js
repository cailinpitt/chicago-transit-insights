const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Os = require('node:os');
const Path = require('node:path');

process.env.HISTORY_DB_PATH = Path.join(
  Fs.mkdtempSync(Path.join(Os.tmpdir(), 'metra-service-date-')),
  'history.sqlite',
);
const schedule = require('../../src/metra/schedule');
const { computeMaxDelays, significantDelays } = require('../../src/metra/delays');
const history = require('../../src/shared/history');
const {
  enrichEvent,
  scheduledArrivalResolver,
  unrecorded,
  disprovedInferred,
} = require('../../bin/metra/cancellations');

const HOUR = 60 * 60 * 1000;
const EVERY_DAY = { days: [1, 1, 1, 1, 1, 1, 1], start_date: '20260101', end_date: '20271231' };
const trip = (depSec, service = 'ALL') => ({
  route_id: 'ME',
  service_id: service,
  headsign: 'Millennium Station',
  direction_id: 1,
  stop_times: [
    { stop_id: 'A', arrival: depSec, departure: depSec },
    { stop_id: 'B', arrival: depSec + 1800, departure: depSec + 1800 },
  ],
});
const index = {
  calendar: { ALL: EVERY_DAY },
  calendarDates: [],
  stops: { A: { name: 'Origin' } },
  trips: {
    ME_ME100_V1_A: trip(8 * 3600),
    ME_ME200_V1_A: trip(23 * 3600 + 50 * 60),
  },
};
const chicago = (iso) => Date.parse(iso);

test('stop times count from noon minus 12h on both DST change days', () => {
  const dep = (date) => schedule.serviceDayStartMs(date) + 8 * HOUR;
  assert.equal(dep('20261101'), chicago('2026-11-01T08:00:00-06:00'));
  assert.equal(dep('20270314'), chicago('2027-03-14T08:00:00-05:00'));
  assert.equal(dep('20261031'), chicago('2026-10-31T08:00:00-05:00'));
});

test('a prediction is compared with the schedule of the day it is about', () => {
  // 20 minutes late, flagged while yesterday's run would also be a candidate.
  const predictedArr = chicago('2026-09-27T08:50:00-05:00') / 1000;
  const rows = [{ tripId: 'ME_ME100_V1_B', route: 'ME', stopId: 'B', predictedArr }];
  const [delay] = significantDelays(computeMaxDelays(rows, scheduledArrivalResolver(index)));
  assert.equal(delay.delayMin, 20);
  assert.equal(delay.serviceDate, '20260927');
});

test('start_date wins over proximity, and an after-midnight arrival keeps its service date', () => {
  const resolve = scheduledArrivalResolver(index);
  const row = { predictedArr: chicago('2026-09-27T00:30:00-05:00') / 1000 };
  assert.equal(resolve('ME_ME200_V1_B', 'B', row).serviceDate, '20260926');
  assert.equal(
    resolve('ME_ME200_V1_B', 'B', { ...row, startDate: '20260927' }).serviceDate,
    '20260927',
  );
});

test('a delay over 12 hours is rejected as a mismatched date', () => {
  const rows = [{ tripId: 't', route: 'ME', stopId: 'B', predictedArr: 24 * 3600 }];
  assert.deepEqual(
    computeMaxDelays(rows, () => 0),
    [],
  );
});

test('a cancellation flagged hours ahead belongs to that day, not the day before', () => {
  const event = enrichEvent(
    { tripId: 'ME_ME100_V1_B', route: 'ME' },
    index,
    chicago('2026-09-27T03:00:00-05:00'),
  );
  assert.equal(event.serviceDate, '20260927');
  assert.equal(event.scheduledDepMs, chicago('2026-09-27T08:00:00-05:00'));
});

test('an event is deduped against its own service date, even after midnight', () => {
  history.recordDisruption({
    kind: 'metra',
    line: 'ME',
    source: 'delay',
    evidence: { tripId: 'ME_ME200_V1_B', serviceDate: '20260926' },
  });
  const again = { tripId: 'ME_ME200_V1_A', serviceDate: '20260926' };
  const nextDay = { tripId: 'ME_ME200_V1_A', serviceDate: '20260927' };
  assert.deepEqual(unrecorded([again, nextDay], ['delay']), [nextDay]);
});

test('"not seen" is retracted once the train turns up, and leaves recaps', () => {
  const dep = chicago('2026-09-27T08:00:00-05:00');
  for (const tripId of ['ME_ME100_V1_A', 'ME_ME200_V1_A', 'ME_ME300_V1_A']) {
    history.recordDisruption(
      {
        kind: 'metra',
        line: 'ME',
        source: 'cancellation-inferred',
        evidence: { tripId, serviceDate: '20260927', scheduledDepTs: dep },
      },
      dep + HOUR,
    );
  }
  const rows = history.getMetraInferredCancellations(dep);
  const disproved = disprovedInferred({
    rows,
    delays: [{ tripId: 'ME_ME100_V1_B', serviceDate: '20260927' }],
    seenBetween: () => new Set(['ME_ME200_V1']),
  });
  assert.equal(disproved.length, 2);
  for (const r of disproved) history.retractMetraEvent(r.id);
  assert.equal(history.getMetraInferredCancellations(dep).length, 1);
  assert.equal(history.getMetraDisruptions(dep, dep + 2 * HOUR).length, 1);
});
