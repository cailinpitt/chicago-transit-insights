#!/usr/bin/env node
require('../../src/shared/env');

const argv = require('minimist')(process.argv.slice(2));

const { names: routeNames, ghosts: ghostRoutes, allRoutes } = require('../../src/bus/routes');
const { detectBusGhosts } = require('../../src/bus/ghosts');
const { describeGhost } = require('../../src/shared/ghostFormat');
const { buildRollupThread } = require('../../src/shared/post');
const { resolveReplyRef } = require('../../src/shared/bluesky');
const { loadPattern } = require('../../src/bus/patterns');
const {
  expectedHeadwayMin,
  expectedTripMinutes,
  expectedActiveTrips,
  loadIndex,
} = require('../../src/shared/gtfs');
const { getBusObservations } = require('../../src/shared/observations');
const { loginBus, postText } = require('../../src/bus/bluesky');
const { runBin } = require('../../src/shared/runBin');
const { logDropSummary } = require('../../src/shared/ghostsLog');
const { recordMetaSignal, recordGhostEvent } = require('../../src/shared/history');
const { MISSING_ABS_THRESHOLD } = require('../../src/bus/ghosts');
const {
  loadGhostCancellations,
  summarizeFor,
  busDirectionMatcher,
  cancellationPhrase,
  recordGhostEvaluations,
} = require('../../src/shared/ghostCancellations');

const WINDOW_MS = 60 * 60 * 1000;

function abbreviateDirection(dir) {
  if (!dir) return '';
  const m = dir.match(/(North|South|East|West)bound/i);
  if (m) return `${m[1][0].toUpperCase()}B`;
  return dir;
}

function formatLine(event) {
  const name = routeNames[event.route];
  const title = name ? `Route ${event.route} (${name})` : `Route ${event.route}`;
  const dir = abbreviateDirection(event.direction);
  // Describe the *current* service: the parked-filtered, recent-window count.
  // describeGhost derives the counts and the headway from the same rounded
  // integers, so the "X of Y" and the headway always agree. (observedActive is
  // the older, full-window field — fall back to it for safety.)
  const observed = event.observedDisplay != null ? event.observedDisplay : event.observedActive;
  const { expectedShown, missingShown, pct, headwayPhrase } = describeGhost({
    expectedActive: event.expectedActive,
    observed,
    headway: event.headway,
  });
  const head = `🚌 ${title} ${dir} · ${missingShown} of ${expectedShown} missing (${pct}%)`;
  return [head, headwayPhrase, cancellationPhrase(event.cancellations, missingShown)]
    .filter(Boolean)
    .join(' · ');
}

function buildPostThread(events) {
  return buildRollupThread('👻 Ghost buses, past hour', events.map(formatLine));
}

async function main() {
  const index = loadIndex();
  // Shadow phase: detect across every route, but only post events for the
  // curated `ghostRoutes` list. Lets us compare what a wider rollout would
  // surface without flipping false positives live. Drop after a clean week.
  const ghostRouteSet = new Set(ghostRoutes);

  const now = Date.now();
  const sinceTs = now - WINDOW_MS;
  // Only warn about missing index entries for routes we actually saw run in
  // the window. CTA's GTFS feed omits Night Owl (N*) and seasonal/special
  // routes entirely (10, 19, 128, 130, …) — those are expected absences,
  // re-running fetch-gtfs won't help, and the noise drowns out real misses.
  const unindexed = allRoutes.filter(
    (r) => !index.routes[r] && getBusObservations(r, sinceTs).length > 0,
  );
  if (unindexed.length) {
    console.warn(
      `Routes missing from GTFS index but actively observed (will be skipped): ${unindexed.join(', ')} — re-run scripts/fetch-gtfs.js`,
    );
  }
  // Schedule lookup at the window midpoint — the 60-min window mostly covers
  // the prior wall-clock hour, so `now` would mis-bucket at rush-hour transitions.
  const lookupAt = new Date(now - WINDOW_MS / 2);

  // CTA-confirmed cancellations for the same route/direction/window: shown on
  // each post line, logged with every evaluation, and able to admit a
  // 2-missing deficit they back (cancellationBacked in src/bus/ghosts.js).
  const cx = loadGhostCancellations({ kind: 'bus', now, windowMs: WINDOW_MS });
  const cancellationsFor = (route, direction) =>
    summarizeFor(cx, route, busDirectionMatcher(direction));
  const drops = [];
  const allEvents = await detectBusGhosts({
    routes: allRoutes,
    getObservations: (route) => getBusObservations(route, sinceTs),
    getPattern: (pid) => loadPattern(pid),
    expectedHeadway: (route, pattern) => expectedHeadwayMin(route, pattern, lookupAt),
    expectedDuration: (route, pattern) => expectedTripMinutes(route, pattern, lookupAt),
    expectedActive: (route, pattern) => expectedActiveTrips(route, pattern, lookupAt),
    cancelledEquiv: (ctx) => cancellationsFor(ctx.route, ctx.direction)?.equivalent ?? null,
    onDrop: (d) => drops.push(d),
  });
  for (const e of allEvents) {
    e.cancellations = cancellationsFor(e.route, e.direction);
    if (e.cancellationBacked)
      console.log(
        `[cancellation-backed] ${e.route} ${e.direction}: ${e.missing.toFixed(1)} missing, ${e.cancellations.equivalent.toFixed(1)} cancelled`,
      );
  }

  const events = allEvents.filter((e) => ghostRouteSet.has(e.route));
  const shadow = allEvents.filter((e) => !ghostRouteSet.has(e.route));

  if (!argv['dry-run'] && !process.env.GHOSTS_DRY_RUN) {
    recordGhostEvaluations(
      [
        ...allEvents.map((e) => ({
          ...e,
          kind: 'bus',
          outcome: ghostRouteSet.has(e.route) ? 'fired' : 'shadow',
        })),
        ...drops
          .filter((d) => d.route && d.expectedActive != null)
          .map((d) => ({
            ...d,
            kind: 'bus',
            outcome: d.reason,
            cancellations: cancellationsFor(d.route, d.direction),
          })),
      ],
      now,
    );
  }

  if (shadow.length > 0) {
    console.log(`Shadow events (would-fire on routes outside curated list): ${shadow.length}`);
    for (const e of shadow) {
      console.log(
        `  [shadow] Route ${e.route} ${e.direction}: ${e.observedActive.toFixed(1)} observed vs ${e.expectedActive.toFixed(1)} expected (${e.missing.toFixed(1)} missing across ${e.snapshots} snapshots)`,
      );
    }
  }

  // Record sub-threshold near-miss signals for the meta-correlation roundup.
  for (const d of drops) {
    if (
      d.reason === 'below_abs_threshold' &&
      d.route &&
      d.missing != null &&
      d.missing >= MISSING_ABS_THRESHOLD * 0.5
    ) {
      recordMetaSignal({
        kind: 'bus',
        line: d.route,
        direction: d.direction || null,
        source: 'ghost',
        severity: Math.min(1, d.missing / MISSING_ABS_THRESHOLD),
        detail: { observed: d.observedActive, expected: d.expectedActive, missing: d.missing },
        posted: false,
      });
    }
  }

  if (events.length === 0) {
    console.log('No ghost bus events meet the threshold, staying silent');
    logDropSummary(drops, 'bus');
    return;
  }

  // Posted ghosts get full-strength meta_signals so roundup picks them up too.
  for (const e of events) {
    recordMetaSignal({
      kind: 'bus',
      line: e.route,
      direction: e.direction || null,
      source: 'ghost',
      severity: 1.0,
      detail: { observed: e.observedActive, expected: e.expectedActive, missing: e.missing },
      posted: true,
    });
  }

  for (const e of events) {
    console.log(
      `  Route ${e.route} ${e.direction}: ${e.observedActive.toFixed(1)} observed vs ${e.expectedActive.toFixed(1)} expected (${e.missing.toFixed(1)} missing across ${e.snapshots} snapshots)`,
    );
  }

  const posts = buildPostThread(events);
  if (!posts || posts.length === 0) {
    console.log('No lines fit under the post limit, skipping');
    return;
  }

  if (argv['dry-run'] || process.env.GHOSTS_DRY_RUN) {
    for (let i = 0; i < posts.length; i++) {
      console.log(`\n--- DRY RUN post ${i + 1}/${posts.length} ---\n${posts[i].text}`);
    }
    return;
  }

  const agent = await loginBus();
  let replyRef = null;
  let eventCursor = 0;
  const ts = Date.now();
  for (let i = 0; i < posts.length; i++) {
    const result = await postText(agent, posts[i].text, replyRef);
    console.log(`Posted ${i + 1}/${posts.length}: ${result.url}`);
    // Each post covers `lineCount` events from the worst-first list. Record
    // a ghost_events row per route so the related-quotes sweep can attach
    // this post to any matching alert/roundup thread.
    const slice = events.slice(eventCursor, eventCursor + posts[i].lineCount);
    for (const e of slice) {
      recordGhostEvent({
        kind: 'bus',
        route: e.route,
        direction: e.direction || null,
        observed: e.observedActive,
        expected: e.expectedActive,
        missing: e.missing,
        postUri: result.uri,
        ts,
      });
    }
    eventCursor += posts[i].lineCount;
    if (i < posts.length - 1) replyRef = await resolveReplyRef(agent, result.uri);
  }
}

module.exports = { formatLine };

if (require.main === module) {
  runBin(main);
}
