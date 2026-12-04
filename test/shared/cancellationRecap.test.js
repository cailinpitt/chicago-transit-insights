const test = require('node:test');
const assert = require('node:assert/strict');

const {
  serviceDatesInRange,
  loadCancellationRecap,
  buildCancellationReplyText,
} = require('../../src/shared/cancellationRecap');
const { rangeForWindow } = require('../../src/shared/recap');

const graphemes = (s) =>
  [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].length;
// Sunday Dec 13 2026, 10:25 CST: the first weekly recap with a full week.
const SUNDAY = Date.parse('2026-12-13T10:25:00-06:00');
const FULL = 2880;

test('serviceDatesInRange: the weekly recap covers the prior Sunday–Saturday', () => {
  const { since, until } = rangeForWindow('week', SUNDAY);
  assert.deepEqual(serviceDatesInRange(since, until), [
    '20261206',
    '20261207',
    '20261208',
    '20261209',
    '20261210',
    '20261211',
    '20261212',
  ]);
  const m = rangeForWindow('month', Date.parse('2027-01-01T10:35:00-06:00'));
  const dec = serviceDatesInRange(m.since, m.until);
  assert.equal(dec.length, 31);
  assert.equal(dec[0], '20261201');
  assert.equal(dec.at(-1), '20261231');
});

function inputs() {
  const days = ['20261206', '20261207', '20261208', '20261209', '20261210', '20261211', '20261212'];
  return {
    cancellations: [
      { serviceDate: '20261206', kind: 'train', route: 'blue', hour: 8, n: 10 },
      { serviceDate: '20261207', kind: 'train', route: 'brn', hour: 8, n: 2 },
      { serviceDate: '20261208', kind: 'train', route: 'blue', hour: 8, n: 99 }, // partial day: excluded
      { serviceDate: '20261206', kind: 'bus', route: '95', hour: 7, n: 12 },
      { serviceDate: '20261206', kind: 'bus', route: '31', hour: 7, n: 3 }, // too few trips to rank
    ],
    scheduled: days.flatMap((d) => [
      { serviceDate: d, kind: 'train', route: 'blue', scheduled: 400 },
      { serviceDate: d, kind: 'train', route: 'brown', scheduled: 180 },
      { serviceDate: d, kind: 'train', route: 'purple', scheduled: 190 },
      { serviceDate: d, kind: 'bus', route: '95', scheduled: 250 },
      { serviceDate: d, kind: 'bus', route: '31', scheduled: 10 },
    ]),
    coverage: days.map((d) => ({ serviceDate: d, polls: d === '20261208' ? FULL / 2 : FULL })),
  };
}

test('loadCancellationRecap: fully observed days only, train codes merged with full names', () => {
  const { since, until } = rangeForWindow('week', SUNDAY);
  const r = loadCancellationRecap(
    { kind: 'train', since, until, now: SUNDAY },
    { read: () => inputs() },
  );
  assert.equal(r.days, 7);
  assert.equal(r.fullDays, 6);
  const by = Object.fromEntries(r.routes.map((x) => [x.route, x]));
  assert.deepEqual(by.blue, { route: 'blue', cancelled: 10, scheduled: 2400, rate: 10 / 2400 });
  assert.equal(by.brown.cancelled, 2);
  assert.equal(by.purple.cancelled, 0);
  assert.equal(r.totals.cancelled, 12);
  const none = loadCancellationRecap(
    { kind: 'train', since, until, now: SUNDAY },
    { read: () => ({ ...inputs(), coverage: [] }) },
  );
  assert.equal(none, null);
});

test('buildCancellationReplyText: train lists every line with a rate, then the ones with none', () => {
  const { since, until, label } = rangeForWindow('week', SUNDAY);
  const recap = loadCancellationRecap(
    { kind: 'train', since, until, now: SUNDAY },
    { read: () => inputs() },
  );
  const names = { blue: 'Blue', brown: 'Brown', purple: 'Purple' };
  const text = buildCancellationReplyText({
    mode: 'train',
    windowLabel: label,
    recap,
    formatRoute: (r) => names[r],
  });
  assert.equal(
    text,
    [
      `🚫 Trips CTA cancelled, ${label}`,
      '',
      '0.3% of scheduled trips (12 of 4,620).',
      '',
      'Blue 0.4% (10 of 2,400)',
      'Brown 0.2% (2 of 1,080)',
      '',
      'None cancelled: Purple',
      '',
      'From CTA’s realtime feed. Based on 6 of 7 days fully tracked.',
    ].join('\n'),
  );
  assert.ok(graphemes(text) <= 300);
});

test('buildCancellationReplyText: bus ranks routes with enough trips, fits 300', () => {
  const { since, until, label } = rangeForWindow('week', SUNDAY);
  const recap = loadCancellationRecap(
    { kind: 'bus', since, until, now: SUNDAY },
    { read: () => inputs() },
  );
  const text = buildCancellationReplyText({
    mode: 'bus',
    windowLabel: label,
    recap,
    formatRoute: (r) => `Route ${r}`,
  });
  assert.match(text, /^🚫 Bus trips CTA cancelled/);
  assert.match(text, /of scheduled trips systemwide \(15 of 1,560\)\./);
  assert.match(text, /Highest rates:\nRoute 95 0\.8% \(12 of 1,500\)/);
  assert.doesNotMatch(text, /Route 31/);
  // Many busy routes: rows shed to fit.
  const many = {
    ...recap,
    routes: Array.from({ length: 40 }, (_, i) => ({
      route: `${100 + i}`,
      cancelled: 50 + i,
      scheduled: 1500,
      rate: (50 + i) / 1500,
    })),
  };
  assert.ok(
    graphemes(
      buildCancellationReplyText({
        mode: 'bus',
        windowLabel: label,
        recap: many,
        formatRoute: (r) => `Route ${r} (Long Route Name Here)`,
      }),
    ) <= 300,
  );
});

test('buildCancellationReplyText: a week with no cancellations says so', () => {
  const recap = {
    days: 7,
    fullDays: 7,
    routes: [{ route: 'blue', cancelled: 0, scheduled: 2800, rate: 0 }],
    totals: { cancelled: 0, scheduled: 2800, rate: 0 },
  };
  assert.equal(
    buildCancellationReplyText({
      mode: 'train',
      windowLabel: 'Dec 6 – 13',
      recap,
      formatRoute: (r) => r,
    }),
    '🚫 Trips CTA cancelled, Dec 6 – 13\n\nNone: 0 of 2,800 scheduled trips.\n\nFrom CTA’s realtime feed.',
  );
});
