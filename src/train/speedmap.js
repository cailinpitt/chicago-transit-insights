const { latestTrains } = require('../shared/liveSnapshots');
const { haversineFt, cumulativeDistances } = require('../shared/geo');

const FEET_PER_DEG_LAT = 364567;

// 70 mph cap covers the 55–65 cruise speed on Red/Blue. >3 min dt usually
// means the train vanished from the feed (tunnel / out of service).
// maxAlongCrowRatio rejects snap artifacts on self-overlapping geometry: an
// honest hop's along-track distance tracks the straight-line distance between
// pings (ratio ≤ ~1.3 in captured Loop data), so anything well past that came
// from the projector flipping between two colinear copies of the polyline.
const DEFAULT_TRAIN_SAMPLE_OPTS = {
  maxDtMs: 3 * 60 * 1000,
  maxMph: 70,
  minAlongFt: 10,
  maxPerpFt: 1000,
  maxAlongCrowRatio: 2,
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Positive offset = left of travel; negative = right. Each vertex offsets
// along the perpendicular to the AVERAGE of incoming/outgoing tangents, which
// keeps the offset polyline continuous through bends without gaps.
function offsetPolyline(points, offsetFt) {
  const feetPerDegLon = (lat) => FEET_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
  const out = [];
  for (let i = 0; i < points.length; i++) {
    const [lat, lon] = points[i];
    let dLat = 0;
    let dLon = 0;
    if (i > 0) {
      dLat += lat - points[i - 1][0];
      dLon += lon - points[i - 1][1];
    }
    if (i < points.length - 1) {
      dLat += points[i + 1][0] - lat;
      dLon += points[i + 1][1] - lon;
    }
    const lonFt = feetPerDegLon(lat);
    const dxFt = dLon * lonFt;
    const dyFt = dLat * FEET_PER_DEG_LAT;
    const len = Math.sqrt(dxFt * dxFt + dyFt * dyFt);
    if (len === 0) {
      out.push([lat, lon]);
      continue;
    }
    // Perpendicular = tangent rotated 90° CCW: (dx,dy) → (-dy, dx).
    const perpDxFt = (-dyFt / len) * offsetFt;
    const perpDyFt = (dxFt / len) * offsetFt;
    out.push([lat + perpDyFt / FEET_PER_DEG_LAT, lon + perpDxFt / lonFt]);
  }
  return out;
}

// Perpendicular projection (not vertex-snap). With CTA's sparse train
// polylines (~80 vertices over 20 mi), vertex-snapping would put the result
// hundreds-to-thousands of feet off, breaking bunching and speedmap binning.
function snapToLine(lat, lon, linePoints, cumDist) {
  let bestDist = Infinity;
  let bestCum = 0;
  for (let i = 0; i < linePoints.length - 1; i++) {
    const ax = linePoints[i][1];
    const ay = linePoints[i][0];
    const bx = linePoints[i + 1][1];
    const by = linePoints[i + 1][0];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 0) t = Math.max(0, Math.min(1, ((lon - ax) * dx + (lat - ay) * dy) / lenSq));
    const projLat = ay + t * dy;
    const projLon = ax + t * dx;
    const d = haversineFt({ lat, lon }, { lat: projLat, lon: projLon });
    if (d < bestDist) {
      bestDist = d;
      const segLen = cumDist[i + 1] - cumDist[i];
      bestCum = cumDist[i] + t * segLen;
    }
  }
  return bestCum;
}

// perpDist enables off-branch rejection: a train on Green's Cottage Grove
// branch projects onto the Ashland/63rd polyline from far away.
// Local equirectangular projection — scale lon by cos(lat) so a degree of
// longitude is correctly compressed against a degree of latitude. Without
// this the projection-foot calculation is biased on east-west stretches
// (Green west branch, Blue O'Hare/Forest Park) by ~25%.
const COS_LAT_CHICAGO = Math.cos((41.88 * Math.PI) / 180);

function snapToLineWithPerp(lat, lon, linePoints, cumDist) {
  let bestDist = Infinity;
  let bestCum = 0;
  for (let i = 0; i < linePoints.length - 1; i++) {
    const ax = linePoints[i][1] * COS_LAT_CHICAGO;
    const ay = linePoints[i][0];
    const bx = linePoints[i + 1][1] * COS_LAT_CHICAGO;
    const by = linePoints[i + 1][0];
    const px = lon * COS_LAT_CHICAGO;
    const py = lat;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 0) t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    const projLat = ay + t * dy;
    const projLon = (ax + t * dx) / COS_LAT_CHICAGO;
    const d = haversineFt({ lat, lon }, { lat: projLat, lon: projLon });
    if (d < bestDist) {
      bestDist = d;
      const segLen = cumDist[i + 1] - cumDist[i];
      bestCum = cumDist[i] + t * segLen;
    }
  }
  return { cumDist: bestCum, perpDist: bestDist };
}

// Round-trip polylines (Orange/Brown/Purple/Pink end at their start) are
// pruned to apex+plateau. Returns an array of two branches (outbound +
// inbound) so callers can bin per-direction via trDr filter; both share the
// same physical geometry. Bidirectional lines return a single branch object.
function processSegment(seg) {
  const first = { lat: seg[0][0], lon: seg[0][1] };
  const last = { lat: seg[seg.length - 1][0], lon: seg[seg.length - 1][1] };
  const isRoundTrip = haversineFt(first, last) < 500;
  let pruned = seg;
  if (isRoundTrip) {
    const dists = seg.map(([lat, lon]) => haversineFt(first, { lat, lon }));
    let apexIdx = 0;
    for (let i = 1; i < dists.length; i++) {
      if (dists[i] > dists[apexIdx]) apexIdx = i;
    }
    const plateauThreshold = dists[apexIdx] * 0.9;
    let exitIdx = seg.length - 1;
    for (let i = apexIdx + 1; i < dists.length; i++) {
      if (dists[i] < plateauThreshold) {
        exitIdx = i - 1;
        break;
      }
    }
    pruned = seg.slice(0, exitIdx + 1);
  }

  const points = pruned.map((p) => ({ lat: p[0], lon: p[1] }));
  const cumDist = cumulativeDistances(points);
  const totalFt = cumDist[cumDist.length - 1];
  const branch = { points: pruned, cumDist, totalFt };
  // Round-trip → caller (buildLineBranches) splits into outbound/inbound.
  if (isRoundTrip) return [branch, { ...branch }];
  return branch;
}

// CTA Loop elevated trunk (Lake/Wabash/Van Buren/Wells rectangle), padded
// slightly to cover snapped polyline vertices. Used by pulse to relax the
// per-direction trDr filter on bins that fall on this shared geometry: at the
// Loop apex (~Tower 18), TrainTracker flips a Brown/Orange/Pink/Purple train's
// direction code from "inbound" to "outbound" mid-circuit, so a train still
// physically traversing the south Loop gets tagged as the wrong direction and
// fails to warm inbound bins. Treating the trunk as direction-agnostic keeps
// these flapping false positives from firing while still distinguishing
// per-direction outages on the actual branches.
const LOOP_TRUNK_BBOX = {
  minLat: 41.874,
  maxLat: 41.888,
  minLon: -87.637,
  maxLon: -87.624,
};

function inLoopTrunk(lat, lon) {
  return (
    lat >= LOOP_TRUNK_BBOX.minLat &&
    lat <= LOOP_TRUNK_BBOX.maxLat &&
    lon >= LOOP_TRUNK_BBOX.minLon &&
    lon <= LOOP_TRUNK_BBOX.maxLon
  );
}

// Per-line trDr code that means "outbound" (away from the Loop / downtown).
// Verified against 24h of observations + destination strings — see
// research.md Bug 16. Loop lines round-trip on shared track, so we want pulse
// to bin per-direction even though both directions share polyline geometry.
const LOOP_LINE_TRDR_OUTBOUND = {
  brn: '1', // 1 → Kimball (outbound), 5 → Loop (inbound)
  org: '5', // 5 → Midway (outbound), 1 → Loop (inbound)
  pink: '5', // 5 → 54th/Cermak (outbound), 1 → Loop (inbound)
  p: '1', // 1 → Linden (outbound), 5 → Howard (inbound)
  // Yellow has effectively a single GTFS direction; both legs share trDr.
  // Splitting it gains us nothing — keep it whole.
};

// Lines whose route physically traverses the elevated Loop trunk and round-trip
// at the apex. inLoopTrunk's either-direction acceptance is correct for these
// only — applying it to bidirectional lines like Green masks single-direction
// Loop holds.
const LOOP_TRUNK_LINES = new Set(['brn', 'org', 'pink', 'p']);

function buildLineBranches(trainLines, line) {
  const segments = trainLines[line] || [];
  const out = [];
  for (const seg of segments) {
    const processed = processSegment(seg);
    if (Array.isArray(processed)) {
      const outboundTrDr = LOOP_LINE_TRDR_OUTBOUND[line] || null;
      if (outboundTrDr) {
        const branches = processed.map((b, idx) => ({
          ...b,
          trDrFilter: idx === 0 ? outboundTrDr : outboundTrDr === '1' ? '5' : '1',
          directionHint: idx === 0 ? 'outbound' : 'inbound',
        }));
        out.push(...branches);
      } else {
        out.push(processed[0]);
      }
    } else {
      out.push(processed);
    }
  }
  return out;
}

function buildLinePolyline(trainLines, line) {
  const branches = buildLineBranches(trainLines, line);
  if (branches.length === 0) return { points: [], cumDist: [] };
  let best = branches[0];
  for (const b of branches) {
    if (b.points.length > best.points.length) best = b;
  }
  return best;
}

async function collectTrains(line, durationMs, pollIntervalMs) {
  const tracks = new Map();
  const destByRnDir = new Map();
  const start = Date.now();
  let pollCount = 0;
  let lastSnapTs = 0;

  // Reads observe-trains' snapshots; a repeat of the last one is skipped.
  while (Date.now() - start < durationMs) {
    const tickStart = Date.now();
    try {
      const { trains, snapshotTs } = latestTrains([line]);
      if (snapshotTs === lastSnapTs) throw new Error('no new snapshot since the last poll');
      lastSnapTs = snapshotTs;
      pollCount++;
      for (const t of trains) {
        if (!tracks.has(t.rn)) tracks.set(t.rn, new Map());
        const byDir = tracks.get(t.rn);
        if (!byDir.has(t.trDr)) byDir.set(t.trDr, []);
        byDir.get(t.trDr).push({ t: snapshotTs, lat: t.lat, lon: t.lon });
        if (t.destination) {
          if (!destByRnDir.has(t.rn)) destByRnDir.set(t.rn, new Map());
          destByRnDir.get(t.rn).set(t.trDr, t.destination);
        }
      }
      const elapsedMin = ((Date.now() - start) / 60000).toFixed(1);
      console.log(`[t+${elapsedMin}m] poll ${pollCount}: ${trains.length} trains`);
    } catch (err) {
      console.log(`Poll error: ${err.message}`);
    }
    const elapsed = Date.now() - tickStart;
    await sleep(Math.max(0, pollIntervalMs - elapsed));
  }
  return { tracks, destByRnDir };
}

// Collapse runs of adjacent observations at the same lat/lon (within
// STATIONARY_RADIUS_FT) to a single record. Each kept record carries:
//   - `t`: earliest timestamp in the run, used as the start of motion when
//     paired with the next position (so a train that sat at Howard for 5 min
//     then accelerated to d=3667 ft produces a low avg speed instead of the
//     30-second-poll artifact of ~83 mph that trips maxMph).
//   - `lastSeenAt`: latest timestamp in the run, used to bound the
//     "vanished from feed" check (gap = p2.t − p1.lastSeenAt). A 5-min
//     stationary period followed by a 30-sec motion gap is fine; an actual
//     5-min feed dropout is still dropped by maxDtMs.
const STATIONARY_RADIUS_FT = 50;

function dedupeStationary(positions) {
  if (positions.length < 2) return positions.map((p) => ({ ...p, lastSeenAt: p.t }));
  const out = [{ ...positions[0], lastSeenAt: positions[0].t }];
  for (let i = 1; i < positions.length; i++) {
    const prev = out[out.length - 1];
    const dft = haversineFt(
      { lat: prev.lat, lon: prev.lon },
      { lat: positions[i].lat, lon: positions[i].lon },
    );
    if (dft < STATIONARY_RADIUS_FT) {
      prev.lastSeenAt = positions[i].t;
      continue;
    }
    out.push({ ...positions[i], lastSeenAt: positions[i].t });
  }
  return out;
}

// `maxPerpFt` rejects off-branch projections (Green Ashland vs Cottage Grove).
function computeTrainSamples(tracks, linePoints, cumDist, opts = {}) {
  const { maxDtMs, maxMph, minAlongFt, maxPerpFt, maxAlongCrowRatio } = {
    ...DEFAULT_TRAIN_SAMPLE_OPTS,
    ...opts,
  };
  const byDir = new Map();
  const rnsByDir = new Map();
  const stats = { offLine: 0, stationary: 0, dropped: 0, snapJump: 0 };

  for (const [rn, byDirForTrain] of tracks) {
    for (const [trDr, rawPositions] of byDirForTrain) {
      rawPositions.sort((a, b) => a.t - b.t);
      const positions = dedupeStationary(rawPositions);
      for (let i = 1; i < positions.length; i++) {
        const p1 = positions[i - 1];
        const p2 = positions[i];
        const dt = p2.t - p1.t;
        // Gap between when we LAST saw p1's location and when p2 was reported.
        // For un-collapsed positions this equals dt; for stationary runs it's
        // the post-stationary motion window. The "vanished" check uses gap so
        // legitimate layovers don't get dropped, while real feed dropouts
        // (train missing en route, no in-between observations) still are.
        const gap = p2.t - p1.lastSeenAt;
        if (dt <= 0 || gap > maxDtMs) {
          stats.dropped++;
          continue;
        }

        const s1 = snapToLineWithPerp(p1.lat, p1.lon, linePoints, cumDist);
        const s2 = snapToLineWithPerp(p2.lat, p2.lon, linePoints, cumDist);
        if (s1.perpDist > maxPerpFt || s2.perpDist > maxPerpFt) {
          stats.offLine++;
          continue;
        }

        const dft = Math.abs(s2.cumDist - s1.cumDist);
        if (dft < minAlongFt) {
          stats.stationary++;
          continue;
        }
        // Snapping sanity guard. Where the polyline doubles back on itself —
        // the elevated Loop trunk's north side is colinear with the Lake St
        // approach, so one physical spot maps to two far-apart cumDist values —
        // perpendicular projection can flip between the overlapping copies and
        // report a multi-thousand-foot along-track jump for a train that barely
        // moved. Those phantom jumps compute to 45–70 mph and painted the
        // inbound Loop bins green. Reject when the along-track distance far
        // outruns the straight-line distance between the two pings.
        const crowFt = haversineFt({ lat: p1.lat, lon: p1.lon }, { lat: p2.lat, lon: p2.lon });
        if (dft > crowFt * maxAlongCrowRatio) {
          stats.snapJump++;
          continue;
        }
        const mph = (dft / (dt / 1000)) * (3600 / 5280);
        if (mph > maxMph) {
          stats.dropped++;
          continue;
        }

        const startFt = Math.min(s1.cumDist, s2.cumDist);
        const endFt = Math.max(s1.cumDist, s2.cumDist);
        if (!byDir.has(trDr)) byDir.set(trDr, []);
        byDir.get(trDr).push({ startFt, endFt, mph });
        if (!rnsByDir.has(trDr)) rnsByDir.set(trDr, new Set());
        rnsByDir.get(trDr).add(rn);
      }
    }
  }

  return { byDir, rnsByDir, stats };
}

function pickTargetDir(samplesByDir) {
  let best = null;
  for (const [trDr, samples] of samplesByDir) {
    if (!best || samples.length > best.count) best = { trDr, count: samples.length };
  }
  return best?.trDr;
}

// Inverse of snapToLine — used to render trains at their snapped (vs raw GPS) position.
function pointAlongLine(linePoints, cumDist, dist) {
  if (linePoints.length === 0) return null;
  if (dist <= cumDist[0]) return { lat: linePoints[0][0], lon: linePoints[0][1] };
  const last = linePoints.length - 1;
  if (dist >= cumDist[last]) return { lat: linePoints[last][0], lon: linePoints[last][1] };
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cumDist[mid] <= dist) lo = mid;
    else hi = mid;
  }
  const span = cumDist[hi] - cumDist[lo];
  const t = span === 0 ? 0 : (dist - cumDist[lo]) / span;
  const a = linePoints[lo];
  const b = linePoints[hi];
  return { lat: a[0] + t * (b[0] - a[0]), lon: a[1] + t * (b[1] - a[1]) };
}

// Used for Purple's shuttle-only polyline (Linden↔Howard) when express isn't running.
function truncateBranchToDistance(branch, maxDistFt) {
  const { points, cumDist } = branch;
  const kept = [];
  const keptDist = [];
  for (let i = 0; i < points.length; i++) {
    if (cumDist[i] <= maxDistFt) {
      kept.push(points[i]);
      keptDist.push(cumDist[i]);
      continue;
    }
    if (i > 0) {
      const a = points[i - 1];
      const b = points[i];
      const span = cumDist[i] - cumDist[i - 1];
      const t = span === 0 ? 0 : (maxDistFt - cumDist[i - 1]) / span;
      kept.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
      keptDist.push(maxDistFt);
    }
    break;
  }
  return { points: kept, cumDist: keptDist, totalFt: keptDist[keptDist.length - 1] };
}

module.exports = {
  collectTrains,
  computeTrainSamples,
  pickTargetDir,
  buildLinePolyline,
  buildLineBranches,
  LOOP_TRUNK_LINES,
  snapToLine,
  snapToLineWithPerp,
  pointAlongLine,
  offsetPolyline,
  truncateBranchToDistance,
  inLoopTrunk,
};
