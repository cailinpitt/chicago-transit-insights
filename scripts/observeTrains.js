#!/usr/bin/env node
// The only job that polls Train Tracker for positions: every 15s, four ticks
// per cron firing (cron's minimum granularity is 1 minute).
// recordTrainObservations is invoked by getAllTrainPositions. Detectors, videos
// and speedmaps read what this records (src/shared/liveSnapshots.js); 15s is
// the videos' frame cadence.

require('../src/shared/env');

const { setup, runBin } = require('../src/shared/runBin');
const { getAllTrainPositions } = require('../src/train/api');
const { runTicks: runTicksShared } = require('../src/shared/runTicks');

const TICK_INTERVAL_MS = 15 * 1000;
const TICKS_PER_RUN = 4;

async function defaultTick() {
  try {
    const trains = await getAllTrainPositions();
    console.log(`observe-trains: recorded ${trains.length} trains`);
  } catch (e) {
    console.warn(`observe-trains: getAllTrainPositions failed: ${e.message}`);
  }
}

function runTicks({
  tick = defaultTick,
  ticksPerRun = TICKS_PER_RUN,
  intervalMs = TICK_INTERVAL_MS,
  ...rest
} = {}) {
  return runTicksShared({ tick, ticksPerRun, intervalMs, label: 'observe-trains', ...rest });
}

async function main() {
  setup();
  await runTicks();
}

if (require.main === module) {
  runBin(main);
}

module.exports = { runTicks, TICK_INTERVAL_MS, TICKS_PER_RUN };
