const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Os = require('node:os');
const Path = require('node:path');

const {
  meetsPostBar,
  detectServiceCuts,
  clockLabel,
  nearestStationName,
  buildServiceCutText,
} = require('../../src/train/serviceCuts');
const { activeServiceDates } = require('../../scripts/fetch-gtfs');

const H = 3600;
const dep = (tripId, directionId, startSec) => ({ tripId, directionId, startSec });

test('detectServiceCuts: needs >= 3 cancelled AND >= 30% of the window, per direction', () => {
  const departures = [
    ...Array.from({ length: 10 }, (_, i) => dep(`S${i}`, 0, 14 * H + i * 360)),
    ...Array.from({ length: 10 }, (_, i) => dep(`N${i}`, 1, 14 * H + i * 360)),
  ];
  // South: 4 of 10 → cut. North: 2 of 10 → not enough trips.
  const cuts = detectServiceCuts({
    departures,
    cancelledTripIds: new Set(['S1', 'S2', 'S5', 'S8', 'N0', 'N1', 'ELSEWHERE']),
  });
  assert.equal(cuts.length, 1);
  assert.deepEqual(
    { ...cuts[0], cancelledTripIds: cuts[0].cancelledTripIds.length },
    { directionId: 0, scheduled: 10, cancelled: 4, share: 0.4, cancelledTripIds: 4 },
  );
  // 3 of 12 is 25%: below the share floor.
  const many = Array.from({ length: 12 }, (_, i) => dep(`T${i}`, 0, 14 * H + i * 300));
  assert.equal(
    detectServiceCuts({ departures: many, cancelledTripIds: new Set(['T0', 'T1', 'T2']) }).length,
    0,
  );
  assert.deepEqual(detectServiceCuts({ departures: null, cancelledTripIds: new Set() }), []);
});

test('meetsPostBar: posts need >= 4 cancelled AND >= 40%', () => {
  assert.equal(meetsPostBar({ cancelled: 4, share: 0.4 }), true);
  assert.equal(meetsPostBar({ cancelled: 3, share: 0.5 }), false);
  assert.equal(meetsPostBar({ cancelled: 4, share: 4 / 11 }), false);
});

test('clockLabel reads the service-day clock', () => {
  assert.equal(clockLabel(14 * H + 45 * 60), '2:45 PM');
  assert.equal(clockLabel(12 * H), '12:00 PM');
  assert.equal(clockLabel(25 * H + 10 * 60), '1:10 AM');
  assert.equal(clockLabel(0), '12:00 AM');
});

test('nearestStationName only considers stations on the line', () => {
  const stations = [
    { name: 'Forest Park', lat: 41.874, lon: -87.817, lines: ['blue'] },
    { name: 'Harlem (Green)', lat: 41.886, lon: -87.803, lines: ['g'] },
  ];
  assert.equal(nearestStationName(stations, 'blue', { lat: 41.886, lon: -87.803 }), 'Forest Park');
  assert.equal(nearestStationName(stations, 'g', { lat: 41.874, lon: -87.817 }), 'Harlem (Green)');
  assert.equal(nearestStationName(stations, 'blue', null), null);
});

test('buildServiceCutText: bi-directional and loop lines', () => {
  const cut = { cancelled: 4, scheduled: 10 };
  assert.equal(
    buildServiceCutText({
      lineName: 'Blue',
      emoji: '🟦',
      towards: 'Forest Park',
      cut,
      fromSec: 14 * H + 45 * 60,
      toSec: 15 * H + 45 * 60,
    }),
    '🟦 Service cut ahead: CTA has cancelled 4 of the 10 Blue Line trains toward Forest Park scheduled to depart 2:45 PM–3:45 PM. Expect longer waits than usual.',
  );
  assert.match(
    buildServiceCutText({
      lineName: 'Pink',
      emoji: '🩷',
      towards: null,
      cut,
      fromSec: 0,
      toSec: H,
    }),
    /cancelled 4 of the 10 Pink Line trips scheduled/,
  );
});

test('activeServiceDates: weekday flags, date range, and calendar_dates overrides', () => {
  const calendars = [
    {
      service_id: 'WK',
      monday: '1',
      tuesday: '1',
      wednesday: '1',
      thursday: '1',
      friday: '1',
      saturday: '0',
      sunday: '0',
      start_date: '20261101',
      end_date: '20261231',
    },
    {
      service_id: 'SAT',
      monday: '0',
      tuesday: '0',
      wednesday: '0',
      thursday: '0',
      friday: '0',
      saturday: '1',
      sunday: '0',
      start_date: '20261101',
      end_date: '20261231',
    },
  ];
  const calendarDates = [
    { service_id: 'WK', date: '20261126', exception_type: '2' }, // Thanksgiving off
    { service_id: 'HOL', date: '20261126', exception_type: '1' }, // holiday service on
  ];
  const got = activeServiceDates({ calendars, calendarDates, fromYmd: '20261125', days: 4 });
  assert.deepEqual(got.sort(), [
    ['HOL', '20261126'],
    ['SAT', '20261128'],
    ['WK', '20261125'],
    ['WK', '20261127'],
  ]);
});

test('recordServiceCuts: opens, extends at peak, closes after going quiet, merges flicker', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'ctabot-servicecuts-'));
  process.env.HISTORY_DB_PATH = Path.join(dir, 'history.sqlite');
  const mods = ['../../src/shared/history', '../../src/shared/ctaRtStore'];
  for (const m of mods) delete require.cache[require.resolve(m)];
  const history = require('../../src/shared/history');
  const {
    recordServiceCuts,
    openServiceCut,
    markServiceCutPosted,
    SERVICE_CUT_CLOSE_MS,
  } = require('../../src/shared/ctaRtStore');
  try {
    const NOW = Date.parse('2026-12-04T14:00:00-06:00');
    const cut = (cancelled, scheduled, ids, text) => ({
      line: 'blue',
      directionId: 0,
      towards: 'Forest Park',
      cancelled,
      scheduled,
      share: cancelled / scheduled,
      cancelledTripIds: ids,
      text,
    });
    const base = { kind: 'train', serviceDate: '20261204' };
    assert.equal(
      recordServiceCuts({ ...base, cuts: [cut(3, 10, ['a', 'b', 'c'], 'first')], now: NOW }).length,
      1,
    );
    // Worse two minutes later: same episode, peak + text updated, trips unioned.
    assert.equal(
      recordServiceCuts({
        ...base,
        cuts: [cut(5, 10, ['b', 'c', 'd', 'e', 'f'], 'worse')],
        now: NOW + 120000,
      }).length,
      0,
    );
    // Milder: peak text stays.
    recordServiceCuts({ ...base, cuts: [cut(3, 9, ['d', 'e', 'f'], 'milder')], now: NOW + 240000 });
    let row = history.getDb().prepare('SELECT * FROM service_cuts').get();
    assert.equal(row.peak_cancelled, 5);
    assert.equal(row.text, 'worse');
    assert.equal(JSON.parse(row.cancelled_trip_ids).length, 6);
    assert.equal(row.closed_ts, null);
    const key = { kind: 'train', line: 'blue', directionId: 0, serviceDate: '20261204' };
    assert.equal(openServiceCut(key).id, row.id);
    assert.equal(openServiceCut({ ...key, directionId: 1 }), undefined);
    markServiceCutPosted(row.id, 'at://cut');
    assert.equal(openServiceCut(key).posted, 1);
    // Quiet long enough: closed at its last sighting; a new cut reopens.
    recordServiceCuts({ ...base, cuts: [], now: NOW + 240000 + SERVICE_CUT_CLOSE_MS + 1 });
    row = history.getDb().prepare('SELECT * FROM service_cuts').get();
    assert.equal(row.closed_ts, NOW + 240000);
    // Back over the threshold with a trip already in the episode: same episode.
    const flicker = NOW + 240000 + SERVICE_CUT_CLOSE_MS + 120000;
    assert.equal(
      recordServiceCuts({ ...base, cuts: [cut(3, 10, ['e', 'f', 'g'], 'flicker')], now: flicker })
        .length,
      0,
    );
    row = history.getDb().prepare('SELECT * FROM service_cuts').get();
    assert.equal(row.closed_ts, null);
    assert.equal(row.last_ts, flicker);
    assert.equal(JSON.parse(row.cancelled_trip_ids).length, 7);
    recordServiceCuts({ ...base, cuts: [], now: flicker + SERVICE_CUT_CLOSE_MS + 1 });
    // No trips in common: a new episode.
    const reopened = recordServiceCuts({
      ...base,
      cuts: [cut(3, 10, ['x', 'y', 'z'], 'again')],
      now: NOW + 3600000,
    });
    assert.equal(reopened.length, 1);
    assert.equal(history.getDb().prepare('SELECT COUNT(*) FROM service_cuts').pluck().get(), 2);
    // Shared trips on another service date don't merge.
    const nextDay = recordServiceCuts({
      ...base,
      serviceDate: '20261205',
      cuts: [cut(3, 10, ['x', 'y', 'z'], 'tomorrow')],
      now: NOW + 86400000,
    });
    assert.equal(nextDay.length, 1);
  } finally {
    history.getDb().close();
    delete process.env.HISTORY_DB_PATH;
    for (const m of mods) delete require.cache[require.resolve(m)];
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: open service cuts and episodes opened in 24h', () => {
  const Database = require('better-sqlite3');
  const { collectDbMetrics } = require('../../src/shared/metrics');
  const NOW = Date.parse('2026-12-04T14:00:00-06:00');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE service_cuts (id INTEGER PRIMARY KEY, kind TEXT, line TEXT, opened_ts INTEGER,
    closed_ts INTEGER, posted INTEGER DEFAULT 0)`);
  const ins = db.prepare(
    'INSERT INTO service_cuts (kind, line, opened_ts, closed_ts) VALUES (?, ?, ?, ?)',
  );
  ins.run('train', 'blue', NOW - 60000, null);
  ins.run('train', 'blue', NOW - 3 * H * 1000, NOW - 2 * H * 1000);
  ins.run('train', 'red', NOW - 2 * 86400 * 1000, NOW - 2 * 86400 * 1000);
  const points = collectDbMetrics(db, { now: NOW });
  const get = (name, labels) =>
    points.find(
      (p) =>
        p.name === `cta_${name}` && Object.entries(labels).every(([k, v]) => p.labels[k] === v),
    )?.value;
  assert.equal(get('service_cuts_open', { kind: 'train' }), 1);
  assert.equal(get('service_cuts_opened_24h', { kind: 'train', line: 'blue', name: 'Blue' }), 2);
  assert.equal(get('service_cuts_posted_24h', { kind: 'train', line: 'blue' }), 0);
  assert.equal(get('service_cuts_opened_24h', { kind: 'train', line: 'red' }), undefined);
});
