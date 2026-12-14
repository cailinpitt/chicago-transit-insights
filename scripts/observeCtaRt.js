#!/usr/bin/env node
// Polls CTA's GTFS-realtime VehiclePositions + TripUpdates every 30s (two ticks
// per cron firing) and records trip cancellations, vehicle→trip bindings, and a
// per-poll health/agreement row. Positions are NOT written to observations:
// Bus/Train Tracker stay the position source. Separate key (CTA_GTFS_RT_KEY),
// so this is off the Bus Tracker 100k/day budget. docs/CTA_GTFS_RT.md.

require('../src/shared/env');

const { setup, runBin } = require('../src/shared/runBin');
const { runTicks: runTicksShared } = require('../src/shared/runTicks');

const TICK_INTERVAL_MS = 30 * 1000;
const TICKS_PER_RUN = 2;

async function defaultTick() {
  const { getCtaVehiclePositions, getCtaTripUpdates } = require('../src/shared/ctaRt');
  const { recordCtaRtPoll, readTrackerSnapshot } = require('../src/shared/ctaRtStore');
  const { schedTrip, railStopTimes } = require('../src/shared/gtfs');
  const { trainDelaySamples, recordTrainDelays } = require('../src/shared/trainDelays');

  // The cancellations live in TripUpdates; a vehicle-feed failure only costs
  // revocation checks and the agreement row for this tick.
  const { headerTs, tripUpdates } = await getCtaTripUpdates();
  let vehicles = [];
  try {
    ({ vehicles } = await getCtaVehiclePositions());
  } catch (e) {
    console.warn(`observe-cta-rt: VehiclePositions failed: ${e.message}`);
  }
  const now = Date.now();
  const { canceled, revoked } = recordCtaRtPoll(
    { now, feedTs: headerTs, vehicles, tripUpdates, tracker: readTrackerSnapshot(now) },
    { resolveTrip: schedTrip },
  );
  let delays = 0;
  try {
    delays = recordTrainDelays(
      trainDelaySamples({ tripUpdates, vehicles, stopTimes: railStopTimes }),
      now,
    );
  } catch (e) {
    console.warn(`observe-cta-rt: train delays failed: ${e.message}`);
  }
  console.log(
    `observe-cta-rt: ${vehicles.length} vehicles, ${tripUpdates.length} trip updates, ${canceled} canceled, ${revoked} revoked, ${delays} train delays`,
  );
}

function runTicks({
  tick = defaultTick,
  ticksPerRun = TICKS_PER_RUN,
  intervalMs = TICK_INTERVAL_MS,
  ...rest
} = {}) {
  return runTicksShared({ tick, ticksPerRun, intervalMs, label: 'observe-cta-rt', ...rest });
}

async function main() {
  setup();
  await runTicks();
}

if (require.main === module) {
  runBin(main);
}

module.exports = { runTicks, TICK_INTERVAL_MS, TICKS_PER_RUN };
