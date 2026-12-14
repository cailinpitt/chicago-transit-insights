// Compares median observed-active per snapshot against scheduled active-trip
// count, grouped by (line, trDr). Mirrors detectBusGhosts.

const {
  MISSING_PCT_THRESHOLD,
  MISSING_ABS_THRESHOLD,
  MISSING_ABS_THRESHOLD_TRAILING,
  TRAILING_DEFICIT_MIN,
  cancellationBacked,
  MIN_SNAPSHOTS,
  MIN_OBSERVED,
  MAX_EXPECTED_ACTIVE,
  RAMP_FILL_RATIO,
  RAMP_TAIL_FRACTION,
} = require('../bus/ghosts');
const { median } = require('../shared/stats');

function tailMedian(perSnapshot) {
  const pairs = [...perSnapshot.entries()].sort((a, b) => a[0] - b[0]);
  const tailLen = Math.max(3, Math.ceil(pairs.length * RAMP_TAIL_FRACTION));
  const tail = pairs.slice(-tailLen).map(([, set]) => set.size);
  return median(tail);
}

// Loop lines (Brown/Orange/Pink/Purple/Yellow) ship a single GTFS direction_id
// covering the full round trip — splitting by trDr would halve the expected
// count, so we aggregate line-wide instead.
async function detectTrainGhosts({
  lines,
  getObservations,
  findStation,
  expectedHeadway,
  expectedDuration,
  expectedActive,
  isLoopLine,
  // (ctx) → CTA-cancelled vehicles-in-service equivalent for the group, or null.
  cancelledEquiv,
  onDrop,
}) {
  const events = [];
  const drop = (reason, info) => {
    if (onDrop) onDrop({ reason, ...info });
  };

  for (const line of lines) {
    const obs = getObservations(line);
    if (obs.length === 0) {
      drop('no_observations', { line });
      continue;
    }

    if (isLoopLine?.(line)) {
      const ctx = { line, scope: 'line-wide' };
      const headway = expectedHeadway(line, null);
      const duration = expectedDuration(line, null);
      const active = expectedActive(line, null);
      if (active == null || active <= 0) {
        drop('no_schedule', { ...ctx, expectedActive: active });
        continue;
      }

      if (active < 2) {
        drop('sparse_route', { ...ctx, expectedActive: active });
        continue;
      }
      if (active > MAX_EXPECTED_ACTIVE) {
        console.warn(
          `ghosts: ${line} line-wide expectedActive=${active.toFixed(1)} exceeds cap (${MAX_EXPECTED_ACTIVE}) — skipping, likely schedule-index bug`,
        );
        drop('expected_cap_exceeded', { ...ctx, expectedActive: active });
        continue;
      }

      const perSnapshot = new Map();
      for (const o of obs) {
        if (!perSnapshot.has(o.ts)) perSnapshot.set(o.ts, new Set());
        perSnapshot.get(o.ts).add(o.vehicle_id);
      }
      if (perSnapshot.size < MIN_SNAPSHOTS) {
        drop('too_few_snapshots', { ...ctx, snapshots: perSnapshot.size, expectedActive: active });
        continue;
      }

      const counts = [...perSnapshot.values()].map((s) => s.size);
      const observedActive = median(counts);
      const missing = active - observedActive;
      const detail = {
        ...ctx,
        expectedActive: active,
        observedActive,
        missing,
        snapshots: perSnapshot.size,
      };
      if (missing < MISSING_ABS_THRESHOLD) {
        const tailMed = tailMedian(perSnapshot);
        const trailingDeficit = active - tailMed;
        if (
          missing >= MISSING_ABS_THRESHOLD_TRAILING &&
          trailingDeficit >= TRAILING_DEFICIT_MIN &&
          tailMed < observedActive
        ) {
          // Trailing-deficit override admits.
        } else if (cancellationBacked(missing, cancelledEquiv?.(ctx))) {
          detail.cancellationBacked = true;
        } else {
          drop('below_abs_threshold', detail);
          continue;
        }
      }
      if (missing / active < MISSING_PCT_THRESHOLD) {
        drop('below_pct_threshold', detail);
        continue;
      }
      if (observedActive < MIN_OBSERVED) {
        drop('too_few_observed', detail);
        continue;
      }
      const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
      const variance = counts.reduce((a, b) => a + (b - mean) ** 2, 0) / counts.length;
      const stddev = Math.sqrt(variance);
      if (stddev > observedActive) {
        drop('noisy_polling', { ...detail, stddev });
        continue;
      }
      const tail = tailMedian(perSnapshot);
      if (tail >= RAMP_FILL_RATIO * active) {
        drop('ramp_up_filled', { ...detail, tailMedian: tail });
        continue;
      }

      events.push({
        line,
        trDr: null,
        destination: null,
        expectedActive: active,
        observedActive,
        missing,
        snapshots: perSnapshot.size,
        headway,
        duration,
        cancellationBacked: !!detail.cancellationBacked,
      });
      continue;
    }

    const byDir = new Map();
    for (const o of obs) {
      if (!o.direction) continue;
      if (!byDir.has(o.direction)) byDir.set(o.direction, []);
      byDir.get(o.direction).push(o);
    }

    for (const [trDr, group] of byDir) {
      const ctx = { line, trDr };
      // Skip directions where no observation has a true terminal destination.
      // Short-turns (UIC-Halsted on Blue) point the headway lookup at a
      // mid-route station whose terminalLat/Lon doesn't match either GTFS
      // direction cleanly, producing an unreliable expectedActive.
      const destinations = [...new Set(group.map((o) => o.destination).filter(Boolean))];
      let bestDest = null;
      let destStation = null;
      for (const d of destinations) {
        const s = findStation(line, d);
        if (s?.isTerminal) {
          bestDest = d;
          destStation = s;
          break;
        }
      }
      if (!destStation) {
        drop('no_terminal_destination', { ...ctx, destinations });
        continue;
      }
      const sampleDest = bestDest;
      ctx.destination = sampleDest;
      const headway = expectedHeadway(line, destStation);
      const duration = expectedDuration(line, destStation);
      const active = expectedActive(line, destStation);
      if (active == null || active <= 0) {
        drop('no_schedule', { ...ctx, expectedActive: active });
        continue;
      }

      if (active < 2) {
        drop('sparse_route', { ...ctx, expectedActive: active });
        continue;
      }
      if (active > MAX_EXPECTED_ACTIVE) {
        console.warn(
          `ghosts: ${line}/${trDr} expectedActive=${active.toFixed(1)} exceeds cap (${MAX_EXPECTED_ACTIVE}) — skipping, likely schedule-index bug`,
        );
        drop('expected_cap_exceeded', { ...ctx, expectedActive: active });
        continue;
      }

      const perSnapshot = new Map();
      for (const o of group) {
        if (!perSnapshot.has(o.ts)) perSnapshot.set(o.ts, new Set());
        perSnapshot.get(o.ts).add(o.vehicle_id);
      }
      if (perSnapshot.size < MIN_SNAPSHOTS) {
        drop('too_few_snapshots', { ...ctx, snapshots: perSnapshot.size, expectedActive: active });
        continue;
      }

      const counts = [...perSnapshot.values()].map((s) => s.size);
      const observedActive = median(counts);
      const missing = active - observedActive;
      const detail = {
        ...ctx,
        expectedActive: active,
        observedActive,
        missing,
        snapshots: perSnapshot.size,
      };
      if (missing < MISSING_ABS_THRESHOLD) {
        const tailMed = tailMedian(perSnapshot);
        const trailingDeficit = active - tailMed;
        if (
          missing >= MISSING_ABS_THRESHOLD_TRAILING &&
          trailingDeficit >= TRAILING_DEFICIT_MIN &&
          tailMed < observedActive
        ) {
          // Trailing-deficit override admits.
        } else if (cancellationBacked(missing, cancelledEquiv?.(ctx))) {
          detail.cancellationBacked = true;
        } else {
          drop('below_abs_threshold', detail);
          continue;
        }
      }
      if (missing / active < MISSING_PCT_THRESHOLD) {
        drop('below_pct_threshold', detail);
        continue;
      }
      if (observedActive < MIN_OBSERVED) {
        drop('too_few_observed', detail);
        continue;
      }
      const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
      const variance = counts.reduce((a, b) => a + (b - mean) ** 2, 0) / counts.length;
      const stddev = Math.sqrt(variance);
      if (stddev > observedActive) {
        drop('noisy_polling', { ...detail, stddev });
        continue;
      }
      const tail = tailMedian(perSnapshot);
      if (tail >= RAMP_FILL_RATIO * active) {
        drop('ramp_up_filled', { ...detail, tailMedian: tail });
        continue;
      }

      events.push({
        line,
        trDr,
        destination: sampleDest,
        expectedActive: active,
        observedActive,
        missing,
        snapshots: perSnapshot.size,
        headway,
        duration,
        cancellationBacked: !!detail.cancellationBacked,
      });
    }
  }

  events.sort((a, b) => b.missing - a.missing);
  return events;
}

module.exports = { detectTrainGhosts };
