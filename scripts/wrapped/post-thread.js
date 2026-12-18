#!/usr/bin/env node
// Post a mode's year-in-review thread from that mode's bot: one share card per
// post, in the order of the manifest written by the web repo's
// `npm run wrapped:cards` (tmp/wrapped-cards/<mode>/manifest.json). The alerts
// accounts post none of it.
//
//   npm run wrapped:thread                          dry run of every thread
//   npm run wrapped:thread -- --mode bus            dry run of one (default: posts nothing)
//   npm run wrapped:thread -- --mode bus --post     actually post it
//   npm run wrapped:thread -- --quotes              preview the closing quote posts
//   npm run wrapped:thread -- --quotes --post       after every thread is up
//
// Modes: bus|train|metra. Run by hand, once each. Deliberately not in cron. Progress is
// saved to posted.json beside each mode's manifest, so a run that dies partway
// resumes instead of double-posting.

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

const WEB_REPO = path.resolve(__dirname, '..', '..', '..', 'chicago-transit-alerts');
const CARDS_DIR = path.join(WEB_REPO, 'tmp', 'wrapped-cards');
// Which bot posts each thread. Metra's is the analytics account, not Metra alerts.
const ACCOUNTS = {
  bus: { module: '../../src/bus/bluesky', login: 'loginBus' },
  train: { module: '../../src/train/bluesky', login: 'loginTrain' },
  metra: { module: '../../src/metra/bluesky', login: 'loginMetra' },
};
const MAX_GRAPHEMES = 300;
const MAX_IMAGE_BYTES = 1_000_000;

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const graphemes = (s) => [...segmenter.segment(s)].length;

function linkFacets(text, url) {
  const at = text.indexOf(url);
  if (at < 0) return undefined;
  const byteStart = Buffer.byteLength(text.slice(0, at), 'utf8');
  return [
    {
      index: { byteStart, byteEnd: byteStart + Buffer.byteLength(url, 'utf8') },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: url }],
    },
  ];
}

function linkedPost(text, url, what) {
  const linked = `${text}\n\n${url}`;
  if (graphemes(linked) > MAX_GRAPHEMES) {
    throw new Error(`${what}: text and link are over ${MAX_GRAPHEMES} characters`);
  }
  return { text: linked, facets: linkFacets(linked, url) };
}

/** Turn a manifest into post bodies. Every post carries the page link. */
function buildThread(manifest, dir) {
  const { cards, page_url: url } = manifest;
  if (!cards?.length) throw new Error('manifest has no cards');
  return cards.map((card) => {
    if (!card.alt) throw new Error(`${card.file}: missing alt text`);
    return {
      ...linkedPost(card.text, url, card.file),
      alt: card.alt,
      image: path.join(dir, card.file),
    };
  });
}

function checkImages(posts) {
  for (const { image } of posts) {
    if (!image) continue;
    if (!fs.existsSync(image)) throw new Error(`missing image ${image}`);
    const { size } = fs.statSync(image);
    if (size > MAX_IMAGE_BYTES) throw new Error(`${image} is ${size} bytes, over 1 MB`);
  }
}

function readState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** Post what hasn't been posted yet, saving each result before the next. */
async function postThread({ posts, generatedAt, stateFile, agent, helpers }) {
  const state = readState(stateFile) ?? { generated_at: generatedAt, posted: [] };
  if (state.generated_at !== generatedAt) {
    throw new Error(`${stateFile} is from a different data run; a thread may already be up`);
  }
  if (state.posted.length >= posts.length) {
    throw new Error(`this thread was already posted (see ${stateFile})`);
  }
  for (let i = state.posted.length; i < posts.length; i++) {
    const { text, alt, image, facets } = posts[i];
    const reply = i === 0 ? null : { root: state.posted[0], parent: state.posted[i - 1] };
    const result = image
      ? await helpers.postWithImage(agent, text, fs.readFileSync(image), alt, reply, { facets })
      : await helpers.postText(agent, text, reply, { facets });
    state.posted.push({ uri: result.uri, cid: result.cid });
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
    console.log(`posted ${i + 1}/${posts.length}: ${result.url}`);
  }
}

/**
 * The closing quote posts for one mode: one per other thread, each quoting that
 * thread's first post and linking its section of the page.
 */
function buildQuotes(mode, threads) {
  return Object.entries(threads)
    .filter(([other]) => other !== mode)
    .map(([other, { manifest }]) => {
      if (!manifest.quote_text) throw new Error(`${other}: manifest has no quote_text`);
      return { mode: other, ...linkedPost(manifest.quote_text, manifest.page_url, other) };
    });
}

/**
 * Reply to the end of each thread with a quote post of the others. Runs once
 * every thread is up, since a post can only quote one that exists.
 */
async function postQuotes({ threads, bots }) {
  const states = {};
  for (const [mode, { manifest, posts, stateFile }] of Object.entries(threads)) {
    const state = readState(stateFile);
    if (state?.generated_at !== manifest.generated_at || state.posted.length < posts.length) {
      throw new Error(`post the ${mode} thread first (--mode ${mode} --post)`);
    }
    states[mode] = state;
  }
  for (const [mode, { stateFile }] of Object.entries(threads)) {
    const state = states[mode];
    state.quotes ??= {};
    for (const quote of buildQuotes(mode, threads)) {
      if (state.quotes[quote.mode]) continue;
      const { agent, helpers } = await bots(mode);
      const reply = {
        root: state.posted[0],
        parent: Object.values(state.quotes).at(-1) ?? state.posted.at(-1),
      };
      const result = await helpers.postQuote(
        agent,
        quote.text,
        states[quote.mode].posted[0],
        reply,
        { facets: quote.facets },
      );
      state.quotes[quote.mode] = { uri: result.uri, cid: result.cid };
      fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
      console.log(`${mode} thread quoted ${quote.mode}: ${result.url}`);
    }
  }
}

// The thread sends people to the page, so the deployed data must be the run
// these cards came from.
async function assertPageLive(manifest) {
  const url = new URL(`/data/wrapped-${manifest.year}.json`, manifest.page_url);
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url} returned ${res.status}; deploy the page first`);
  const live = await res.json();
  if (live.generated_at !== manifest.generated_at) {
    throw new Error('the deployed data differs from these cards; redeploy or re-render');
  }
}

/** A mode's manifest and posts. Throws if the folder holds another mode's cards. */
function loadThread(mode, file = path.join(CARDS_DIR, mode, 'manifest.json')) {
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (manifest.mode !== mode) {
    throw new Error(`${file} is for mode "${manifest.mode}", not "${mode}"`);
  }
  const dir = path.dirname(file);
  const posts = buildThread(manifest, dir);
  checkImages(posts);
  return { file, dir, manifest, posts };
}

function printThread(mode, { file, posts }) {
  console.log(`=== ${mode}: ${posts.length} posts from ${file} ===\n`);
  for (const [i, post] of posts.entries()) {
    console.log(`--- ${i + 1}/${posts.length} (${graphemes(post.text)} characters) ---`);
    console.log(post.text);
    if (post.image) console.log(`[image] ${post.image}\n[alt] ${post.alt}`);
    console.log('');
  }
}

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string' },
      manifest: { type: 'string' },
      post: { type: 'boolean', default: false },
      quotes: { type: 'boolean', default: false },
    },
  });
  const { mode } = values;
  if (mode !== undefined && !Object.hasOwn(ACCOUNTS, mode)) {
    throw new Error(`--mode must be one of ${Object.keys(ACCOUNTS).join(', ')}`);
  }
  if (values.quotes && (mode || values.manifest)) {
    throw new Error('--quotes covers every thread, so it takes no --mode or --manifest');
  }
  if (!values.quotes && !mode && (values.post || values.manifest)) {
    throw new Error('--post and --manifest need --mode: each thread is posted on its own');
  }

  const login = async (m) => {
    require('../../src/shared/env');
    const helpers = require(ACCOUNTS[m].module);
    return { helpers, agent: await helpers[ACCOUNTS[m].login]() };
  };

  if (values.quotes) {
    const threads = Object.fromEntries(
      Object.keys(ACCOUNTS).map((m) => {
        const thread = loadThread(m);
        return [m, { ...thread, stateFile: path.join(thread.dir, 'posted.json') }];
      }),
    );
    if (!values.post) {
      console.log('DRY RUN: nothing is posted.\n');
      for (const m of Object.keys(threads)) {
        for (const quote of buildQuotes(m, threads)) {
          console.log(`--- end of ${m} thread, quoting ${quote.mode} ---\n${quote.text}\n`);
        }
      }
      console.log('Add --quotes --post once every thread is up.');
      return;
    }
    await postQuotes({ threads, bots: login });
    return;
  }

  if (!values.post) {
    console.log('DRY RUN: nothing is posted.\n');
    for (const m of mode ? [mode] : Object.keys(ACCOUNTS)) {
      printThread(m, loadThread(m, values.manifest && path.resolve(values.manifest)));
    }
    console.log('Add --mode <mode> --post to publish a thread, then --quotes to link them.');
    return;
  }

  const { dir, manifest, posts } = loadThread(
    mode,
    values.manifest && path.resolve(values.manifest),
  );
  await assertPageLive(manifest);
  const { helpers, agent } = await login(mode);
  await postThread({
    posts,
    generatedAt: manifest.generated_at,
    stateFile: path.join(dir, 'posted.json'),
    agent,
    helpers,
  });
}

module.exports = { ACCOUNTS, buildQuotes, buildThread, loadThread, postQuotes, postThread, main };

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
