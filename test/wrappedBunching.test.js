const test = require('node:test');
const assert = require('node:assert/strict');
const { chainPosts, parsePost, summarize } = require('../scripts/wrapped/bunching-posts');
const {
  buildEpisodes,
  countBunches,
  fixAgeMs,
  isCurrent,
  longestPairs,
  segmenter,
  MIN_TOGETHER_MS,
  REFORM_MS,
  SEGMENT_GAP_MS,
} = require('../scripts/wrapped/bunching-positions');
const { terminalReason } = require('../src/bus/bunching');

const MIN = 60_000;
const post = (minute, vehicles, route = '66') => ({ route, ts: minute * MIN, vehicles });
const seg = (from, to, vids, extra = {}) => ({
  start: from * MIN,
  end: to * MIN,
  route: '66',
  dir: 'Westbound',
  vids,
  ...extra,
});

test('reads vehicle numbers from bus and train posts, ignoring other posts', () => {
  const bus = parsePost(
    'bus',
    '🚌 Route X9 (Ashland Express) — Southbound\n\n2 buses within 2 ft near Ashland & Lake\n\nBuses: #1950 (1️⃣, 1 min early), #8600 (2️⃣, 7 min late)',
  );
  assert.deepEqual([bus.route, bus.count, bus.vehicles], ['X9', 2, ['1950', '8600']]);
  const train = parsePost(
    'train',
    '🚆 Blue Line — to Forest Park\n\n2 trains within 0.21 mi near Rosemont\n\nRuns: #210 (1), #114 (2)',
  );
  assert.deepEqual([train.route, train.vehicles], ['Blue', ['210', '114']]);
  assert.equal(parsePost('bus', '👻 Ghost buses, 3pm'), null);
});

test('posts about one bunch count once, including a bigger repeat', () => {
  const chained = chainPosts([
    post(0, ['1', '2']),
    post(50, ['2', '3']),
    post(100, ['3', '1', '4']),
  ]);
  assert.equal(chained.length, 1);
  assert.deepEqual([...chained[0].vehicles].sort(), ['1', '2', '3', '4']);
});

test('posts over an hour apart, on another route or with other vehicles are separate', () => {
  assert.equal(chainPosts([post(0, ['1', '2']), post(61, ['1', '2'])]).length, 2);
  assert.equal(chainPosts([post(0, ['1', '2']), post(5, ['1', '2'], '9')]).length, 2);
  assert.equal(chainPosts([post(0, ['1', '2']), post(5, ['3', '4'])]).length, 2);
});

test('a post linking two open bunches merges them', () => {
  const chained = chainPosts([post(0, ['1', '2']), post(1, ['3', '4']), post(10, ['2', '3'])]);
  assert.equal(chained.length, 1);
  assert.equal(chained[0].posts.length, 3);
});

test('a bunch is as big as its biggest single post', () => {
  const text = (count, numbers) =>
    `🚌 Route 66 (Chicago) — Westbound\n\n${count} buses within 500 ft near A & B\n\nBuses: ${numbers}`;
  const raw = [
    { uri: 'at://x/p/1', ts: Date.parse('2026-06-01T12:00:00Z'), text: text(2, '#1, #2') },
    { uri: 'at://x/p/2', ts: Date.parse('2026-06-01T12:30:00Z'), text: text(3, '#2, #3, #4') },
    { uri: 'at://x/p/3', ts: Date.parse('2026-05-01T12:00:00Z'), text: text(9, '#9') },
  ];
  const out = summarize('bus', raw, 2026);
  assert.deepEqual([out.posts, out.bunches, out.repeatPosts], [2, 1, 1]);
  assert.equal(out.biggest[0].vehicles, 3);
});

test('the published rule: buses 10 minutes, trains 5, re-forming within 10, 90 s dropouts', () => {
  assert.deepEqual(MIN_TOGETHER_MS, { bus: 10 * MIN, train: 5 * MIN });
  assert.deepEqual([REFORM_MS, SEGMENT_GAP_MS], [10 * MIN, 90_000]);
});

test('a bunch needs its mode’s minimum time together', () => {
  const count = (mode, minutes) =>
    countBunches([seg(0, minutes, ['1', '2'])], MIN_TOGETHER_MS[mode]).length;
  assert.deepEqual([count('bus', 10), count('bus', 9.5)], [1, 0]);
  assert.deepEqual([count('train', 5), count('train', 4.5)], [1, 0]);
});

test('a dropout of up to 90 s counts as together, a longer one does not', () => {
  assert.equal(
    countBunches([seg(0, 5, ['1', '2']), seg(6.5, 10, ['1', '2'])], MIN_TOGETHER_MS.bus).length,
    1,
  );
  assert.equal(
    countBunches([seg(0, 5, ['1', '2']), seg(7, 11, ['1', '2'])], MIN_TOGETHER_MS.bus).length,
    0,
  );
});

test('time apart is not counted toward the 10 minutes', () => {
  assert.equal(
    countBunches([seg(0, 4, ['1', '2']), seg(12, 16, ['1', '2'])], MIN_TOGETHER_MS.bus).length,
    0,
  );
  const [bunch, ...rest] = countBunches(
    [seg(0, 6, ['1', '2']), seg(14, 20, ['1', '2'])],
    MIN_TOGETHER_MS.bus,
  );
  assert.equal(rest.length, 0);
  assert.equal(bunch.together, 12 * MIN);
});

test('a split re-forms within 10 minutes as one bunch, after that as two', () => {
  assert.equal(
    countBunches([seg(0, 12, ['1', '2']), seg(22, 34, ['1', '2'])], MIN_TOGETHER_MS.bus).length,
    1,
  );
  assert.equal(
    countBunches([seg(0, 12, ['1', '2']), seg(23, 35, ['1', '2'])], MIN_TOGETHER_MS.bus).length,
    2,
  );
});

test('only current positions count: 45 s for buses, 90 s for trains', () => {
  const ts = Date.parse('2026-12-01T12:00:00Z');
  assert.deepEqual(
    [isCurrent(ts, ts - 45_000, 'bus'), isCurrent(ts, ts - 46_000, 'bus')],
    [true, false],
  );
  assert.deepEqual(
    [isCurrent(ts, ts - 90_000, 'train'), isCurrent(ts, ts - 91_000, 'train')],
    [true, false],
  );
  assert.equal(isCurrent(ts, null, 'train'), false);
});

test('the hour-early timestamps after the Nov 1 clock change are corrected', () => {
  const bad = Date.parse('2026-11-01T09:00:00Z');
  assert.equal(fixAgeMs(bad, bad - 3_620_000), 20_000);
  const later = Date.parse('2026-12-01T09:00:00Z');
  assert.equal(fixAgeMs(later, later - 3_620_000), 3_620_000);
});

test('a third vehicle joining grows the bunch and time apart is not counted', () => {
  const [episode, ...rest] = buildEpisodes([
    seg(0, 5, ['1', '2']),
    seg(5, 9, ['1', '2', '3']),
    seg(15, 17, ['2', '3']),
  ]);
  assert.equal(rest.length, 0);
  assert.equal(episode.max, 3);
  assert.equal(episode.together, 11 * MIN);
});

test('two bunches that come to share a vehicle become one, other directions do not', () => {
  const split = [seg(0, 9, ['1', '2']), seg(0, 9, ['3', '4']), seg(10, 12, ['2', '3'])];
  assert.equal(buildEpisodes(split).length, 1);
  assert.equal(
    buildEpisodes([seg(0, 9, ['1', '2']), seg(10, 12, ['1', '2'], { dir: 'Eastbound' })]).length,
    2,
  );
});

test('consecutive polls make one segment and a long silence starts another', () => {
  const s = segmenter();
  const cluster = { route: '66', dir: 'Westbound', vids: ['2', '1'], spanFt: 300 };
  for (const t of [0, 30_000, 60_000, 10 * MIN]) s.add(t, cluster);
  assert.deepEqual(
    s.finish().map((x) => [x.start, x.end, x.vids]),
    [
      [0, 60_000, ['1', '2']],
      [10 * MIN, 10 * MIN, ['1', '2']],
    ],
  );
});

test('longest stretch follows one pair, not a stream of different vehicles', () => {
  const [first] = longestPairs([
    seg(0, 20, ['1', '2']),
    seg(20, 40, ['2', '3']),
    seg(40, 60, ['3', '4']),
    seg(100, 130, ['5', '6']),
    seg(133, 150, ['5', '6']),
  ]);
  assert.deepEqual([first.numbers, first.minutes], [['5', '6'], 50]);
});

test('terminal layovers are not bunches', () => {
  const stops = [
    { type: 'S', stopName: 'Start', pdist: 0 },
    { type: 'S', stopName: 'Middle', pdist: 25_000 },
    { type: 'S', stopName: 'End', pdist: 50_000 },
  ];
  const pattern = { lengthFt: 50_000, points: stops };
  const at = (pdist) => ({ vehicles: [{ pdist }, { pdist: pdist + 100 }] });
  assert.equal(terminalReason(at(25_000), pattern, stops[1]), null);
  assert.match(terminalReason(at(25_000), pattern, stops[2]), /is a terminal/);
  assert.match(terminalReason(at(100), pattern, stops[1]), /start terminal/);
  assert.match(terminalReason(at(49_800), pattern, stops[1]), /end terminal/);
});
