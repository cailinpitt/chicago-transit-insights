// Train schedule adherence: minutes late (+) / early (−) for a Train Tracker
// train, via the trip CTA's GTFS-realtime feed says its run is on
// (cta_vehicle_trips) and that trip's scheduled stop curve (sched_rail_stops).
// The bus analog is scheduleDeviationMin in src/shared/gtfs.js. Null whenever
// the train can't be placed confidently; callers then omit it.

const { railStopsForTrip, railDeviationMin } = require('../shared/gtfs');
const { getVehicleTrip, serviceSecondsOfDay } = require('../shared/ctaRtStore');
const { MAX_EARLY_SEC } = require('../shared/trainDelays');

function trainScheduleDeviationMin(
  train,
  now = Date.now(),
  { getTrip = getVehicleTrip, getStops = railStopsForTrip } = {},
) {
  if (!train?.rn || !train.line) return null;
  try {
    const trip = getTrip({ kind: 'train', vehicleId: train.rn, route: train.line, now });
    if (!trip) return null;
    const dev = railDeviationMin(getStops(trip.tripId), train, serviceSecondsOfDay(now));
    // Far "early" means CTA tagged the run with a later trip (trainDelays.js).
    return dev != null && dev < -MAX_EARLY_SEC / 60 ? null : dev;
  } catch (e) {
    console.warn(`train adherence unavailable: ${e.message}`);
    return null;
  }
}

module.exports = { trainScheduleDeviationMin };
