const test = require('node:test');
const assert = require('node:assert/strict');
const Path = require('node:path');
const Fs = require('node:fs');
const Os = require('node:os');

const { formatDelta, buildSummaryText } = require('../../src/shared/recapSummary');
const { publishThread } = require('../../src/shared/recapThread');

test('formatDelta reports percent change for counts and points for rates', () => {
  assert.equal(formatDelta(108, 100), '▲ 8%');
  assert.equal(formatDelta(90, 100), '▼ 10%');
  assert.equal(formatDelta(100, 100), 'no change');
  assert.equal(formatDelta(5, 0), null);
  assert.equal(formatDelta(0.083, 0.071, { rate: true }), '▲ 1.2 pts');
  assert.equal(formatDelta(0.05, null, { rate: true }), null);
});

const summary = {
  current: { bunches: 108, gaps: 56, cancelRate: 0.083 },
  prior: { bunches: 100, gaps: 0, cancelRate: 0.071 },
  rows: [],
  leaders: {
    bunches: { route: 'red', value: 22 },
    gaps: { route: 'red', value: 33 },
    cancelRate: { route: 'brn', value: 0.15 },
  },
};
const names = { red: 'Red', brn: 'Brown' };

test('buildSummaryText leads with totals, deltas, and the worst lines', () => {
  const text = buildSummaryText({
    mode: 'train',
    window: 'week',
    windowLabel: 'Dec 6 – 13',
    summary,
    formatRoute: (r) => names[r],
  });
  assert.ok(text.startsWith('🚆 CTA trains, week in review: Dec 6 – 13'));
  assert.ok(text.includes('108 bunches (▲ 8% vs prior week)'));
  // No baseline → no delta rather than "Infinity%".
  assert.ok(text.includes('56 headway gaps\n'));
  assert.ok(text.includes('8.3% of trips cancelled (▲ 1.2 pts vs prior week)'));
  assert.ok(text.includes('Most gaps: Red (33)'));
  assert.ok(text.includes('Highest cancel rate: Brown (15%)'));
  assert.ok(text.includes('thread'));
});

test('buildSummaryText omits the cancellation line when nothing was tracked', () => {
  const text = buildSummaryText({
    mode: 'bus',
    window: 'month',
    windowLabel: 'Nov 1 – 30',
    summary: {
      ...summary,
      current: { ...summary.current, cancelRate: null },
      leaders: { ...summary.leaders, cancelRate: null },
    },
    formatRoute: (r) => `#${r}`,
  });
  assert.ok(text.includes('month in review'));
  assert.ok(!text.includes('cancel'));
});

test('loadRecapSummary totals the window, compares the prior one, and ranks bus routes', () => {
  const dir = Fs.mkdtempSync(Path.join(Os.tmpdir(), 'ctabot-recap-summary-'));
  process.env.HISTORY_DB_PATH = Path.join(dir, 'history.sqlite');
  for (const m of ['history', 'ctaRtStore', 'cancellationRecap', 'recap', 'recapSummary']) {
    delete require.cache[require.resolve(`../../src/shared/${m}`)];
  }
  const { getDb } = require('../../src/shared/history');
  const { loadRecapSummary } = require('../../src/shared/recapSummary');
  try {
    const db = getDb();
    const DAY = 86400000;
    const until = Date.UTC(2026, 11, 13, 16);
    const since = until - 7 * DAY;
    const bunch = db.prepare(
      'INSERT INTO bunching_events (ts, kind, route, vehicle_count, severity_ft, posted) VALUES (?, ?, ?, 2, 0, ?)',
    );
    const gap = db.prepare(
      'INSERT INTO gap_events (ts, kind, route, gap_ft, gap_min, expected_min, ratio, posted) VALUES (?, ?, ?, 9000, 30, 10, 3, 1)',
    );
    for (let i = 0; i < 4; i++) bunch.run(since + DAY, 'bus', '66', 1);
    bunch.run(since + DAY, 'bus', '9', 1);
    bunch.run(since + DAY, 'bus', '9', 0); // cooldown-suppressed: not counted
    bunch.run(since + DAY, 'bus-multi', '9', 1); // cross-route: not counted
    for (let i = 0; i < 6; i++) gap.run(since + 2 * DAY, 'bus', '49');
    bunch.run(since - DAY, 'bus', '66', 1); // prior week

    const s = loadRecapSummary({ kind: 'bus', window: 'week', since, until, now: until });
    assert.deepEqual(s.current, { bunches: 5, gaps: 6, cancelRate: null });
    assert.deepEqual(s.prior, { bunches: 1, gaps: 0, cancelRate: null });
    assert.deepEqual(
      s.rows.map((r) => [r.route, r.bunches, r.gaps]),
      [
        ['49', 0, 6],
        ['66', 4, 0],
        ['9', 1, 0],
      ],
    );
    assert.deepEqual(s.leaders.bunches, { route: '66', value: 4 });
    assert.deepEqual(s.leaders.gaps, { route: '49', value: 6 });
    assert.equal(s.leaders.cancelRate, null);
  } finally {
    getDb().close();
    delete process.env.HISTORY_DB_PATH;
    Fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publishThread hangs each reply off the previous post under one root', async () => {
  const calls = [];
  let i = 0;
  const fake =
    (kind) =>
    async (...args) => {
      i += 1;
      calls.push({ kind, ref: args.at(-1) });
      return { uri: `at://p${i}`, cid: `c${i}`, url: `https://x/${i}` };
    };
  const postWithImage = fake('image');
  const postText = fake('text');
  const log = console.log;
  console.log = () => {};
  try {
    await publishThread(
      {},
      [
        { name: 'summary', text: 's', image: Buffer.from(''), alt: 'a' },
        { name: 'bunching', text: 'b', image: Buffer.from(''), alt: 'a' },
        { name: 'cancellations', text: 'c' },
      ],
      { postWithImage, postText },
    );
  } finally {
    console.log = log;
  }
  assert.deepEqual(
    calls.map((c) => c.kind),
    ['image', 'image', 'text'],
  );
  assert.equal(calls[0].ref, undefined);
  assert.equal(calls[1].ref.root.uri, 'at://p1');
  assert.equal(calls[1].ref.parent.uri, 'at://p1');
  assert.equal(calls[2].ref.root.uri, 'at://p1');
  assert.equal(calls[2].ref.parent.uri, 'at://p2');
});
