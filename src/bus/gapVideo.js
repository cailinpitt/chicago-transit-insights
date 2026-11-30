const Fs = require('fs-extra');
const Os = require('node:os');
const Path = require('node:path');
const { exec } = require('node:child_process');
const { promisify } = require('node:util');

const { latestBuses, nextSnapshot } = require('../shared/liveSnapshots');
const { TYPICAL_SPEED_FT_PER_MIN } = require('./gaps');
const {
  computeBunchingView,
  applyGapDashToView,
  fetchBunchingBaseMap,
  renderBunchingFrame,
} = require('../map');
const { attachTrails } = require('./bunchingVideo');
const { cumulativeDistances, haversineFt } = require('../shared/geo');
const { smoothSeries } = require('../shared/stats');
const { snapToLine, pointAlongLine } = require('../train/speedmap');

const execP = promisify(exec);

// Ticks follow observe-buses' 30s cadence (frames read from the DB).
const DEFAULT_TICK_MS = 30_000;
const DEFAULT_TICKS = 20; // 10 min of real time
const DEFAULT_INTERPOLATE = 8;
const DEFAULT_FRAMERATE = 16;

// Buses are slow (~880 ft/min), so the readable-frame ceiling and the
// "did it actually close?" floor are tighter than the train clip's. The clip
// aims at the gap midpoint (see bin/bus/gaps.js), so this caps the *half*-gap:
// 3 mi covers gaps up to ~36 min (the 15-min detection floor is ~1.25 mi).
const MAX_APPROACH_FT = 15_840; // 3 mi
const MIN_APPROACH_FT = 660; // 0.125 mi
const ARRIVED_FT = 400;
const TRAIL_MS = 75_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One frame's HUD readout. `deltaFt` is the *signed* distance from the trailing
// ("Next up") bus to the midpoint wait stop (stopTrack - track): positive while
// approaching, ~0 at the stop, and negative once the bus has passed and pulled
// away. Three states so the label tracks the bus past the stop instead of
// getting stuck on "reaching" forever once it clamps to 0.
function gapReadout(gapMin, stopName, deltaFt) {
  const head = `~${gapMin}-min gap · next bus`;
  if (deltaFt < -ARRIVED_FT) return stopName ? `${head} has left ${stopName}` : `${head} has left`;
  if (deltaFt <= ARRIVED_FT) return stopName ? `${head} reaching ${stopName}` : `${head} arriving`;
  const min = Math.max(1, Math.round(deltaFt / TYPICAL_SPEED_FT_PER_MIN));
  return stopName ? `${head} ~${min} min to ${stopName}` : `${head} ~${min} min`;
}

function patternLine(pattern) {
  const linePts = pattern.points.map((p) => [p.lat, p.lon]);
  return { linePts, lineCum: cumulativeDistances(pattern.points) };
}

// Cumulative distance of the pattern vertex nearest a vehicle. The gap dash is
// split at pattern vertices (not the bus's snapped track) so the solid `before`
// slice and the dashed `inner` slice share a boundary vertex — otherwise the
// segment straddling the split is drawn by neither, leaving a bare break right
// under the bus. Matches the still gap map's vertex-based slice.
function nearestVertexCum(points, cum, v) {
  let bestIdx = 0;
  let bestDist = haversineFt(v, points[0]);
  for (let i = 1; i < points.length; i++) {
    const d = haversineFt(v, points[i]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return cum[bestIdx];
}

// Poll the trailing ("Next up") bus over the clip window. Returns null when the
// gap is too deep to frame, the bus resolves before we start, or too few frames
// land to build a clip.
async function captureBusGapVideo(gap, pattern, stop, opts = {}) {
  const tickMs = opts.tickMs || DEFAULT_TICK_MS;
  const ticks = opts.ticks || DEFAULT_TICKS;

  const { linePts, lineCum } = patternLine(pattern);
  if (linePts.length < 2) return null;
  if (stop?.lat == null || stop?.lon == null) return null;
  const stopTrack = snapToLine(stop.lat, stop.lon, linePts, lineCum);

  const vid = gap.trailing?.vid;
  if (vid == null) return null;
  const startTrack = snapToLine(gap.trailing.lat, gap.trailing.lon, linePts, lineCum);
  const startRemaining = stopTrack - startTrack;
  if (startRemaining <= ARRIVED_FT) return null;
  if (startRemaining > MAX_APPROACH_FT) return null;

  const snapshots = [{ ts: Date.now(), vehicle: gap.trailing }];
  let lastSnapTs = 0;
  for (let i = 1; i < ticks; i++) {
    let vehicle = null;
    let snapTs;
    try {
      const snap = await nextSnapshot(() => latestBuses([gap.route]), lastSnapTs, {
        waitMs: tickMs,
        wait: sleep,
      });
      if (!snap) continue;
      lastSnapTs = snapTs = snap.snapshotTs;
      vehicle = snap.vehicles.find((v) => v.vid === vid && v.pid === gap.pid) || null;
    } catch (e) {
      console.warn(`bus gap video tick ${i}: ${e.message}`);
      continue;
    }
    if (!vehicle) {
      console.log(`bus gap video: trailing vid ${vid} dropped at tick ${i}, stopping`);
      break;
    }
    snapshots.push({ ts: snapTs, vehicle });
  }

  if (snapshots.length < 2) return null;
  return renderBusGapClip(snapshots, gap, pattern, stop, { ...opts, stopTrack });
}

// Assemble + encode the clip from captured snapshots. Split out so it can be
// driven with reconstructed data in tests.
async function renderBusGapClip(snapshots, gap, pattern, stop, opts = {}) {
  const tickMs = opts.tickMs || DEFAULT_TICK_MS;
  const interpolate = Math.max(1, opts.interpolate || DEFAULT_INTERPOLATE);
  const framerate = opts.framerate || DEFAULT_FRAMERATE;
  if (snapshots.length < 2) return null;

  const { linePts, lineCum } = patternLine(pattern);
  const stopTrack =
    opts.stopTrack != null ? opts.stopTrack : snapToLine(stop.lat, stop.lon, linePts, lineCum);

  // Clean the trailing bus's track series: snap → clamp non-decreasing (buses
  // run one direction on a pattern) → smooth, then rewrite lat/lon on the line.
  const raw = snapshots.map((s) => snapToLine(s.vehicle.lat, s.vehicle.lon, linePts, lineCum));
  let prev = null;
  const clamped = raw.map((r) => {
    const next = prev == null ? r : Math.max(prev, r);
    prev = next;
    return next;
  });
  const tracks = smoothSeries(clamped);
  for (let i = 0; i < snapshots.length; i++) {
    snapshots[i].vehicle.track = tracks[i];
    const p = pointAlongLine(linePts, lineCum, tracks[i]);
    if (p) {
      snapshots[i].vehicle.lat = p.lat;
      snapshots[i].vehicle.lon = p.lon;
    }
  }

  const trailingPath = snapshots.map((s) => ({ lat: s.vehicle.lat, lon: s.vehicle.lon }));
  const bunch = { route: gap.route, pid: gap.pid, vehicles: [snapshots[0].vehicle] };
  // Frame the trailing bus's approach to the midpoint wait stop — the leading
  // bus is left out of the bbox (it can sit far up-route), so on a deep gap the
  // dash simply runs off the frame toward it. Keeps the bus large.
  const extra = [...trailingPath, { lat: stop.lat, lon: stop.lon }];
  const view = computeBunchingView(bunch, pattern, extra);
  // Dash the *full* gap — from the trailing ("Next up") bus to the leading
  // ("Last seen") bus — in the route color, identical to the still gap map.
  // (Earlier this dashed only trailing→midpoint, leaving the back half of the
  // gap solid and out of sync with the still.) Split at pattern vertices so the
  // solid `before` slice and the dashed `inner` slice share a boundary vertex —
  // otherwise the straddling segment is drawn by neither and leaves a bare break
  // right under the bus. Static for the whole clip (the bus drives across it);
  // the base map is fetched once so the dashed stretch can't follow the bus.
  const leadCum = nearestVertexCum(pattern.points, lineCum, gap.leading);
  const trailCum = nearestVertexCum(pattern.points, lineCum, gap.trailing);
  applyGapDashToView(view, pattern, Math.min(leadCum, trailCum), Math.max(leadCum, trailCum));
  const baseMap = await fetchBunchingBaseMap(view);

  // The trailing bus keeps the "N" (Next up) chip it carries on the still map.
  const labels = new Map();
  if (gap.trailing.vid != null) labels.set(gap.trailing.vid, 'N');
  const stopName = stop.stopName || 'the stop';

  // Lead the HUD with the full gap so the ticking ETA (which is only the time to
  // the *midpoint* — the back half of the gap) doesn't undersell it. Name that
  // midpoint stop in the ETA ("~N min to Foster") so it's clear what the
  // countdown measures; it matches the amber wait-stop label on the map.
  const gapMin = Math.round(gap.gapMin);
  const readoutFor = (track) => gapReadout(gapMin, stop.stopName || null, stopTrack - track);

  const vehicleFrames = [];
  const frameTimes = [];
  for (let i = 0; i < snapshots.length - 1; i++) {
    const a = snapshots[i].vehicle;
    const b = snapshots[i + 1].vehicle;
    for (let k = 0; k < interpolate; k++) {
      const t = k / interpolate;
      const track = a.track + (b.track - a.track) * t;
      const p = pointAlongLine(linePts, lineCum, track);
      const lat = p ? p.lat : a.lat + (b.lat - a.lat) * t;
      const lon = p ? p.lon : a.lon + (b.lon - a.lon) * t;
      vehicleFrames.push([{ vid: a.vid, lat, lon, heading: a.heading, pdist: a.pdist, track }]);
      frameTimes.push(snapshots[i].ts + (snapshots[i + 1].ts - snapshots[i].ts) * t);
    }
  }
  const last = snapshots[snapshots.length - 1].vehicle;
  vehicleFrames.push([{ ...last }]);
  frameTimes.push(snapshots[snapshots.length - 1].ts);

  const trailFrames = Math.max(2, Math.round(TRAIL_MS / (tickMs / interpolate)));
  attachTrails(vehicleFrames, trailFrames);

  const clipStartTs = snapshots[0].ts;
  const videoEndTs = snapshots[snapshots.length - 1].ts;
  const totalSec = Math.max(1, (videoEndTs - clipStartTs) / 1000);

  const startRemaining = Math.max(0, stopTrack - snapshots[0].vehicle.track);
  const endRemaining = Math.max(0, stopTrack - last.track);
  const reached = endRemaining <= ARRIVED_FT;
  if (!reached && startRemaining - endRemaining < MIN_APPROACH_FT) return null;

  const highlightStop = { lat: stop.lat, lon: stop.lon, name: stopName };

  const tmpDir = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'cta-bus-gap-video-'));
  try {
    for (let i = 0; i < vehicleFrames.length; i++) {
      const buf = await renderBunchingFrame(view, baseMap, vehicleFrames[i], [], [], {
        labels,
        clock: { elapsedSec: (frameTimes[i] - clipStartTs) / 1000, totalSec },
        readout: readoutFor(vehicleFrames[i][0].track),
        highlightStop,
      });
      await Fs.writeFile(Path.join(tmpDir, `frame_${String(i).padStart(3, '0')}.jpg`), buf);
    }
    const holdFrames = framerate;
    const lastIdx = vehicleFrames.length - 1;
    const lastPath = Path.join(tmpDir, `frame_${String(lastIdx).padStart(3, '0')}.jpg`);
    for (let k = 1; k <= holdFrames; k++) {
      await Fs.copyFile(
        lastPath,
        Path.join(tmpDir, `frame_${String(lastIdx + k).padStart(3, '0')}.jpg`),
      );
    }

    const outPath = Path.join(tmpDir, 'out.mp4');
    const cmd = [
      'ffmpeg -y -hide_banner -loglevel error',
      `-framerate ${framerate}`,
      `-i "${Path.join(tmpDir, 'frame_%03d.jpg')}"`,
      '-vf "scale=trunc(iw/2)*2:trunc(ih/2)*2"',
      '-c:v libx264 -preset fast -crf 23 -pix_fmt yuv420p -movflags +faststart',
      `"${outPath}"`,
    ].join(' ');
    await execP(cmd, { timeout: 60_000 });
    const buffer = await Fs.readFile(outPath);

    return {
      buffer,
      elapsedSec: Math.round((videoEndTs - clipStartTs) / 1000),
      startDistFt: Math.round(startRemaining),
      endDistFt: Math.round(endRemaining),
      reached,
      gapMin: Math.round(gap.gapMin),
      stopName: stop.stopName || null,
    };
  } finally {
    await Fs.remove(tmpDir).catch(() => {});
  }
}

module.exports = {
  captureBusGapVideo,
  renderBusGapClip,
  gapReadout,
  MAX_APPROACH_FT,
  MIN_APPROACH_FT,
  ARRIVED_FT,
};
