#!/usr/bin/env node
// "Bunches we posted": the year's bunching posts by the bus and train bots, read
// back from their public Bluesky feeds (no auth) and collapsed so one bunch
// counts once however often it was posted.
//
//   node scripts/wrapped/bunching-posts.js [--cache DIR] [--out FILE] [--year 2026]
//
// One bunch = posts on the same route that share at least one vehicle number,
// chained while no more than CHAIN_MS apart. Replies (the timelapse videos) are
// never fetched; cross-route pileups and every other kind of post don't match
// the single-route bunch format and are not counted.
//
// Output goes to chicago-transit-alerts/scripts/wrapped/bunching-posts-<year>.json,
// which scripts/generate-wrapped.js reads.

const Fs = require('node:fs');
const Path = require('node:path');
const Os = require('node:os');

const API = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed';
const TZ = 'America/Chicago';
const HANDLES = {
  bus: 'ctabusinsights.chicagotransitalerts.app',
  train: 'ctatraininsights.chicagotransitalerts.app',
};
// First day on which every bunch post names its vehicles and parked-bus false
// bunches were already being filtered out.
const START_DATE = '05-23';
const CHAIN_MS = 60 * 60 * 1000;
// Recent posts re-read on every run, so a deleted post drops out of the cache.
const REFRESH_MS = 3 * 24 * 3600_000;

// Posts read by hand and found not to be a real bunch: bunch URI → reason.
// The whole bunch is left out of the "biggest" ranking and the total.
const NOT_A_BUNCH = {};

const dayFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const localDate = (ts) => dayFmt.format(new Date(ts));

const HEAD = {
  bus: /^🚌 Route (\S+) \(.*\) — (.+)$/,
  train: /^🚆 (\w+) Line — (?:to )?(.+)$/,
};
const COUNT = /^(\d+) (?:buses|trains) within (.+?) near (.+)$/m;
const VEHICLES = { bus: /^Buses: (.+)$/m, train: /^(?:Runs|Trains): (.+)$/m };

/** A single-route bunch post's facts, or null if this is some other post. */
function parsePost(mode, text) {
  const head = HEAD[mode].exec(text.split('\n')[0]);
  const count = COUNT.exec(text);
  if (!head || !count) return null;
  const list = VEHICLES[mode].exec(text)?.[1] ?? '';
  // Strip the "(1️⃣, 6 min early)" notes before reading the numbers.
  const vehicles = [...list.replace(/\([^)]*\)/g, '').matchAll(/#([A-Z]?\d+)/g)].map((m) => m[1]);
  return {
    route: head[1],
    toward: head[2],
    count: Number(count[1]),
    within: count[2],
    near: count[3],
    vehicles,
  };
}

/**
 * Collapse posts into bunches. `posts` are parsed posts with `route`, `ts` and
 * `vehicles`; a post sharing a vehicle with more than one open bunch joins them.
 */
function chainPosts(posts, chainMs = CHAIN_MS) {
  const byRoute = new Map();
  for (const p of [...posts].sort((a, b) => a.ts - b.ts)) {
    if (!byRoute.has(p.route)) byRoute.set(p.route, []);
    const list = byRoute.get(p.route);
    const hits = list.filter(
      (b) => p.ts - b.last <= chainMs && p.vehicles.some((v) => b.vehicles.has(v)),
    );
    const bunch = hits[0] ?? { route: p.route, posts: [], vehicles: new Set(), last: p.ts };
    if (!hits.length) list.push(bunch);
    for (const other of hits.slice(1)) {
      bunch.posts.push(...other.posts);
      for (const v of other.vehicles) bunch.vehicles.add(v);
      list.splice(list.indexOf(other), 1);
    }
    bunch.posts.push(p);
    for (const v of p.vehicles) bunch.vehicles.add(v);
    bunch.last = p.ts;
  }
  return [...byRoute.values()].flat();
}

async function fetchFeed(actor, since, cached) {
  const posts = new Map(cached.map((p) => [p.uri, p]));
  const newest = Math.max(0, ...cached.map((p) => p.ts));
  const refreshFrom = newest ? newest - REFRESH_MS : since;
  const seen = new Set();
  let cursor;
  let oldest = Infinity;
  do {
    const url = new URL(API);
    url.searchParams.set('actor', actor);
    url.searchParams.set('filter', 'posts_no_replies');
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(url).catch((e) => ({ ok: false, status: e.message }));
      if (res.ok) break;
      if (attempt === 5) throw new Error(`${actor}: HTTP ${res.status}`);
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
    const body = await res.json();
    for (const { post, reason } of body.feed) {
      if (reason || post.record.reply) continue;
      const ts = Date.parse(post.record.createdAt);
      oldest = Math.min(oldest, ts);
      seen.add(post.uri);
      posts.set(post.uri, { uri: post.uri, ts, text: post.record.text });
    }
    cursor = body.cursor;
  } while (cursor && oldest >= refreshFrom);
  for (const p of posts.values()) if (p.ts >= oldest && !seen.has(p.uri)) posts.delete(p.uri);
  return [...posts.values()].filter((p) => p.ts >= since).sort((a, b) => a.ts - b.ts);
}

const postUrl = (handle, uri) => `https://bsky.app/profile/${handle}/post/${uri.split('/').at(-1)}`;

function summarize(mode, raw, year) {
  const skipped = { notABunchPost: 0, noVehicleNumbers: 0 };
  const parsed = [];
  for (const p of raw) {
    const date = localDate(p.ts);
    if (date < `${year}-${START_DATE}` || date > `${year}-12-31`) continue;
    const facts = parsePost(mode, p.text);
    if (!facts) {
      skipped.notABunchPost += 1;
      continue;
    }
    if (!facts.vehicles.length) {
      skipped.noVehicleNumbers += 1;
      continue;
    }
    parsed.push({ ...facts, ts: p.ts, uri: p.uri, date });
  }
  const bunches = chainPosts(parsed)
    .map((b) => {
      // A bunch's size is the most vehicles any one post showed together, not
      // the union of everything that passed through it.
      const peak = [...b.posts].sort((x, y) => y.count - x.count || x.ts - y.ts)[0];
      const first = Math.min(...b.posts.map((p) => p.ts));
      return {
        route: b.route,
        ts: first,
        date: localDate(first),
        posts: b.posts.length,
        vehicles: peak.count,
        within: peak.within,
        near: peak.near,
        toward: peak.toward,
        numbers: peak.vehicles,
        uri: peak.uri,
        url: postUrl(HANDLES[mode], peak.uri),
      };
    })
    .filter((b) => !NOT_A_BUNCH[b.uri])
    .sort((a, b) => a.ts - b.ts);
  const daily = {};
  for (const b of bunches) daily[b.date] = (daily[b.date] ?? 0) + 1;
  return {
    account: HANDLES[mode],
    from: `${year}-${START_DATE}`,
    to: parsed.length ? localDate(Math.max(...parsed.map((p) => p.ts))) : null,
    posts: parsed.length,
    bunches: bunches.length,
    repeatPosts: parsed.length - bunches.length,
    skipped,
    removed: Object.entries(NOT_A_BUNCH).map(([uri, reason]) => ({ uri, reason })),
    daily,
    biggest: [...bunches].sort((a, b) => b.vehicles - a.vehicles || a.ts - b.ts).slice(0, 15),
  };
}

async function main() {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > -1 ? process.argv[i + 1] : fallback;
  };
  const year = Number(arg('year', 2026));
  const cacheDir = Path.resolve(
    arg('cache', process.env.WRAPPED_CACHE_DIR || Path.join(Os.tmpdir(), 'cta-wrapped-bunching')),
  );
  const out = Path.resolve(
    arg(
      'out',
      Path.join(
        __dirname,
        `../../../chicago-transit-alerts/scripts/wrapped/bunching-posts-${year}.json`,
      ),
    ),
  );
  Fs.mkdirSync(cacheDir, { recursive: true });
  // Midnight UTC is before local midnight; summarize() filters by local date.
  const since = Date.parse(`${year}-${START_DATE}T00:00:00Z`);
  const result = { schema_version: 1, year, generated_at: Date.now() };
  for (const [mode, handle] of Object.entries(HANDLES)) {
    const file = Path.join(cacheDir, `posts-${mode}-${year}.json`);
    const cached = Fs.existsSync(file) ? JSON.parse(Fs.readFileSync(file, 'utf8')) : [];
    const raw = await fetchFeed(handle, since, cached);
    Fs.writeFileSync(file, JSON.stringify(raw));
    result[mode] = summarize(mode, raw, year);
    const { posts, bunches, skipped } = result[mode];
    console.log(
      `${mode}: ${raw.length} posts read, ${posts} bunch posts, ${bunches} bunches`,
      skipped,
    );
  }
  Fs.writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
  console.log(`wrote ${out}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { parsePost, chainPosts, summarize, CHAIN_MS };
