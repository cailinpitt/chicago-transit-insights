// CTA-confirmed trip cancellations (GTFS-realtime) matched to detector groups:
// the hourly ghosts (docs/GHOSTING.md) and gap posts (docs/GAPS.md). Display +
// evidence only: no detector's firing depends on it (plan-12-4-26.md).

const {
  chicagoServiceDate,
  serviceSecondsOfDay,
  cancelledActiveEquivalent,
  getCancellationsByRoute,
  isCtaRtFeedHealthy,
} = require('./ctaRtStore');

// The ghost window [now - windowMs, now] on the service-day clock. Null when
// it straddles the 3 AM service-day rollover (owl hours; rare and skippable).
function ghostWindow(now, windowMs) {
  const fromSec = serviceSecondsOfDay(now - windowMs);
  const toSec = serviceSecondsOfDay(now);
  if (!(toSec > fromSec)) return null;
  return { serviceDate: chicagoServiceDate(now), fromSec, toSec };
}

// Bus Tracker labels directions "Northbound"; GTFS trips.txt says "North".
function busDirectionMatcher(direction) {
  const base = String(direction || '')
    .replace(/bound$/i, '')
    .trim()
    .toLowerCase();
  if (!base) return () => true;
  return (c) => String(c.direction || '').toLowerCase() === base;
}

// directionId null = line-wide (loop lines ship a single GTFS direction).
function trainDirectionMatcher(directionId) {
  if (directionId == null) return () => true;
  return (c) => c.directionId === directionId;
}

// Cancelled trips scheduled to be running at some point in the window, and
// their vehicles-in-service equivalent (same unit as expectedActive).
function matchCancellations(cancellations, win, matchesDirection = () => true) {
  const hits = (cancellations || []).filter(
    (c) =>
      c.startSec != null &&
      c.endSec != null &&
      c.startSec < win.toSec &&
      c.endSec > win.fromSec &&
      matchesDirection(c),
  );
  return {
    trips: hits.length,
    equivalent: cancelledActiveEquivalent(hits, win.fromSec, win.toSec),
  };
}

// One load per detector run. Null when the feed wasn't watched continuously
// over the window: then "no cancellations" would be a false claim.
function loadGhostCancellations({ kind, now, windowMs }, deps = {}) {
  const {
    healthy = () => isCtaRtFeedHealthy(now, windowMs),
    byRoute = (serviceDate) => getCancellationsByRoute({ kind, serviceDate }),
  } = deps;
  const win = ghostWindow(now, windowMs);
  if (!win) return null;
  try {
    if (!healthy()) return null;
    return { win, byRoute: byRoute(win.serviceDate) };
  } catch (e) {
    console.warn(`ghost cancellations unavailable: ${e.message}`);
    return null;
  }
}

function summarizeFor(ctx, route, matchesDirection) {
  if (!ctx) return null;
  return matchCancellations(ctx.byRoute.get(String(route)), ctx.win, matchesDirection);
}

// Suffix for a ghost post line; null leaves the line unchanged. Splits the
// missing count into cancelled vs unannounced using the cancellations'
// vehicles-in-service equivalent (same unit as "missing"), not a raw trip
// count: a trip that only touched the hour's edge would otherwise count whole.
function cancellationPhrase(summary, missingShown) {
  if (!summary) return null;
  const cancelled = Math.min(Math.round(summary.equivalent || 0), missingShown);
  if (summary.trips === 0 || cancelled === 0) return 'none cancelled by CTA';
  if (cancelled === missingShown)
    return missingShown === 1 ? 'cancelled by CTA' : `all ${missingShown} cancelled by CTA`;
  return `${cancelled} cancelled by CTA, ${missingShown - cancelled} unannounced`;
}

// How many confirmed cancellations on `route` in the matched direction were
// scheduled to be running at `now` (their trip window covers it). Null when the
// GTFS-rt feed wasn't polled continuously for the last 10 min, so a count is
// never shown from stale data.
function cancelledRunningNow({ kind, route, matchesDirection = () => true, now }, deps = {}) {
  const {
    healthy = () => isCtaRtFeedHealthy(now, 10 * 60 * 1000),
    byRoute = (serviceDate) => getCancellationsByRoute({ kind, serviceDate }),
  } = deps;
  try {
    if (!healthy()) return null;
    const sec = serviceSecondsOfDay(now);
    return (byRoute(chicagoServiceDate(now)).get(String(route)) || []).filter(
      (c) =>
        c.startSec != null &&
        c.endSec != null &&
        c.startSec <= sec &&
        sec < c.endSec &&
        matchesDirection(c),
    ).length;
  } catch (e) {
    console.warn(`cancellations unavailable: ${e.message}`);
    return null;
  }
}

function recordGhostEvaluations(rows, now = Date.now()) {
  if (rows.length === 0) return;
  try {
    const db = require('./history').getDb();
    const insert = db.prepare(`
      INSERT INTO ghost_evaluations
        (ts, kind, route, direction, outcome, expected_active, observed_active, missing,
         snapshots, stddev, cancelled_trips, cancelled_equiv)
      VALUES (@ts, @kind, @route, @direction, @outcome, @expectedActive, @observedActive,
              @missing, @snapshots, @stddev, @cancelledTrips, @cancelledEquiv)
    `);
    db.transaction(() => {
      for (const r of rows)
        insert.run({
          ts: now,
          kind: r.kind,
          route: String(r.route),
          direction: r.direction ?? null,
          outcome: r.outcome,
          expectedActive: r.expectedActive ?? null,
          observedActive: r.observedActive ?? null,
          missing: r.missing ?? null,
          snapshots: r.snapshots ?? null,
          stddev: r.stddev ?? null,
          cancelledTrips: r.cancellations?.trips ?? null,
          cancelledEquiv: r.cancellations?.equivalent ?? null,
        });
    })();
  } catch (e) {
    console.warn(`recordGhostEvaluations failed: ${e.message}`);
  }
}

module.exports = {
  ghostWindow,
  busDirectionMatcher,
  trainDirectionMatcher,
  matchCancellations,
  loadGhostCancellations,
  summarizeFor,
  cancellationPhrase,
  cancelledRunningNow,
  recordGhostEvaluations,
};
