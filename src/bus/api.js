const axios = require('axios');
const { recordBusObservations, getLatestBusSnapshot } = require('../shared/observations');
const { withRetry } = require('../shared/retry');
const { trackFetch } = require('../shared/feedFetches');
const { chicagoWallTime } = require('../shared/chicagoTime');

const BUS_BASE = 'https://www.ctabustracker.com/bustime/api/v3';

function busTrackerError(res) {
  const err = res?.data?.['bustime-response']?.error;
  if (!err) return null;
  const fatal = (Array.isArray(err) ? err : [err]).filter(
    (e) => !/no data found/i.test(e.msg || ''),
  );
  return fatal.length > 0 ? fatal.map((e) => e.msg).join('; ') : null;
}

async function get(endpoint, params) {
  // Each attempt is one Bus Tracker request against the daily key limit, so
  // it's recorded inside the retry. Errors Bus Tracker returns in a 200 body
  // (other than the benign "no data found") count as failures.
  const { data } = await withRetry(
    () =>
      trackFetch(
        `bus:${endpoint}`,
        () =>
          axios.get(`${BUS_BASE}/${endpoint}`, {
            params: { key: process.env.CTA_BUS_KEY, format: 'json', ...params },
            timeout: 15000,
          }),
        { check: busTrackerError },
      ),
    { label: `CTA bus ${endpoint}` },
  );
  const body = data['bustime-response'];
  if (body.error) {
    // "No data found" just means a route has no active vehicles (e.g. express
    // routes off-peak); other routes in the batch still return data.
    const errors = Array.isArray(body.error) ? body.error : [body.error];
    const fatal = errors.filter((e) => !/no data found/i.test(e.msg || ''));
    const benign = errors.filter((e) => /no data found/i.test(e.msg || ''));
    if (benign.length > 0) {
      console.log(`CTA ${endpoint}: no data for ${benign.map((e) => e.rt).join(', ')}`);
    }
    if (fatal.length > 0) {
      throw new Error(`CTA ${endpoint}: ${JSON.stringify(fatal)}`);
    }
  }
  return body;
}

function parseVehicle(v) {
  return {
    vid: v.vid,
    route: v.rt,
    // Stringified to match what the snapshot cache returns from SQLite, so
    // strict-equality filters (e.g. bunchingVideo's pid match) work whether
    // the caller hit the cache or a fresh API call.
    pid: v.pid != null ? String(v.pid) : null,
    lat: parseFloat(v.lat),
    lon: parseFloat(v.lon),
    heading: parseInt(v.hdg, 10),
    pdist: v.pdist,
    destination: v.des,
    delayed: v.dly,
    // Schedule anchor: `stst` is the trip's scheduled start as seconds since
    // midnight of its service day, `stsd` the service date (YYYY-MM-DD). Together
    // with `route` they identify the exact GTFS trip this bus is running (its
    // first-stop departure_time == stst), which is what schedule-adherence
    // (scheduleDeviationMin) keys off of. `tatripid` is CTA's internal trip id —
    // captured for completeness but NOT a GTFS trip_id (no direct join).
    schedStartSec: v.stst != null && v.stst !== '' ? Number(v.stst) : null,
    schedStartDate: v.stsd || null,
    tatripid: v.tatripid != null ? String(v.tatripid) : null,
    tmstmp: parseBusTime(v.tmstmp),
  };
}

// CTA's "20260415 15:52:13" America/Chicago wall-time strings.
function parseBusTime(s) {
  const [d, t] = s.split(' ');
  const [h, mi, se] = t.split(':').map(Number);
  return chicagoWallTime(+d.slice(0, 4), +d.slice(4, 6), +d.slice(6, 8), h, mi, se);
}

async function getVehicles(routes, { record = true } = {}) {
  if (routes.length === 0) return [];
  // API caps at 10 routes per call.
  const chunks = [];
  for (let i = 0; i < routes.length; i += 10) chunks.push(routes.slice(i, i + 10));

  const results = [];
  for (const chunk of chunks) {
    const body = await get('getvehicles', { rt: chunk.join(','), tmres: 's' });
    for (const v of body.vehicle || []) results.push(parseVehicle(v));
  }
  // Single-route diagnostic fetches (timelapse, speedmap) pass record:false so
  // they don't pollute getLatestBusSnapshot's MAX(ts) with a partial-route tick.
  if (record) recordBusObservations(results);
  return results;
}

async function getPattern(pid) {
  const body = await get('getpatterns', { pid });
  const ptr = body.ptr?.[0];
  if (!ptr) throw new Error(`No pattern returned for pid ${pid}`);
  return {
    pid: ptr.pid,
    direction: ptr.rtdir,
    lengthFt: ptr.ln,
    points: ptr.pt.map((p) => ({
      seq: p.seq,
      lat: p.lat,
      lon: p.lon,
      type: p.typ,
      stopId: p.stpid,
      stopName: p.stpnm,
      pdist: p.pdist,
    })),
  };
}

// `prdctdn` is a string and may be "DUE" or "DLY" rather than a number.
async function getPredictions({ stpid, vid, rt, top }) {
  const params = {};
  if (stpid) params.stpid = Array.isArray(stpid) ? stpid.join(',') : stpid;
  if (vid) params.vid = Array.isArray(vid) ? vid.join(',') : vid;
  if (rt) params.rt = Array.isArray(rt) ? rt.join(',') : rt;
  if (top) params.top = top;
  const body = await get('getpredictions', params);
  return body.prd || [];
}

// Returns `{ vehicles, now, source }`. The default 90s maxStaleMs is
// sized to cover the 30s observeBuses cadence with two missed ticks of slack — bunching/gaps/pulse
// always hit the cache, so observeBuses is the only API call site for the
// "all routes" workload. The per-vehicle 3-min staleness gate inside the
// detectors still drops individual stale buses.
async function getVehiclesCachedOrFresh(routes, { maxStaleMs = 90 * 1000 } = {}) {
  const cached = getLatestBusSnapshot(routes, maxStaleMs);
  if (cached && cached.vehicles.length > 0) {
    return { vehicles: cached.vehicles, now: new Date(cached.snapshotTs), source: 'cache' };
  }
  const vehicles = await getVehicles(routes);
  return { vehicles, now: new Date(), source: 'fetch' };
}

module.exports = {
  getVehicles,
  getVehiclesCachedOrFresh,
  getPattern,
  getPredictions,
  parseBusTime,
};
