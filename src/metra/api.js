const {
  fetchFeed: fetchGtfsRt,
  longToNum,
  secondsToMs,
  relName,
  translatedText,
  TRIP_REL,
  STOP_REL,
  ALERT_CAUSE,
  ALERT_EFFECT,
} = require('../shared/gtfsRt');
const { recordMetraObservations, recordMetraTripUpdates } = require('../shared/observations');

// Metra GTFS-realtime feeds. Protocol Buffers (GTFS-rt v2.0), refreshed ~30s,
// authenticated with an `api_token` query param. The old JSON API at
// gtfsapi.metrarail.com was retired 2025-11-01 — this is the current host.
const BASE = 'https://gtfspublic.metrarr.com/gtfs/public';

async function fetchFeed(path) {
  if (!process.env.METRA_API_KEY) throw new Error('METRA_API_KEY is not set');
  return fetchGtfsRt({
    url: `${BASE}/${path}`,
    params: { api_token: process.env.METRA_API_KEY },
    feed: `metra:${path}`,
    label: `Metra ${path}`,
  });
}

// --- Normalizers (pure; one per feed entity type) ---

function parsePosition(entity) {
  const v = entity.vehicle;
  if (!v) return null;
  const trip = v.trip || {};
  const pos = v.position || {};
  return {
    tripId: trip.tripId ?? null,
    routeId: trip.routeId ?? null,
    startTime: trip.startTime ?? null,
    startDate: trip.startDate ?? null,
    scheduleRelationship: relName(TRIP_REL, trip.scheduleRelationship),
    label: v.vehicle?.label ?? null,
    vehicleId: v.vehicle?.id ?? null,
    lat: Number.isFinite(pos.latitude) ? pos.latitude : null,
    lon: Number.isFinite(pos.longitude) ? pos.longitude : null,
    bearing: Number.isFinite(pos.bearing) ? pos.bearing : null,
    // Epoch ms, like Bus Tracker; the feed sends seconds.
    ts: secondsToMs(longToNum(v.timestamp)),
  };
}

function parseTripUpdate(entity) {
  const tu = entity.tripUpdate;
  if (!tu) return null;
  const trip = tu.trip || {};
  return {
    tripId: trip.tripId ?? null,
    routeId: trip.routeId ?? null,
    startTime: trip.startTime ?? null,
    startDate: trip.startDate ?? null,
    scheduleRelationship: relName(TRIP_REL, trip.scheduleRelationship),
    label: tu.vehicle?.label ?? null,
    vehicleId: tu.vehicle?.id ?? null,
    timestamp: longToNum(tu.timestamp),
    stopUpdates: (tu.stopTimeUpdate || []).map((s) => ({
      stopSequence: Number.isFinite(s.stopSequence) ? s.stopSequence : null,
      stopId: s.stopId ?? null,
      scheduleRelationship: relName(STOP_REL, s.scheduleRelationship),
      arrivalTime: longToNum(s.arrival?.time),
      departureTime: longToNum(s.departure?.time),
      // Either side may carry the delay; arrival wins when both present.
      delay: s.arrival?.delay ?? s.departure?.delay ?? null,
    })),
  };
}

function parseAlert(entity) {
  const a = entity.alert;
  if (!a) return null;
  return {
    id: entity.id ?? null,
    informedEntities: (a.informedEntity || []).map((e) => ({
      agencyId: e.agencyId ?? null,
      routeId: e.routeId ?? null,
      stopId: e.stopId ?? null,
      tripId: e.trip?.tripId ?? null,
    })),
    cause: relName(ALERT_CAUSE, a.cause),
    effect: relName(ALERT_EFFECT, a.effect),
    url: translatedText(a.url),
    header: translatedText(a.headerText),
    description: translatedText(a.descriptionText),
    activePeriod: (a.activePeriod || []).map((p) => ({
      start: longToNum(p.start),
      end: longToNum(p.end),
    })),
  };
}

// --- Public fetchers (mirror src/train/api.js: record to the DB by default;
// pass {record:false} for diagnostic fetches that shouldn't write). ---

async function getMetraPositions({ record = true } = {}) {
  const feed = await fetchFeed('positions');
  const positions = (feed.entity || []).map(parsePosition).filter(Boolean);
  if (record) recordMetraObservations(positions);
  return positions;
}

async function getMetraTripUpdates({ record = true } = {}) {
  const feed = await fetchFeed('tripupdates');
  const updates = (feed.entity || []).map(parseTripUpdate).filter(Boolean);
  if (record) recordMetraTripUpdates(updates);
  return updates;
}

async function getMetraAlerts() {
  const feed = await fetchFeed('alerts');
  return (feed.entity || []).map(parseAlert).filter(Boolean);
}

module.exports = {
  BASE,
  getMetraPositions,
  getMetraTripUpdates,
  getMetraAlerts,
  // Exposed for unit tests so feeds can be decoded from a fixture buffer without
  // hitting the network.
  parsePosition,
  parseTripUpdate,
  parseAlert,
};
