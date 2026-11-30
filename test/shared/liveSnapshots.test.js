const test = require('node:test');
const assert = require('node:assert/strict');
const Path = require('node:path');
const Os = require('node:os');
const Fs = require('node:fs');

const tmpDb = Path.join(Os.tmpdir(), `live-test-${process.pid}-${Date.now()}.sqlite`);
process.env.HISTORY_DB_PATH = tmpDb;
const { getDb } = require('../../src/shared/history');
const { recordTrainObservations, recordBusObservations } = require('../../src/shared/observations');
const {
  latestTrains,
  getLatestTrainPositions,
  latestBuses,
  nextSnapshot,
} = require('../../src/shared/liveSnapshots');

test.after(() => {
  getDb().close();
  for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) Fs.rmSync(f, { force: true });
});

const NOW = Date.parse('2026-11-30T09:00:00-06:00');
const train = (line, rn, extra = {}) => ({
  line,
  rn,
  destination: 'Howard',
  trDr: '1',
  nextStation: 'Belmont',
  approaching: false,
  lat: 41.94,
  lon: -87.65,
  heading: 90,
  predictedAt: NOW - 20_000,
  ...extra,
});

test('latest train snapshot is the newest multi-line poll, shaped like the API', () => {
  getDb().exec("DELETE FROM observations WHERE kind = 'train'");
  recordTrainObservations([train('red', '801'), train('blue', '101')], NOW - 30_000);
  recordTrainObservations(
    [
      train('red', '802', { approaching: true }),
      train('p', '501'),
      train('p', '502', { approx: true, lat: 42.0, lon: -87.7 }),
    ],
    NOW - 15_000,
  );
  // A single-line write after it (an old-style video poll) isn't a snapshot.
  recordTrainObservations([train('p', '509')], NOW - 14_000);

  const { trains, snapshotTs } = latestTrains(null, { now: NOW });
  assert.equal(snapshotTs, NOW - 15_000);
  assert.deepEqual(trains.map((t) => t.rn).sort(), ['501', '802']);
  const t = trains.find((x) => x.rn === '802');
  assert.deepEqual(t, {
    line: 'red',
    rn: '802',
    destination: 'Howard',
    trDr: '1',
    nextStation: 'Belmont',
    approaching: true,
    lat: 41.94,
    lon: -87.65,
    heading: 90,
    predictedAt: NOW - 20_000,
  });

  const withApprox = latestTrains(['p'], { includeApprox: true, now: NOW }).trains;
  assert.deepEqual(withApprox.map((x) => x.rn).sort(), ['501', '502']);
  const approx = withApprox.find((x) => x.rn === '502');
  assert.equal(approx.approx, true);
  assert.equal(approx.recoveredFrom, 'Belmont');

  assert.deepEqual(
    getLatestTrainPositions(['red'], { now: NOW }).map((x) => x.rn),
    ['802'],
  );
});

test('a stale snapshot throws instead of passing for live', () => {
  assert.throws(() => latestTrains(null, { now: NOW + 5 * 60_000 }), /observe-trains/);
  assert.throws(() => latestBuses(['22'], { now: NOW }), /observe-buses/);
});

test('latest bus snapshot for a route', () => {
  const tm = new Date(NOW - 40_000);
  const bus = (vid, route) => ({
    vid,
    route,
    pid: 1,
    lat: 41.9,
    lon: -87.6,
    pdist: 100,
    heading: 0,
    destination: 'X',
    tmstmp: tm,
  });
  recordBusObservations([bus('1', '22'), bus('2', '49')], NOW - 30_000);
  const { vehicles, snapshotTs } = latestBuses(['22'], { now: NOW });
  assert.equal(snapshotTs, NOW - 30_000);
  assert.deepEqual(
    vehicles.map((v) => [v.vid, v.pid, v.tmstmp.getTime()]),
    [['1', '1', tm.getTime()]],
  );
});

test('nextSnapshot waits for a snapshot newer than the last one', async () => {
  const waits = [];
  const seq = [{ snapshotTs: 10 }, { snapshotTs: 10 }, { snapshotTs: 25 }];
  const snap = await nextSnapshot(() => seq.shift(), 10, {
    waitMs: 15_000,
    retryMs: 3000,
    wait: async (ms) => waits.push(ms),
  });
  assert.equal(snap.snapshotTs, 25);
  assert.deepEqual(waits, [15_000, 3000, 3000]);

  const none = await nextSnapshot(() => ({ snapshotTs: 10 }), 10, {
    waitMs: 1,
    retries: 2,
    wait: async () => {},
  });
  assert.equal(none, null);
});
