const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ghostWindow,
  busDirectionMatcher,
  trainDirectionMatcher,
  matchCancellations,
  loadGhostCancellations,
  cancellationPhrase,
} = require('../../src/shared/ghostCancellations');

const H = 3600;
// 2026-12-04 14:08 CST: the train ghost cron minute.
const NOW = Date.parse('2026-12-04T14:08:00-06:00');
const WINDOW = 60 * 60 * 1000;

test('ghostWindow is the past hour on the service-day clock', () => {
  assert.deepEqual(ghostWindow(NOW, WINDOW), {
    serviceDate: '20261204',
    fromSec: 13 * H + 8 * 60,
    toSec: 14 * H + 8 * 60,
  });
  // 1:30 AM is still the previous service day (25:30 on the GTFS clock).
  assert.deepEqual(ghostWindow(Date.parse('2026-12-05T01:30:00-06:00'), WINDOW), {
    serviceDate: '20261204',
    fromSec: 24 * H + 30 * 60,
    toSec: 25 * H + 30 * 60,
  });
  // A window straddling the 3 AM rollover is skipped.
  assert.equal(ghostWindow(Date.parse('2026-12-05T03:20:00-06:00'), WINDOW), null);
});

test('direction matchers: Bus Tracker "Northbound" ↔ GTFS "North"; train by direction_id', () => {
  const north = { direction: 'North', directionId: 1 };
  const south = { direction: 'South', directionId: 0 };
  assert.equal(busDirectionMatcher('Northbound')(north), true);
  assert.equal(busDirectionMatcher('Northbound')(south), false);
  assert.equal(busDirectionMatcher(null)(south), true);
  assert.equal(trainDirectionMatcher(0)(south), true);
  assert.equal(trainDirectionMatcher(0)(north), false);
  assert.equal(trainDirectionMatcher(null)(north), true);
});

test('matchCancellations counts trips scheduled to run during the window', () => {
  const win = ghostWindow(NOW, WINDOW); // 13:08–14:08
  const cx = [
    { directionId: 0, startSec: 12 * H + 36 * 60, endSec: 13 * H + 59 * 60 }, // overlaps 51 min
    { directionId: 0, startSec: 13 * H + 48 * 60, endSec: 15 * H }, // overlaps 20 min
    { directionId: 0, startSec: 14 * H + 29 * 60, endSec: 15 * H + 30 * 60 }, // later
    { directionId: 1, startSec: 13 * H, endSec: 14 * H }, // other direction
    { directionId: 0, startSec: null, endSec: null }, // unresolved
  ];
  const r = matchCancellations(cx, win, trainDirectionMatcher(0));
  assert.equal(r.trips, 2);
  assert.ok(Math.abs(r.equivalent - (51 + 20) / 60) < 1e-9);
  assert.deepEqual(matchCancellations(undefined, win), { trips: 0, equivalent: 0 });
});

test('loadGhostCancellations returns null unless the feed was watched all window', () => {
  const byRoute = () => new Map([['blue', []]]);
  assert.equal(
    loadGhostCancellations(
      { kind: 'train', now: NOW, windowMs: WINDOW },
      { healthy: () => false, byRoute },
    ),
    null,
  );
  const ctx = loadGhostCancellations(
    { kind: 'train', now: NOW, windowMs: WINDOW },
    { healthy: () => true, byRoute },
  );
  assert.equal(ctx.win.serviceDate, '20261204');
  assert.ok(ctx.byRoute.has('blue'));
  assert.equal(
    loadGhostCancellations(
      { kind: 'train', now: NOW, windowMs: WINDOW },
      {
        healthy: () => {
          throw new Error('no table');
        },
        byRoute,
      },
    ),
    null,
  );
});

test('cancellationPhrase', () => {
  assert.equal(cancellationPhrase(null), null);
  assert.equal(cancellationPhrase({ trips: 0, equivalent: 0 }, 4), 'none cancelled by CTA');
  // Brown, Dec 7 18:08: 8 trips touched the hour, 4.6 trains' worth, 4 missing.
  assert.equal(cancellationPhrase({ trips: 8, equivalent: 4.6 }, 4), 'all 4 cancelled by CTA');
  assert.equal(
    cancellationPhrase({ trips: 3, equivalent: 1.6 }, 4),
    '2 cancelled by CTA, 2 unannounced',
  );
  assert.equal(cancellationPhrase({ trips: 1, equivalent: 0.3 }, 3), 'none cancelled by CTA');
  assert.equal(cancellationPhrase({ trips: 2, equivalent: 1.2 }, 1), 'cancelled by CTA');
});

test('ghost post lines carry the cancellation suffix (bus + train)', () => {
  const bus = require('../../bin/bus/ghosts').formatLine({
    route: '15',
    direction: 'Northbound',
    expectedActive: 7,
    observedActive: 4,
    headway: 10,
    cancellations: { trips: 2, equivalent: 1.6 },
  });
  assert.match(bus, /3 of 7 missing .* · 2 cancelled by CTA, 1 unannounced$/);
  const train = require('../../bin/train/ghosts').formatLine({
    line: 'blue',
    destination: 'Forest Park',
    expectedActive: 10.9,
    observedActive: 8,
    headway: 8,
    cancellations: { trips: 0, equivalent: 0 },
  });
  assert.match(
    train,
    /^🟦 Blue Line → Forest Park · 3 of 11 missing \(27%\) · .* · none cancelled by CTA$/,
  );
  const unknown = require('../../bin/train/ghosts').formatLine({
    line: 'blue',
    destination: 'Forest Park',
    expectedActive: 10.9,
    observedActive: 8,
    headway: 8,
  });
  assert.doesNotMatch(unknown, /CTA/);
});

test('store: confirmed cancellations by route, feed health, and the evaluation log', () => {
  const Fs = require('node:fs');
  const Os = require('node:os');
  const Path = require('node:path');
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'ctabot-ghostcx-'));
  process.env.HISTORY_DB_PATH = Path.join(dir, 'history.sqlite');
  const mods = [
    '../../src/shared/history',
    '../../src/shared/ctaRtStore',
    '../../src/shared/ghostCancellations',
  ];
  for (const m of mods) delete require.cache[require.resolve(m)];
  const history = require('../../src/shared/history');
  const store = require('../../src/shared/ctaRtStore');
  const gc = require('../../src/shared/ghostCancellations');
  try {
    const t = (tripId, startDate = '20261204') => ({
      kind: 'train',
      route: 'blue',
      tripId,
      startDate,
      scheduleRelationship: 'CANCELED',
    });
    const resolveTrip = () => ({
      directionId: 0,
      direction: 'South',
      startSec: 13 * H,
      endSec: 14 * H,
    });
    // Polls every 30s across the hour: T1 seen twice (confirmed), T2 once.
    for (let ts = NOW - WINDOW; ts <= NOW; ts += 30000) {
      const tus =
        ts === NOW - WINDOW ? [t('T1'), t('T2')] : ts === NOW - WINDOW + 30000 ? [t('T1')] : [];
      store.recordCtaRtPoll({ now: ts, tripUpdates: tus }, { resolveTrip });
    }
    const byRoute = store.getCancellationsByRoute({ kind: 'train', serviceDate: '20261204' });
    assert.deepEqual(
      byRoute.get('blue').map((c) => c.tripId),
      ['T1'],
    );
    assert.equal(store.isCtaRtFeedHealthy(NOW, WINDOW), true);
    assert.equal(store.isCtaRtFeedHealthy(NOW + 20 * 60 * 1000, WINDOW), false);

    const ctx = gc.loadGhostCancellations({ kind: 'train', now: NOW, windowMs: WINDOW });
    const summary = gc.summarizeFor(ctx, 'blue', gc.trainDirectionMatcher(0));
    assert.equal(summary.trips, 1);

    gc.recordGhostEvaluations(
      [
        {
          kind: 'train',
          route: 'blue',
          direction: 'Forest Park',
          outcome: 'fired',
          expectedActive: 10.9,
          observedActive: 8,
          missing: 2.9,
          snapshots: 120,
          cancellations: summary,
        },
        {
          kind: 'train',
          route: 'red',
          direction: 'Howard',
          outcome: 'noisy_polling',
          expectedActive: 9,
          stddev: 3,
          cancellations: null,
        },
      ],
      NOW,
    );
    const rows = history.getDb().prepare('SELECT * FROM ghost_evaluations ORDER BY route').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].cancelled_trips, 1);
    assert.equal(rows[1].outcome, 'noisy_polling');
    assert.equal(rows[1].cancelled_trips, null);
  } finally {
    history.getDb().close();
    delete process.env.HISTORY_DB_PATH;
    for (const m of mods) delete require.cache[require.resolve(m)];
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics: ghost evaluation outcomes and cancellation-backed drops', () => {
  const Database = require('better-sqlite3');
  const { collectDbMetrics } = require('../../src/shared/metrics');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE ghost_evaluations (ts INTEGER, kind TEXT, route TEXT, direction TEXT, outcome TEXT,
    expected_active REAL, observed_active REAL, missing REAL, snapshots INTEGER, stddev REAL,
    cancelled_trips INTEGER, cancelled_equiv REAL)`);
  const ins = db.prepare(
    'INSERT INTO ghost_evaluations (ts, kind, route, outcome, cancelled_trips, cancelled_equiv) VALUES (?, ?, ?, ?, ?, ?)',
  );
  ins.run(NOW, 'train', 'blue', 'fired', 2, 1.2);
  ins.run(NOW, 'train', 'red', 'fired', 0, 0);
  ins.run(NOW, 'train', 'g', 'noisy_polling', 3, 2.0);
  ins.run(NOW, 'train', 'pink', 'below_abs_threshold', 1, 0.5);
  ins.run(NOW - 2 * 24 * 3600 * 1000, 'train', 'g', 'noisy_polling', 3, 2.0);
  const points = collectDbMetrics(db, { now: NOW });
  const get = (name, labels) =>
    points.find(
      (p) =>
        p.name === `cta_${name}` && Object.entries(labels).every(([k, v]) => p.labels[k] === v),
    )?.value;
  assert.equal(get('ghost_evaluations_24h', { kind: 'train', outcome: 'fired' }), 2);
  assert.equal(get('ghost_fired_with_cancellations_24h', { kind: 'train' }), 1);
  assert.equal(get('ghost_fired_unannounced_24h', { kind: 'train' }), 1);
  assert.equal(get('ghost_cancellation_backed_drops_24h', { kind: 'train' }), 1);
});

test('cancelledRunningNow counts confirmed trips whose window covers now, in direction', () => {
  const { cancelledRunningNow } = require('../../src/shared/ghostCancellations');
  // NOW = 14:08 CST.
  const byRoute = () =>
    new Map([
      [
        'blue',
        [
          { directionId: 0, startSec: 13 * H + 30 * 60, endSec: 14 * H + 40 * 60 }, // running
          { directionId: 0, startSec: 14 * H + 20 * 60, endSec: 15 * H + 30 * 60 }, // not yet
          { directionId: 1, startSec: 13 * H + 50 * 60, endSec: 15 * H }, // other way
          { directionId: 0, startSec: null, endSec: null }, // unresolved
        ],
      ],
    ]);
  const args = {
    kind: 'train',
    route: 'blue',
    matchesDirection: trainDirectionMatcher(0),
    now: NOW,
  };
  assert.equal(cancelledRunningNow(args, { healthy: () => true, byRoute }), 1);
  assert.equal(cancelledRunningNow({ ...args, route: 'red' }, { healthy: () => true, byRoute }), 0);
  assert.equal(cancelledRunningNow(args, { healthy: () => false, byRoute }), null);
});
