const test = require('node:test');
const assert = require('node:assert/strict');

const { graphemeLength, trimToLimit, firstThatFits } = require('../../src/shared/post');
const { buildPostText: buildBusGapText } = require('../../src/bus/gapPost');
const { postText, postTextWithLinkCard } = require('../../src/shared/bluesky');

const LONG_A = 'Western Avenue & Lawrence Avenue (Brown Line Western Station) Northbound';
const LONG_B = 'Western Avenue & Peterson Avenue / Rosehill Cemetery Entrance Northbound';

test('bus gap posts that would exceed 300 graphemes shed detail instead of failing', () => {
  const gap = {
    route: '49',
    gapMin: 62,
    expectedMin: 10,
    flankBefore: { stopName: LONG_A },
    flankAfter: { stopName: LONG_B },
    leading: { vid: '1934' },
    trailing: { vid: '8021' },
  };
  const text = buildBusGapText(
    gap,
    { direction: 'Northbound' },
    { stopName: 'Western & Foster' },
    ['3rd gap on Route 49 today', 'worst reported on this route in 30 days'],
    { leadingDev: 2, trailingDev: 1 },
  );
  assert.ok(graphemeLength(text) <= 300, `got ${graphemeLength(text)}`);
  assert.match(text, /Route 49/);
  assert.match(text, /a ~62 min gap/);
});

test('short bus gap posts keep every detail', () => {
  const gap = {
    route: '147',
    gapMin: 35,
    expectedMin: 9,
    flankBefore: { stopName: 'Bryn Mawr' },
    flankAfter: { stopName: 'Wilson' },
    leading: { vid: '1934' },
    trailing: { vid: '8021' },
  };
  const text = buildBusGapText(gap, { direction: 'Southbound' }, null, ['2nd gap today']);
  assert.match(text, /between Bryn Mawr and Wilson/);
  assert.match(text, /Last seen: #1934/);
  assert.match(text, /2nd gap today/);
});

test('trimToLimit cuts at a grapheme boundary and never leaves half a link', () => {
  assert.equal(graphemeLength(trimToLimit('🚇'.repeat(400))), 300);
  const withLink = `${'x'.repeat(280)} https://chicagotransitalerts.app/event/abcdefghijklmnop`;
  const t = trimToLimit(withLink);
  assert.ok(graphemeLength(t) <= 300);
  assert.doesNotMatch(t, /https:\/\//);
  assert.equal(trimToLimit('short'), 'short');
});

test('firstThatFits prefers the most complete candidate that fits', () => {
  assert.equal(firstThatFits(['a'.repeat(301), 'b'.repeat(10)]), 'b'.repeat(10));
  assert.equal(graphemeLength(firstThatFits(['c'.repeat(500)])), 300);
});

function fakeAgent(posts) {
  return {
    uploadBlob: async () => ({ data: { blob: { ref: 'b' } } }),
    post: async (p) => {
      posts.push(p);
      return { uri: 'at://did:plc:x/app.bsky.feed.post/1', cid: 'c' };
    },
  };
}

test('postText trims over-long text and keeps the transitchicago.com facet', async () => {
  const posts = [];
  await postText(fakeAgent(posts), `Check transitchicago.com for updates. ${'y'.repeat(350)}`);
  assert.equal(graphemeLength(posts[0].text), 300);
  assert.equal(posts[0].facets[0].features[0].uri, 'https://www.transitchicago.com/');
});

test('postTextWithLinkCard links the card URL in the final text', async () => {
  const posts = [];
  const original = global.fetch;
  global.fetch = async () => ({ ok: false });
  try {
    const url = 'https://chicagotransitalerts.app/event/abc';
    await postTextWithLinkCard(fakeAgent(posts), `Resolved. ${url}`, null, {
      url,
      title: 't',
      description: 'd',
    });
  } finally {
    global.fetch = original;
  }
  const facet = posts[0].facets[0];
  assert.equal(facet.features[0].uri, 'https://chicagotransitalerts.app/event/abc');
  assert.equal(posts[0].embed.external.uri, 'https://chicagotransitalerts.app/event/abc');
  assert.equal(
    posts[0].text.slice(facet.index.byteStart, facet.index.byteEnd),
    'https://chicagotransitalerts.app/event/abc',
  );
});
