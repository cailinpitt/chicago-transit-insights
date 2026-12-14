// CTA GTFS-realtime (VehiclePositions + TripUpdates), one feed covering bus and
// rail. Bus/Train Tracker stay the position source for detection (they carry
// pid/pdist and destination/nextStaNm, which this feed lacks); this client is
// for what only GTFS-rt has: trip cancellations and trip_id binding.
// docs/CTA_GTFS_RT.md.

const {
  fetchFeed,
  nonProtobufError,
  longToNum,
  secondsToMs,
  relName,
  TRIP_REL,
} = require('./gtfsRt');

const BASE = 'https://transitdata.transitchicago.com/GtfsRealtime';

// GTFS rail route_id → Train Tracker line code used everywhere else.
const RAIL_ROUTE_TO_LINE = {
  Red: 'red',
  Blue: 'blue',
  Brn: 'brn',
  G: 'g',
  Org: 'org',
  P: 'p',
  Pink: 'pink',
  Y: 'y',
};

function routeOf(routeId) {
  if (routeId == null) return { kind: null, route: null };
  const line = RAIL_ROUTE_TO_LINE[routeId];
  return line ? { kind: 'train', route: line } : { kind: 'bus', route: String(routeId) };
}

// Bus detours ship a shortened trip_id ('44368020') with the static id in
// modified_trip.affected_trip_id ('6820044368020'), and some bus cancellations
// carry only the affected id. The static id is the one schedules join on.
function canonicalTripId(trip) {
  return trip?.modifiedTrip?.affectedTripId || trip?.tripId || null;
}

function tripFields(trip) {
  const { kind, route } = routeOf(trip?.routeId);
  return {
    kind,
    route,
    tripId: canonicalTripId(trip),
    feedTripId: trip?.tripId || null,
    startTime: trip?.startTime || null,
    startDate: trip?.startDate || null,
    // protobufjs serves proto defaults (0) for absent fields from the prototype;
    // CTA sends direction_id for rail only, so require it on the wire.
    directionId: trip && Object.hasOwn(trip, 'directionId') ? trip.directionId : null,
    scheduleRelationship: relName(TRIP_REL, trip?.scheduleRelationship) || 'SCHEDULED',
  };
}

function parseVehicle(entity) {
  const v = entity?.vehicle;
  if (!v?.trip) return null;
  const pos = v.position || {};
  return {
    ...tripFields(v.trip),
    // Bus number (= Bus Tracker vid) or train run number (= Train Tracker rn).
    vehicleId: v.vehicle?.id ?? null,
    lat: Number.isFinite(pos.latitude) ? pos.latitude : null,
    lon: Number.isFinite(pos.longitude) ? pos.longitude : null,
    bearing: Number.isFinite(pos.bearing) ? pos.bearing : null,
    stopId: v.stopId || null,
    // Trains are stamped with the feed time, not the fix time.
    ts: secondsToMs(longToNum(v.timestamp)),
  };
}

// Predicted time (ms) of one stop_time_update; protobufjs defaults absent
// fields, so require them on the wire.
function stopTimeMs(stu) {
  for (const ev of [stu?.arrival, stu?.departure])
    if (ev && Object.hasOwn(ev, 'time')) return secondsToMs(longToNum(ev.time));
  return null;
}

function predictedStop(stu) {
  const timeMs = stopTimeMs(stu);
  return stu?.stopId && timeMs ? { stopId: String(stu.stopId), timeMs } : null;
}

function parseTripUpdate(entity) {
  const tu = entity?.tripUpdate;
  if (!tu?.trip) return null;
  const stus = tu.stopTimeUpdate || [];
  return {
    ...tripFields(tu.trip),
    vehicleId: tu.vehicle?.id ?? null,
    hasPredictions: stus.some((s) => s.arrival?.time != null || s.departure?.time != null),
    stopUpdates: stus.length,
    nextStop: predictedStop(stus[0]),
    finalStop: predictedStop(stus[stus.length - 1]),
    ts: secondsToMs(longToNum(tu.timestamp)),
  };
}

async function fetchCtaFeed(name) {
  const key = process.env.CTA_GTFS_RT_KEY;
  if (!key) throw new Error('CTA_GTFS_RT_KEY is not set');
  return fetchFeed({
    url: `${BASE}/${name}.pb`,
    params: { key },
    feed: `cta-rt:${name === 'VehiclePositions' ? 'vehicles' : 'trips'}`,
    label: `CTA GTFS-rt ${name}`,
    check: nonProtobufError,
  });
}

function parseFeed(feed, parse) {
  return {
    headerTs: secondsToMs(longToNum(feed.header?.timestamp)),
    items: (feed.entity || []).map(parse).filter((x) => x?.kind),
  };
}

async function getCtaVehiclePositions() {
  const { headerTs, items } = parseFeed(await fetchCtaFeed('VehiclePositions'), parseVehicle);
  return { headerTs, vehicles: items };
}

async function getCtaTripUpdates() {
  const { headerTs, items } = parseFeed(await fetchCtaFeed('TripUpdates'), parseTripUpdate);
  return { headerTs, tripUpdates: items };
}

module.exports = {
  BASE,
  RAIL_ROUTE_TO_LINE,
  routeOf,
  canonicalTripId,
  parseVehicle,
  parseTripUpdate,
  parseFeed,
  getCtaVehiclePositions,
  getCtaTripUpdates,
};
