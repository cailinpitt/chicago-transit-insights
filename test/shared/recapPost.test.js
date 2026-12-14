const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBunchingReplyText, buildBunchingReplyAlt } = require('../../src/shared/recapPost');

const trainTop = [
  { label: 'Belmont', count: 9, detail: 'Red, Brown, Purple' },
  { label: 'Quincy', count: 6, detail: 'Orange, Purple, Pink' },
  { label: 'Main', count: 4, detail: 'Purple' },
  { label: 'Wilson', count: 3, detail: 'Red, Purple' },
];

test('buildBunchingReplyText names the top 3 stations with lines and counts', () => {
  const text = buildBunchingReplyText({
    mode: 'train',
    window: 'week',
    windowLabel: 'Dec 6 – 13',
    total: 108,
    placeCount: 67,
    top: trainTop,
  });
  assert.ok(text.startsWith('📍 Where trains bunched, Dec 6 – 13'));
  assert.ok(text.includes('108 bunches at 67 stations'));
  assert.ok(text.includes('· Belmont — Red, Brown, Purple (9)'));
  assert.ok(text.includes('· Main — Purple (4)'));
  assert.ok(!text.includes('Wilson'));
});

test('buildBunchingReplyText ranks routes for bus', () => {
  const text = buildBunchingReplyText({
    mode: 'bus',
    window: 'month',
    total: 1,
    placeCount: 1,
    top: [{ label: '#66 Chicago', count: 1 }],
  });
  assert.ok(text.includes('this month'));
  assert.ok(text.includes('1 bunch on 1 route'));
  assert.ok(text.includes('· #66 Chicago (1)'));
});

test('buildBunchingReplyText handles an empty window cleanly', () => {
  const text = buildBunchingReplyText({
    mode: 'bus',
    window: 'week',
    total: 0,
    placeCount: 0,
    top: [],
  });
  assert.ok(text.includes('No bunching recorded.'));
});

test('buildBunchingReplyAlt describes the map for screen readers', () => {
  const alt = buildBunchingReplyAlt({
    mode: 'train',
    window: 'week',
    windowLabel: 'Dec 6 – 13',
    total: 108,
    placeCount: 67,
    top: trainTop,
  });
  assert.ok(alt.includes('from Dec 6 – 13'));
  assert.ok(alt.includes('108 bunches at 67 stations'));
  assert.ok(alt.includes('Wilson — Red, Purple (3)'));
});
