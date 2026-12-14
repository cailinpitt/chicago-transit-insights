const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Os = require('node:os');
const Path = require('node:path');

const { gtfsDayStartMs, trainDelaySamples } = require('../../src/shared/trainDelays');

const DATE = '20261214';
const BASE = gtfsDayStartMs(DATE);
const at = (sec) => BASE + sec * 1000;
const H = 3600;

// A Brown Line round trip: Kimball (K) out to the Loop and back to Kimball.
const STOPS = {
  T1: {
    byStop: new Map([
      ['K', [8 * H, 9 * H + 30 * 60]],
      ['A', [8 * H + 600]],
      ['L', [8 * H + 45 * 60]],
    ]),
    firstSec: 8 * H,
    lastSec: 9 * H + 30 * 60,
    lastStopId: 'K',
  },
};
const tu = (tripId, next, final, stopUpdates = 5) => ({
  kind: 'train',
  route: 'brn',
  tripId,
  startDate: DATE,
  directionId: 1,
  nextStop: next,
  finalStop: final,
  stopUpdates,
});
const veh = (tripId, vehicleId) => ({ kind: 'train', tripId, vehicleId });

test('gtfsDayStartMs is midnight Chicago on a normal day', () => {
  assert.equal(new Date(BASE).toISOString(), '2026-12-14T06:00:00.000Z');
});

test('trainDelaySamples: next-stop delay and last-stop forecast for running trains only', () => {
  const samples = trainDelaySamples({
    tripUpdates: [
      tu(
        'T1',
        { stopId: 'A', timeMs: at(8 * H + 600 + 240) },
        { stopId: 'K', timeMs: at(9 * H + 30 * 60 + 300) },
      ),
      tu('T2', { stopId: 'A', timeMs: at(8 * H) }, null),
      tu('UNKNOWN', { stopId: 'A', timeMs: at(8 * H) }, null),
    ],
    vehicles: [veh('T1', '401'), veh('UNKNOWN', '402')],
    stopTimes: (id) => STOPS[id] ?? null,
  });
  assert.deepEqual(samples, [
    {
      serviceDate: DATE,
      tripId: 'T1',
      route: 'brn',
      directionId: 1,
      run: '401',
      startSec: 8 * H,
      endSec: 9 * H + 30 * 60,
      delaySec: 240,
      finalDelaySec: 300,
      stopsLeft: 5,
    },
  ]);
});

test('trainDelaySamples: a stop called twice matches the nearer call; non-final last stop gives no final', () => {
  const [s] = trainDelaySamples({
    // Next stop is Kimball on the way back, 2 min early; the feed's horizon
    // ends at the Loop, not the trip's last stop.
    tripUpdates: [
      tu('T1', { stopId: 'K', timeMs: at(9 * H + 28 * 60) }, { stopId: 'L', timeMs: at(9 * H) }),
    ],
    vehicles: [veh('T1', '401')],
    stopTimes: (id) => STOPS[id],
  });
  assert.equal(s.delaySec, -120);
  assert.equal(s.finalDelaySec, null);
});

test('trainDelaySamples: far early means a wrong trip tag, so no sample', () => {
  const samples = trainDelaySamples({
    tripUpdates: [tu('T1', { stopId: 'A', timeMs: at(8 * H + 600 - 15 * 60) }, null)],
    vehicles: [veh('T1', '401')],
    stopTimes: (id) => STOPS[id],
  });
  assert.deepEqual(samples, []);
});

test('recordTrainDelays + summarizeTrainDelays: running median, finished on-time share', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'ctabot-traindelays-'));
  process.env.HISTORY_DB_PATH = Path.join(dir, 'history.sqlite');
  const mods = ['../../src/shared/history', '../../src/shared/trainDelays'];
  for (const m of mods) delete require.cache[require.resolve(m)];
  const history = require('../../src/shared/history');
  const td = require('../../src/shared/trainDelays');
  try {
    const NOW = at(10 * H);
    const sample = (tripId, delaySec, finalDelaySec, stopsLeft) => ({
      serviceDate: DATE,
      tripId,
      route: 'blue',
      directionId: 0,
      run: '101',
      startSec: 8 * H,
      endSec: 9 * H,
      delaySec,
      finalDelaySec,
      stopsLeft,
    });
    // Finished trips (last seen 20 min ago): on time, 9 min late, 2 min early,
    // and one whose forecast was taken too far out to count.
    const old = NOW - 20 * 60 * 1000;
    td.recordTrainDelays([sample('F1', 60, 120, 2)], old - 60000);
    td.recordTrainDelays([sample('F1', 200, 180, 1)], old);
    td.recordTrainDelays([sample('F2', 500, 540, 1)], old);
    td.recordTrainDelays([sample('F3', -100, -120, 2)], old);
    td.recordTrainDelays([sample('F4', 0, 0, 9)], old);
    // Running now.
    td.recordTrainDelays([sample('R1', 120, null, 10), sample('R2', 360, null, 10)], NOW);

    const row = history
      .getDb()
      .prepare("SELECT * FROM cta_train_delays WHERE trip_id = 'F1'")
      .get();
    assert.equal(row.samples, 2);
    assert.equal(row.sum_delay_sec, 260);
    assert.equal(row.max_delay_sec, 200);
    assert.equal(row.first_delay_sec, 60);
    assert.equal(row.final_delay_sec, 180);
    assert.equal(row.final_stops_left, 1);

    const [blue] = td.summarizeTrainDelays({ serviceDate: DATE, now: NOW });
    assert.deepEqual(blue, {
      line: 'blue',
      running: 2,
      runningMedianDelaySec: 240,
      finished: 3,
      onTimeShare: 1 / 3,
      finishedMedianDelaySec: 180,
    });
  } finally {
    history.getDb().close();
    delete process.env.HISTORY_DB_PATH;
    for (const m of mods) delete require.cache[require.resolve(m)];
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});
