const test = require('node:test');
const assert = require('node:assert/strict');

const { segmentProjections, railDeviationMin } = require('../../src/shared/gtfs');
const { trainScheduleDeviationMin } = require('../../src/train/adherence');

// A north–south out-and-back round trip on one track (a loop line's single
// GTFS trip): north leg 12:00→12:20, back south 12:30→12:50.
const H = 3600;
const near = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ≉ ${expected}`);
const out = [
  { lat: 41.9, lon: -87.65, schedSec: 12 * H },
  { lat: 42.0, lon: -87.65, schedSec: 12 * H + 20 * 60 },
];
const roundTrip = [
  ...out,
  { lat: 42.0, lon: -87.6499, schedSec: 12 * H + 30 * 60 },
  { lat: 41.9, lon: -87.6499, schedSec: 12 * H + 50 * 60 },
];
const mid = { lat: 41.95, lon: -87.65 };

test('segmentProjections reports distance, interpolated schedule, and bearing', () => {
  const [p] = segmentProjections(out, mid.lat, mid.lon);
  assert.ok(p.distFt < 1);
  near(p.schedSec, 12 * H + 10 * 60);
  assert.ok(p.bearing < 1 || p.bearing > 359);
});

test('railDeviationMin: heading picks the leg of a round trip', () => {
  // Northbound train at the midpoint at 12:14 → 4 min late on the north leg.
  near(railDeviationMin(roundTrip, { ...mid, heading: 0 }, 12 * H + 14 * 60), 4);
  // Southbound at the same spot at 12:38 → 2 min early on the south leg
  // (scheduled 12:40), even though the north leg's 12:10 is also nearby.
  near(railDeviationMin(roundTrip, { ...mid, heading: 180 }, 12 * H + 38 * 60), -2);
  // No heading: nearest scheduled time across both legs.
  near(railDeviationMin(roundTrip, mid, 12 * H + 38 * 60), -2);
});

test('railDeviationMin: off the line or implausible → null', () => {
  assert.equal(railDeviationMin(out, { lat: 41.95, lon: -87.6, heading: 0 }, 12 * H), null);
  assert.equal(railDeviationMin(out, { ...mid, heading: 0 }, 14 * H), null);
  assert.equal(railDeviationMin(null, { ...mid, heading: 0 }, 12 * H), null);
});

test('trainScheduleDeviationMin joins the run to its trip, else null', () => {
  const now = Date.parse('2026-12-04T12:14:00-06:00');
  const train = { line: 'brn', rn: '401', ...mid, heading: 0 };
  const deps = { getTrip: () => ({ tripId: 'T' }), getStops: () => roundTrip };
  near(trainScheduleDeviationMin(train, now, deps), 4);
  assert.equal(trainScheduleDeviationMin(train, now, { ...deps, getTrip: () => null }), null);
  assert.equal(trainScheduleDeviationMin({ ...train, rn: null }, now, deps), null);
});

test('trainScheduleDeviationMin: far early reads as a wrong trip tag → null', () => {
  const train = { line: 'brn', rn: '401', ...mid, heading: 0 };
  const deps = { getTrip: () => ({ tripId: 'T' }), getStops: () => roundTrip };
  // Mid-way north is scheduled 12:10: at 11:58 that's 12 min early.
  assert.equal(
    trainScheduleDeviationMin(train, Date.parse('2026-12-04T11:58:00-06:00'), deps),
    null,
  );
  near(trainScheduleDeviationMin(train, Date.parse('2026-12-04T12:02:00-06:00'), deps), -8);
});
