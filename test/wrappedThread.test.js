const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ACCOUNTS,
  buildThread,
  loadThread,
  main,
  postQuotes,
  postThread,
} = require('../scripts/wrapped/post-thread');

const URL = 'https://chicagotransitalerts.app/2026-wrapped';
const card = (n, text = `post ${n}`) => ({ file: `${n}.jpg`, text, alt: `alt ${n}` });
const manifest = (cards) => ({ page_url: URL, generated_at: 7, year: 2026, cards });

test('links every post, with a byte-accurate facet', () => {
  const posts = buildThread(manifest([card(1, '🚆 one'), card(2), card(3)]), '/x');
  assert.equal(posts.length, 3);
  for (const post of posts) {
    const { index } = post.facets[0];
    const bytes = Buffer.from(post.text).subarray(index.byteStart, index.byteEnd);
    assert.equal(bytes.toString(), URL);
  }
});

test('quote posts wait for every thread, then go on the end of each once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapped-quotes-'));
  const threads = Object.fromEntries(
    ['bus', 'train'].map((mode) => [
      mode,
      {
        manifest: { generated_at: 7, page_url: `${URL}#${mode}`, quote_text: `see ${mode}` },
        posts: [{}],
        stateFile: path.join(dir, `${mode}.json`),
      },
    ]),
  );
  const save = (mode) =>
    fs.writeFileSync(
      threads[mode].stateFile,
      JSON.stringify({ generated_at: 7, posted: [{ uri: mode, cid: mode }] }),
    );
  const sent = [];
  const helpers = {
    postQuote: async (_agent, text, quoted, reply) => {
      sent.push({ text, quoted: quoted.uri, parent: reply.parent.uri });
      return { uri: `q${sent.length}`, cid: 'c' };
    },
  };
  const run = () => postQuotes({ threads, bots: async () => ({ helpers }) });
  save('bus');
  await assert.rejects(run, /post the train thread first/);
  assert.equal(sent.length, 0);
  save('train');
  await run();
  await run();
  assert.deepEqual(sent, [
    { text: `see train\n\n${URL}#train`, quoted: 'train', parent: 'bus' },
    { text: `see bus\n\n${URL}#bus`, quoted: 'bus', parent: 'train' },
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('rejects over-long text and missing alt text', () => {
  assert.throws(() => buildThread(manifest([card(1, 'x'.repeat(280))]), '/x'), /over 300/);
  assert.throws(() => buildThread(manifest([{ file: 'a.jpg', text: 't' }]), '/x'), /alt/);
});

test('threads replies, resumes after a failure, and will not post twice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapped-thread-'));
  for (const n of [1, 2, 3]) fs.writeFileSync(path.join(dir, `${n}.jpg`), 'img');
  const posts = buildThread(manifest([card(1), card(2), card(3)]), dir);
  const replies = [];
  let failOn = 'alt 2';
  const helpers = {
    postWithImage: async (_agent, _text, _buf, alt, reply) => {
      if (alt === failOn) throw new Error('boom');
      replies.push(reply);
      return { uri: alt, cid: alt, url: alt };
    },
  };
  const run = () =>
    postThread({ posts, generatedAt: 7, stateFile: path.join(dir, 'posted.json'), helpers });
  await assert.rejects(run, /boom/);
  failOn = null;
  await run();
  assert.equal(replies.length, 3);
  assert.equal(replies[0], null);
  assert.equal(replies[2].root.uri, 'alt 1');
  assert.equal(replies[2].parent.uri, 'alt 2');
  await assert.rejects(run, /already posted/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('each mode posts from its own bot, never an alerts account', () => {
  const logins = Object.fromEntries(Object.entries(ACCOUNTS).map(([m, a]) => [m, a.login]));
  assert.deepEqual(logins, { bus: 'loginBus', train: 'loginTrain', metra: 'loginMetra' });
  for (const { module, login } of Object.values(ACCOUNTS)) {
    const file = require.resolve(module.replace('../../', '../'));
    assert.match(fs.readFileSync(file, 'utf8'), new RegExp(`function ${login}\\b`));
  }
});

test('links the section anchor and refuses another mode’s cards', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapped-mode-'));
  fs.writeFileSync(path.join(dir, '1.jpg'), 'img');
  const file = path.join(dir, 'manifest.json');
  const data = { ...manifest([card(1)]), mode: 'bus', page_url: `${URL}#bus` };
  fs.writeFileSync(file, JSON.stringify(data));
  const { posts } = loadThread('bus', file);
  assert.ok(posts[0].text.endsWith('/2026-wrapped#bus'));
  assert.equal(posts[0].facets[0].features[0].uri, `${URL}#bus`);
  assert.throws(() => loadThread('train', file), /is for mode "bus"/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('will not post without naming a mode', async () => {
  await assert.rejects(main(['--post']), /need --mode/);
  await assert.rejects(main(['--mode', 'alerts']), /must be one of/);
});
