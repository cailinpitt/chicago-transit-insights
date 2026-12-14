// Service-cut heads-up: CTA has already cancelled a large share of a rail
// line's upcoming departures (GTFS-realtime, published up to ~1 h ahead).
// Forward-looking, unlike every other detector. Pure; wiring in
// bin/train/pulse.js#runServiceCuts. Every episode is recorded at
// MIN_CANCELLED/MIN_SHARE; posting needs the stricter POST_* bar (chosen from
// the Dec 7–13 review: ~10 a week instead of ~37).

const { haversineFt } = require('../shared/geo');

const MIN_CANCELLED = 3;
const MIN_SHARE = 0.3;
const LOOKAHEAD_SEC = 60 * 60;
const POST_MIN_CANCELLED = 4;
const POST_MIN_SHARE = 0.4;

const meetsPostBar = (cut) => cut.cancelled >= POST_MIN_CANCELLED && cut.share >= POST_MIN_SHARE;

// departures: [{ tripId, directionId, startSec }] scheduled to leave in the
// lookahead window (gtfs.scheduledTrainDepartures). cancelledTripIds: Set of
// confirmed cancellations. Only cancellations of trips in the window count, so
// the share is always "N of the M scheduled".
function detectServiceCuts({
  departures,
  cancelledTripIds,
  minCancelled = MIN_CANCELLED,
  minShare = MIN_SHARE,
}) {
  const byDir = new Map();
  for (const d of departures || []) {
    const key = d.directionId ?? null;
    if (!byDir.has(key)) byDir.set(key, []);
    byDir.get(key).push(d);
  }
  const cuts = [];
  for (const [directionId, trips] of byDir) {
    const cancelled = trips.filter((t) => cancelledTripIds.has(t.tripId));
    const share = cancelled.length / trips.length;
    if (cancelled.length < minCancelled || share < minShare) continue;
    cuts.push({
      directionId,
      scheduled: trips.length,
      cancelled: cancelled.length,
      share,
      cancelledTripIds: cancelled.map((t) => t.tripId),
    });
  }
  return cuts;
}

// "2:45 PM" from service-day seconds (25:10 → 1:10 AM).
function clockLabel(sec) {
  const m = Math.floor((((sec % 86400) + 86400) % 86400) / 60);
  const h24 = Math.floor(m / 60);
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(m % 60).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
}

// Name of the station on `line` nearest `point` (a direction's terminal).
function nearestStationName(stations, line, point) {
  if (!point) return null;
  let best = null;
  let bestFt = Infinity;
  for (const s of stations) {
    if (!s.lines?.includes(line)) continue;
    const ft = haversineFt(point, s);
    if (ft < bestFt) {
      bestFt = ft;
      best = s;
    }
  }
  return best?.name ?? null;
}

// The would-be post. `towards` is the terminal name for bi-directional lines,
// null for loop lines (one GTFS direction covering the round trip).
function buildServiceCutText({ lineName, emoji, towards, cut, fromSec, toSec }) {
  const where = towards ? `${lineName} Line trains toward ${towards}` : `${lineName} Line trips`;
  return (
    `${emoji} Service cut ahead: CTA has cancelled ${cut.cancelled} of the ${cut.scheduled} ` +
    `${where} scheduled to depart ${clockLabel(fromSec)}–${clockLabel(toSec)}. ` +
    'Expect longer waits than usual.'
  );
}

module.exports = {
  MIN_CANCELLED,
  MIN_SHARE,
  LOOKAHEAD_SEC,
  POST_MIN_CANCELLED,
  POST_MIN_SHARE,
  meetsPostBar,
  detectServiceCuts,
  clockLabel,
  nearestStationName,
  buildServiceCutText,
};
