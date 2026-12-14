const test = require('node:test');
const assert = require('node:assert/strict');
const Fs = require('node:fs');
const Os = require('node:os');
const Path = require('node:path');
const { transit_realtime } = require('gtfs-realtime-bindings');

const { parseVehicle, parseTripUpdate, parseFeed, routeOf } = require('../../src/shared/ctaRt');
const { nonProtobufError } = require('../../src/shared/gtfsRt');
const {
  chicagoServiceDate,
  serviceSecondsOfDay,
  gtfsTimeToSec,
  trackerAgreement,
  cancelledActiveEquivalent,
} = require('../../src/shared/ctaRtStore');

const fixture = require('./fixtures/cta-rt-sample.json');
const decode = (b64) => transit_realtime.FeedMessage.decode(Buffer.from(b64, 'base64'));
// 2026-12-04 13:56 CST, when the fixture was captured.
const NOW = Date.parse('2026-12-04T13:56:00-06:00');

function loadStore() {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'ctabot-ctart-'));
  process.env.HISTORY_DB_PATH = Path.join(dir, 'history.sqlite');
  for (const m of ['../../src/shared/history', '../../src/shared/ctaRtStore'])
    delete require.cache[require.resolve(m)];
  const history = require('../../src/shared/history');
  const store = require('../../src/shared/ctaRtStore');
  return {
    db: history.getDb(),
    store,
    cleanup() {
      history.getDb().close();
      delete process.env.HISTORY_DB_PATH;
      for (const m of ['../../src/shared/history', '../../src/shared/ctaRtStore'])
        delete require.cache[require.resolve(m)];
      Fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('routeOf maps GTFS rail route ids to Train Tracker codes', () => {
  assert.deepEqual(routeOf('Brn'), { kind: 'train', route: 'brn' });
  assert.deepEqual(routeOf('G'), { kind: 'train', route: 'g' });
  assert.deepEqual(routeOf('J14'), { kind: 'bus', route: 'J14' });
  assert.deepEqual(routeOf(null), { kind: null, route: null });
});

test('parses real CTA vehicle positions: train run number and bus vid', () => {
  const { headerTs, items } = parseFeed(decode(fixture.vehiclePositionsB64), parseVehicle);
  assert.ok(headerTs > 0);
  const [train, bus] = items;
  assert.equal(train.kind, 'train');
  assert.equal(train.route, 'g');
  assert.equal(train.vehicleId, '007');
  assert.equal(train.tripId, '93282618863');
  assert.equal(train.directionId, 1);
  assert.equal(train.stopId, '30006');
  assert.equal(bus.kind, 'bus');
  assert.equal(bus.route, '63');
  assert.equal(bus.vehicleId, '8099');
  assert.equal(bus.directionId, null);
  assert.equal(bus.scheduleRelationship, 'SCHEDULED');
});

test('parses real CTA trip updates, including cancellations and detours', () => {
  const { items } = parseFeed(decode(fixture.tripUpdatesB64), parseTripUpdate);
  const [trainCx, busCx, detour, live] = items;

  assert.equal(trainCx.kind, 'train');
  assert.equal(trainCx.route, 'blue');
  assert.equal(trainCx.scheduleRelationship, 'CANCELED');
  assert.equal(trainCx.vehicleId, '116');
  assert.equal(trainCx.hasPredictions, false);

  // Only modified_trip.affected_trip_id identifies this bus cancellation.
  assert.equal(busCx.scheduleRelationship, 'CANCELED');
  assert.equal(busCx.feedTripId, null);
  assert.equal(busCx.tripId, '6820050355020');
  assert.equal(busCx.startDate, null);

  // Detoured trips ship a shortened trip_id; the static one is canonical.
  assert.equal(detour.feedTripId, '44368020');
  assert.equal(detour.tripId, '6820044368020');
  assert.equal(detour.scheduleRelationship, 'SCHEDULED');

  assert.equal(live.hasPredictions, true);
  // Next and last predicted stops (L on-time performance); none on a cancellation.
  assert.deepEqual(live.nextStop, { stopId: '30006', timeMs: 1796414174000 });
  assert.equal(live.finalStop.stopId != null && live.finalStop.timeMs > live.nextStop.timeMs, true);
  assert.equal(trainCx.nextStop, null);
});

test('nonProtobufError flags CTA XML error bodies served as HTTP 200', () => {
  const xml =
    '<?xml version="1.0"?><VehiclePositions><errCd>100</errCd><errNm>Required parameter \'key\' is missing.</errNm></VehiclePositions>';
  const res = { headers: { 'content-type': 'text/xml; charset=utf-8' }, data: Buffer.from(xml) };
  assert.match(nonProtobufError(res), /Required parameter 'key' is missing/);
  assert.equal(
    nonProtobufError({ headers: { 'content-type': 'application/x-protobuf' }, data: [] }),
    null,
  );
});

test('service date and seconds-of-day follow the 3 AM GTFS rollover', () => {
  assert.equal(chicagoServiceDate(NOW), '20261204');
  assert.equal(serviceSecondsOfDay(NOW), 13 * 3600 + 56 * 60);
  const oneAm = Date.parse('2026-12-05T01:00:00-06:00');
  assert.equal(chicagoServiceDate(oneAm), '20261204');
  assert.equal(serviceSecondsOfDay(oneAm), 25 * 3600);
  assert.equal(gtfsTimeToSec('25:15:00'), 25 * 3600 + 15 * 60);
  assert.equal(gtfsTimeToSec(null), null);
});

test('trackerAgreement compares vids and line:run ids', () => {
  const vehicles = [
    { kind: 'bus', vehicleId: '8099' },
    { kind: 'bus', vehicleId: '1220' },
    { kind: 'train', route: 'g', vehicleId: '007' },
  ];
  const tracker = { bus: new Set(['8099', '4000']), train: new Set(['g:007', 'red:804']) };
  assert.deepEqual(trackerAgreement(vehicles, tracker), {
    busTracker: 2,
    busMatched: 1,
    trainTracker: 2,
    trainMatched: 1,
  });
  assert.deepEqual(trackerAgreement(vehicles, null), {
    busTracker: null,
    busMatched: null,
    trainTracker: null,
    trainMatched: null,
  });
});

test('cancelledActiveEquivalent sums each trip’s share of the window', () => {
  const H = 3600;
  const cx = [
    { startSec: 13 * H + 30 * 60, endSec: 14 * H + 20 * 60 }, // half the 13:00 hour
    { startSec: 12 * H, endSec: 15 * H }, // the whole hour
    { startSec: 15 * H, endSec: 16 * H }, // outside
    { startSec: null, endSec: null }, // unresolved
  ];
  assert.equal(cancelledActiveEquivalent(cx, 13 * H, 14 * H), 1.5);
  assert.equal(cancelledActiveEquivalent(cx, 13 * H, 13 * H), 0);
});

test('recordCtaRtPoll: upsert, confirm on second sighting, revoke only on a running vehicle', () => {
  const { db, store, cleanup } = loadStore();
  try {
    const cx = (extra) => ({
      kind: 'train',
      route: 'blue',
      tripId: 'T1',
      startDate: '20261204',
      startTime: '12:36:00',
      directionId: 0,
      scheduleRelationship: 'CANCELED',
      vehicleId: '116',
      ...extra,
    });
    const busCx = {
      kind: 'bus',
      route: '15',
      tripId: 'B1',
      startDate: null,
      scheduleRelationship: 'CANCELED',
    };
    const resolveTrip = (id) =>
      id === 'B1'
        ? { directionId: 1, direction: 'South', startSec: 50000, endSec: 53000 }
        : { directionId: 0, direction: 'South', startSec: 45360, endSec: 48000 };

    store.recordCtaRtPoll({ now: NOW, feedTs: NOW, tripUpdates: [cx(), busCx] }, { resolveTrip });
    assert.equal(
      store.getCancellations({ kind: 'train', route: 'blue', serviceDate: '20261204' }).length,
      0,
      'one sighting is not confirmed',
    );

    // Second poll: also a live train on another trip, and a bus with only
    // predictions for B1 — neither revokes anything.
    store.recordCtaRtPoll(
      {
        now: NOW + 30000,
        tripUpdates: [
          cx(),
          busCx,
          {
            kind: 'bus',
            route: '15',
            tripId: 'B1',
            scheduleRelationship: 'SCHEDULED',
            hasPredictions: true,
          },
        ],
        vehicles: [
          { kind: 'train', route: 'blue', vehicleId: '200', tripId: 'T2', startDate: '20261204' },
        ],
        tracker: { bus: new Set(), train: new Set(['blue:200', 'blue:201']) },
      },
      { resolveTrip },
    );
    const [blue] = store.getCancellations({
      kind: 'train',
      route: 'blue',
      serviceDate: '20261204',
    });
    assert.equal(blue.seenCount, 2);
    assert.equal(blue.run, '116');
    assert.equal(blue.direction, 'South');
    assert.equal(blue.startSec, 45360);
    const [bus] = store.getCancellations({ kind: 'bus', route: '15', serviceDate: '20261204' });
    assert.equal(bus.endSec, 53000, 'missing startDate falls back to the Chicago service date');

    // A vehicle reports running T1: revoked, and no longer confirmed.
    const { revoked } = store.recordCtaRtPoll({
      now: NOW + 60000,
      vehicles: [
        { kind: 'train', route: 'blue', vehicleId: '116', tripId: 'T1', startDate: '20261204' },
      ],
    });
    assert.equal(revoked, 1);
    assert.equal(
      store.getCancellations({ kind: 'train', route: 'blue', serviceDate: '20261204' }).length,
      0,
    );
    assert.equal(
      store.getCancellations({
        kind: 'train',
        route: 'blue',
        serviceDate: '20261204',
        confirmedOnly: false,
      })[0].revokedTs,
      NOW + 60000,
    );

    const vt = db
      .prepare("SELECT * FROM cta_vehicle_trips WHERE kind = 'train' AND vehicle_id = '116'")
      .get();
    assert.equal(vt.trip_id, 'T1');

    const poll = db.prepare('SELECT * FROM cta_rt_polls WHERE ts = ?').get(NOW + 30000);
    assert.equal(poll.train_canceled, 1);
    assert.equal(poll.bus_canceled, 1);
    assert.equal(poll.train_tracker, 2);
    assert.equal(poll.train_matched, 1);
  } finally {
    cleanup();
  }
});

test('ctaRtMetrics reports feed health, agreement, and today’s cancellations', () => {
  const { db, store, cleanup } = loadStore();
  try {
    const { collectDbMetrics } = require('../../src/shared/metrics');
    const H = 3600;
    const resolveTrip = () => ({
      directionId: 0,
      direction: 'South',
      startSec: 13 * H + 30 * 60,
      endSec: 14 * H + 30 * 60,
    });
    const t = {
      kind: 'train',
      route: 'blue',
      tripId: 'T1',
      startDate: '20261204',
      scheduleRelationship: 'CANCELED',
    };
    const first = NOW - 60 * 60 * 1000; // first seen 12:56, scheduled 13:30 → 34 min lead
    store.recordCtaRtPoll({ now: first, tripUpdates: [t] }, { resolveTrip });
    store.recordCtaRtPoll(
      {
        now: NOW - 30000,
        tripUpdates: [t],
        vehicles: [{ kind: 'train', route: 'blue', vehicleId: '200', tripId: 'T2' }],
        tracker: { bus: null, train: new Set(['blue:200', 'blue:201']) },
      },
      { resolveTrip },
    );

    const points = collectDbMetrics(db, { now: NOW });
    const get = (name, labels = {}) =>
      points.find(
        (p) =>
          p.name === `cta_${name}` && Object.entries(labels).every(([k, v]) => p.labels[k] === v),
      )?.value;
    assert.equal(get('feed_last_observation_age_seconds', { feed: 'cta-rt' }), 30);
    assert.equal(get('feed_vehicles_last_poll', { feed: 'cta-rt-train' }), 1);
    assert.equal(get('rt_tracker_match_ratio', { feed: 'train', of: 'tracker' }), 0.5);
    assert.equal(get('rt_tracker_match_ratio', { feed: 'train', of: 'rt' }), 1);
    assert.equal(get('cancellations_today', { kind: 'train', route: 'blue', name: 'Blue' }), 1);
    assert.equal(get('cancellations_today_total', { kind: 'bus' }), 0);
    assert.equal(get('cancellations_active_now', { kind: 'train' }), 1);
    assert.equal(get('cancellations_withdrawn_today', { kind: 'train' }), 0);
    assert.equal(get('cancellation_lead_minutes', { kind: 'train', stat: 'p50' }), 34);
    assert.equal(get('cancellations_churn_10m', { kind: 'train' }), 0);
  } finally {
    cleanup();
  }
});
