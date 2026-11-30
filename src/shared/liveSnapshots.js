// Live positions for detectors, videos and speedmaps come from the database,
// not the APIs. observe-trains (every 15s) and observe-buses (every 30s) are the
// only jobs that poll Train Tracker / Bus Tracker for positions; everything else
// reads the newest snapshot they recorded. One Train Tracker call returns every
// line, so a job polling its own line paid a full call for a fraction of it.
//
// A snapshot older than MAX_STALE_MS means the observer has stopped: these
// throw rather than hand back old positions as if they were live.

const { getLatestTrainSnapshot, getLatestBusSnapshot } = require('./observations');

const MAX_STALE_MS = 2 * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stale(what, observer, maxStaleMs) {
  return new Error(
    `No ${what} snapshot recorded in the last ${Math.round(maxStaleMs / 1000)}s — is ${observer} running?`,
  );
}

// { trains, snapshotTs } for the newest multi-line train poll, optionally
// limited to `lines`. Trains have the shape getAllTrainPositions returns.
function latestTrains(
  lines = null,
  { includeApprox = false, maxStaleMs = MAX_STALE_MS, now } = {},
) {
  const snap = getLatestTrainSnapshot({ includeApprox, maxStaleMs, now });
  if (!snap) throw stale('train', 'observe-trains', maxStaleMs);
  if (!lines) return snap;
  const want = new Set(lines);
  return { ...snap, trains: snap.trains.filter((t) => want.has(t.line)) };
}

// Drop-in for detectors that only need the trains.
function getLatestTrainPositions(lines = null, opts = {}) {
  return latestTrains(lines, opts).trains;
}

// { vehicles, snapshotTs } for the newest bus poll that saw any of `routes`.
// Vehicles have the shape getVehicles returns (minus `delayed`).
function latestBuses(routes, { maxStaleMs = MAX_STALE_MS, now = Date.now() } = {}) {
  const snap = getLatestBusSnapshot(routes, maxStaleMs, now);
  if (!snap) throw stale(`bus (route ${routes.join(', ')})`, 'observe-buses', maxStaleMs);
  return snap;
}

// For capture loops: wait `waitMs`, then return the first snapshot newer than
// `lastTs`, rechecking every `retryMs` while the observer hasn't written one
// yet. Null when none arrives in time (the caller skips that tick). Frames are
// spaced by the observer's real cadence, which the renderers assume.
async function nextSnapshot(
  read,
  lastTs,
  { waitMs, retryMs = 3000, retries = 5, wait = sleep } = {},
) {
  await wait(waitMs);
  for (let i = 0; ; i++) {
    const snap = read();
    if (snap.snapshotTs > lastTs) return snap;
    if (i >= retries) return null;
    await wait(retryMs);
  }
}

module.exports = {
  MAX_STALE_MS,
  latestTrains,
  getLatestTrainPositions,
  latestBuses,
  nextSnapshot,
};
