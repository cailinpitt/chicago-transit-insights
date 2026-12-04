#!/usr/bin/env node
require('../../src/shared/env');

const argv = require('minimist')(process.argv.slice(2));

const { getVehiclesCachedOrFresh, getPredictions } = require('../../src/bus/api');
const { gaps: gapRoutes } = require('../../src/bus/routes');
const { detectAllGaps } = require('../../src/bus/gaps');
const { loadPattern, findNearestStop } = require('../../src/bus/patterns');
const { renderGapMap } = require('../../src/map');
const { captureBusGapVideo } = require('../../src/bus/gapVideo');
const { loginBus, postWithImage, postText, postWithVideo } = require('../../src/bus/bluesky');
const { isOnCooldown } = require('../../src/shared/state');
const { commitAndPost } = require('../../src/shared/postDetection');
const {
  expectedHeadwayMin,
  loadIndex,
  scheduleDeviationMin,
  scheduledTraverseMin,
} = require('../../src/shared/gtfs');
const { cancelledRunningNow, busDirectionMatcher } = require('../../src/shared/ghostCancellations');
const history = require('../../src/shared/history');
const { setup, writeDryRunAsset, runBin } = require('../../src/shared/runBin');
const {
  buildPostText,
  buildAltText,
  buildGapVideoPostText,
  buildGapVideoAltText,
} = require('../../src/bus/gapPost');

const BUS_GAP_DAILY_CAP = 3;

// Flank-stop endpoints for a gap, so a roundup bullet can read "between A and B"
// without re-deriving the segment (meta_signals roll off at 48h, so it's stored
// at detection time). Stored on the meta_signal detail only — deliberately NOT
// as observation from/to_station (which feeds the station index; bus cross-
// street labels aren't rail stations anyway). A gap names a stretch, not a stop.
function gapSegmentDetail(g) {
  return {
    fromStation: g.flankBefore?.stopName || null,
    toStation: g.flankAfter?.stopName || null,
  };
}

async function main() {
  setup();

  const routes = gapRoutes;
  const index = loadIndex();
  const unindexed = routes.filter((r) => !index.routes[r]);
  if (unindexed.length) {
    console.warn(
      `Routes missing from GTFS index (will be skipped): ${unindexed.join(', ')} — re-run scripts/fetch-gtfs.js`,
    );
  }

  const { vehicles, now, source } = await getVehiclesCachedOrFresh(routes);
  console.log(
    `Got ${vehicles.length} vehicles (${source}, snapshot ${new Date(now).toISOString()})`,
  );

  // Memoized fetchers passed into the detector — pattern.route isn't on the
  // pattern object so we sample any vehicle to get it.
  const patternCache = new Map();
  const headwayCache = new Map();
  async function primePid(pid) {
    if (!patternCache.has(pid)) patternCache.set(pid, await loadPattern(pid));
    const pattern = patternCache.get(pid);
    if (!headwayCache.has(pid)) {
      const sample = vehicles.find((v) => v.pid === pid);
      const exp = sample ? expectedHeadwayMin(sample.route, pattern) : null;
      headwayCache.set(pid, exp);
    }
  }

  const uniquePids = [...new Set(vehicles.map((v) => v.pid))];
  for (const pid of uniquePids) await primePid(pid);

  // Scheduled run time for the empty stretch, read off the trailing bus's own
  // GTFS trip curve — replaces the flat 10-mph estimate, which overstates
  // express-on-Lake-Shore-Drive gaps ~2x.
  const schedTraverse = (trailing, leading) =>
    scheduledTraverseMin(
      { route: trailing.route, schedStartSec: trailing.schedStartSec },
      { lat: trailing.lat, lon: trailing.lon },
      { lat: leading.lat, lon: leading.lon },
    );

  const gaps = detectAllGaps(
    vehicles,
    (pid) => headwayCache.get(pid) ?? null,
    (pid) => patternCache.get(pid) || null,
    now,
    schedTraverse,
  );

  if (gaps.length === 0) {
    console.log('No significant gaps detected');
    return;
  }

  console.log(`Found ${gaps.length} candidate gap(s); picking best available:`);
  for (const g of gaps) {
    console.log(
      `  route ${g.route} pid ${g.pid} — gap ${Math.round(g.gapMin)} min ${g.schedBased ? `(schedule; distance said ${Math.round(g.gapMinDist)})` : '(distance)'} vs ${g.expectedMin} expected (ratio ${g.ratio.toFixed(2)})`,
    );
  }

  let gap = null;
  let pattern = null;
  let chosenStop = null;
  // Set when the chosen candidate broke through an active cooldown via the
  // severity-margin gate (see commitAndPost for why this matters).
  let cooldownOverridden = false;
  for (const candidate of gaps) {
    const candidatePattern = patternCache.get(candidate.pid);
    // Anchor at the leading bus: the gap minutes describe a rider who just
    // watched it pass. The geographic midpoint misleads — a rider there only
    // waits half the posted gap.
    const stop = findNearestStop(candidatePattern, candidate.leading.pdist);

    const stops = candidatePattern.points.filter((p) => p.type === 'S' && p.stopName);
    if (stop === stops[0] || stop === stops[stops.length - 1]) {
      console.log(`  skip pid ${candidate.pid}: nearest stop "${stop.stopName}" is a terminal`);
      continue;
    }

    const pidKey = `gap:${candidate.pid}`;
    const routeKey = `gap:route:${candidate.route}`;
    if (!argv['dry-run']) {
      const pidCd = isOnCooldown(pidKey);
      const routeCd = isOnCooldown(routeKey);
      // Both pid and route cooldown allow a strictly-more-severe-by-margin
      // escalation through, mirroring the bunching path. Ratio-based gate
      // with a 1.25× margin so a 3.1× doesn't bypass a 3.0× post on the
      // same incident.
      const cooldownAllows = history.gapCooldownAllows({
        kind: 'bus',
        route: candidate.route,
        candidate: { ratio: candidate.ratio },
      });
      const pidCdOverride = pidCd && cooldownAllows;
      const routeCdOverride = routeCd && cooldownAllows;
      if ((pidCd && !pidCdOverride) || (routeCd && !routeCdOverride)) {
        const which = pidCd && !pidCdOverride ? 'pid' : 'route';
        console.log(`  skip pid ${candidate.pid}: ${which} on cooldown`);
        history.recordGap({
          kind: 'bus',
          route: candidate.route,
          direction: candidate.pid,
          gapFt: candidate.gapFt,
          gapMin: candidate.gapMin,
          expectedMin: candidate.expectedMin,
          ratio: candidate.ratio,
          nearStop: stop.stopName,
          posted: false,
        });
        history.recordMetaSignal({
          kind: 'bus',
          line: candidate.route,
          direction: candidate.pid,
          source: 'gap',
          severity: Math.min(1, candidate.ratio / 4),
          detail: {
            ratio: candidate.ratio,
            suppressed: 'cooldown',
            ...gapSegmentDetail(candidate),
          },
          posted: false,
        });
        continue;
      }
      if (pidCdOverride || routeCdOverride) {
        const which = pidCdOverride ? 'pid' : 'route';
        console.log(
          `  override ${which} cooldown for pid ${candidate.pid}: ${candidate.ratio.toFixed(2)}× clears decaying-margin or sustained-severity gate`,
        );
        cooldownOverridden = true;
      }
      const capAllows = history.gapCapAllows({
        kind: 'bus',
        route: candidate.route,
        candidate: { ratio: candidate.ratio },
        cap: BUS_GAP_DAILY_CAP,
      });
      if (!capAllows) {
        console.log(
          `  skip pid ${candidate.pid}: route ${candidate.route} at daily cap (${BUS_GAP_DAILY_CAP}) and not more severe than today's posts`,
        );
        history.recordGap({
          kind: 'bus',
          route: candidate.route,
          direction: candidate.pid,
          gapFt: candidate.gapFt,
          gapMin: candidate.gapMin,
          expectedMin: candidate.expectedMin,
          ratio: candidate.ratio,
          nearStop: stop.stopName,
          posted: false,
        });
        history.recordMetaSignal({
          kind: 'bus',
          line: candidate.route,
          direction: candidate.pid,
          source: 'gap',
          severity: Math.min(1, candidate.ratio / 4),
          detail: { ratio: candidate.ratio, suppressed: 'cap', ...gapSegmentDetail(candidate) },
          posted: false,
        });
        continue;
      }
    }
    gap = candidate;
    pattern = candidatePattern;
    chosenStop = stop;
    break;
  }

  if (!gap) {
    console.log('All candidates filtered (cooldown or terminal), nothing to post');
    return;
  }

  // BusTime caps predictions at ~30 min, so the big gaps (the ones we care
  // about) never have a direct prediction at the leading bus's stop. If BusTime
  // says the trailing bus is running even later than its position implies (it's
  // stuck), believe it: anchor on its farthest on-pattern predicted stop and
  // add CTA's scheduled run time for the remaining stretch. Only ever raises
  // the estimate — BusTime optimism shouldn't shrink a schedule-honest gap.
  try {
    const leadingStop = findNearestStop(pattern, gap.leading.pdist);
    const preds = await getPredictions({ vid: gap.trailing.vid });
    const stopsByStpid = new Map();
    for (const pt of pattern.points) {
      if (pt.type === 'S' && pt.stopId) stopsByStpid.set(String(pt.stopId), pt);
    }
    function predMinutes(raw) {
      if (raw === 'DUE') return 1;
      if (/^\d+$/.test(String(raw))) return parseInt(raw, 10);
      return null;
    }
    const onPattern = preds
      .map((p) => ({
        pred: p,
        stop: stopsByStpid.get(String(p.stpid)),
        min: predMinutes(p.prdctdn),
      }))
      .filter((x) => x.stop && x.min != null && x.stop.pdist < gap.leading.pdist);

    if (onPattern.length > 0) {
      // Pick the closest-to-leading stop so the extrapolation tail is shortest.
      const anchor = onPattern.reduce((best, x) => (x.stop.pdist > best.stop.pdist ? x : best));
      const remainingFt = gap.leading.pdist - anchor.stop.pdist;
      const tailMin =
        scheduledTraverseMin(
          { route: gap.trailing.route, schedStartSec: gap.trailing.schedStartSec },
          { lat: anchor.stop.lat, lon: anchor.stop.lon },
          { lat: leadingStop.lat, lon: leadingStop.lon },
        ) ?? remainingFt / 880; // fall back to 10 mph ≈ 880 ft/min
      const refined = anchor.min + tailMin;
      if (refined > gap.gapMin) {
        console.log(
          `Prediction refinement: ${gap.gapMin.toFixed(1)} → ${refined.toFixed(1)} min (anchor: ${anchor.min} min at ${anchor.stop.stopName} + ${tailMin.toFixed(1)} min to ${leadingStop.stopName})`,
        );
        gap.gapMin = refined;
        gap.ratio = refined / gap.expectedMin;
      } else {
        console.log(
          `Prediction refinement (${refined.toFixed(1)} min) not above current estimate (${gap.gapMin.toFixed(1)} min); keeping it`,
        );
      }
    } else {
      console.log(
        `No usable predictions for vid ${gap.trailing.vid} on this pattern; keeping distance estimate`,
      );
    }
  } catch (e) {
    console.warn(`Prediction refinement failed: ${e.message}; keeping distance estimate`);
  }

  // Defensive threshold re-check (refinement only raises the estimate now, but
  // keep the guard in case the detector's gates change).
  const { RATIO_THRESHOLD, ABSOLUTE_MIN_MIN } = require('../../src/bus/gaps');
  if (gap.gapMin < ABSOLUTE_MIN_MIN || gap.ratio < RATIO_THRESHOLD) {
    console.log(
      `Gap no longer meets threshold (${gap.gapMin} min, ${gap.ratio.toFixed(2)}x); skipping`,
    );
    return;
  }

  console.log(
    `Posting: route ${gap.route} pid ${gap.pid} — ${Math.round(gap.gapMin)} min gap (${gap.ratio.toFixed(2)}x expected)`,
  );

  const callouts = history.gapCallouts({
    kind: 'bus',
    route: gap.route,
    routeLabel: `Route ${gap.route}`,
    ratio: gap.ratio,
  });
  if (callouts.length > 0) console.log(`Callouts: ${callouts.join(' · ')}`);

  console.log('Rendering map...');
  let image;
  try {
    image = await renderGapMap(gap, pattern, chosenStop);
  } catch (e) {
    console.warn(`Map render failed (${e.message}); will post text-only`);
    image = null;
  }

  // Schedule adherence for the two buses flanking the gap (+ late / − early).
  // Often the gap itself is a late trailing bus; showing it makes the cause
  // legible. Either may be null (unplaceable) — gapPost omits it then.
  const leadingDev = scheduleDeviationMin(gap.leading, now);
  const trailingDev = scheduleDeviationMin(gap.trailing, now);
  if (leadingDev != null || trailingDev != null) {
    console.log(
      `Schedule adherence: last-seen #${gap.leading?.vid} ${leadingDev != null ? `${leadingDev >= 0 ? '+' : ''}${leadingDev.toFixed(1)}m` : 'n/a'}, next-up #${gap.trailing?.vid} ${trailingDev != null ? `${trailingDev >= 0 ? '+' : ''}${trailingDev.toFixed(1)}m` : 'n/a'}`,
    );
  }

  const cancelledNow = cancelledRunningNow({
    kind: 'bus',
    route: gap.route,
    matchesDirection: busDirectionMatcher(pattern.direction),
    now: +now,
  });
  if (cancelledNow) console.log(`CTA cancellations running now in this direction: ${cancelledNow}`);
  const text = buildPostText(gap, pattern, chosenStop, callouts, {
    leadingDev,
    trailingDev,
    cancelledNow,
  });
  const alt = buildAltText(gap, pattern, chosenStop);

  // The timelapse aims the next bus at the gap *midpoint*, not chosenStop (which
  // sits at the leading/far end). The trailing bus can't cross a whole 15+ min
  // gap in a 10-min clip, so anchoring at the far end always trips the
  // distance guard — the midpoint is half the distance and reachable.
  const videoStop = findNearestStop(pattern, (gap.leading.pdist + gap.trailing.pdist) / 2);

  if (argv['dry-run']) {
    const outPath = writeDryRunAsset(
      image,
      `gap-${gap.route}-${pattern.direction.toLowerCase()}-${gap.pid}-${Date.now()}.jpg`,
    );
    console.log(`\n--- DRY RUN ---\n${text}\n\nAlt: ${alt}\nImage: ${outPath}`);
    if (argv.video) {
      const ticks = argv.ticks ? Number(argv.ticks) : undefined;
      const tickMs = argv['tick-ms'] ? Number(argv['tick-ms']) : undefined;
      const interpolate = argv.interpolate ? Number(argv.interpolate) : undefined;
      console.log(`\nCapturing gap timelapse (ticks=${ticks || 'default'})...`);
      const video = await captureBusGapVideo(gap, pattern, videoStop, {
        ticks,
        tickMs,
        interpolate,
      });
      if (!video) {
        console.log('Gap timelapse skipped (gap too deep, bus resolved, or no approach)');
      } else {
        const videoPath = writeDryRunAsset(
          video.buffer,
          `gap-${gap.route}-${pattern.direction.toLowerCase()}-${gap.pid}-${Date.now()}.mp4`,
        );
        console.log(`Video: ${videoPath}\n${buildGapVideoPostText(gap, video)}`);
      }
    }
    return;
  }

  const baseEvent = {
    kind: 'bus',
    route: gap.route,
    direction: gap.pid,
    gapFt: gap.gapFt,
    gapMin: gap.gapMin,
    expectedMin: gap.expectedMin,
    ratio: gap.ratio,
    nearStop: chosenStop.stopName,
  };
  const result = await commitAndPost({
    cooldownKeys: [`gap:${gap.pid}`, `gap:route:${gap.route}`],
    forceClearCooldown: cooldownOverridden,
    recordSkip: () => history.recordGap({ ...baseEvent, posted: false }),
    agentLogin: loginBus,
    image,
    text,
    alt,
    // See train/gaps.js for rationale — write a posted meta_signal so the
    // incident-roundup's cross-detector correlation can see this gap, not
    // just the suppressed ones.
    recordPosted: (primary) => {
      history.recordGap({ ...baseEvent, posted: true, postUri: primary.uri });
      history.recordMetaSignal({
        kind: 'bus',
        line: gap.route,
        direction: gap.pid,
        source: 'gap',
        severity: Math.min(1, gap.ratio / 4),
        detail: {
          ratio: gap.ratio,
          gapMin: gap.gapMin,
          nearStop: baseEvent.nearStop,
          ...gapSegmentDetail(gap),
        },
        posted: true,
      });
    },
    postWithImage,
    postText,
  });
  if (!result) return;
  const { agent, primary } = result;

  // Timelapse reply: the next bus approaching the wait stop. Non-fatal — the
  // primary gap post already went out. Returns null (no reply) when the gap is
  // too deep to frame or the bus doesn't close in; those stay a still map.
  try {
    console.log('Capturing bus gap timelapse...');
    const video = await captureBusGapVideo(gap, pattern, videoStop);
    if (!video) {
      console.log('Gap timelapse skipped (gap too deep, bus resolved, or no approach)');
      return;
    }
    const replyRef = {
      root: { uri: primary.uri, cid: primary.cid },
      parent: { uri: primary.uri, cid: primary.cid },
    };
    const reply = await postWithVideo(
      agent,
      buildGapVideoPostText(gap, video),
      video.buffer,
      buildGapVideoAltText(gap, pattern, video),
      replyRef,
    );
    console.log(`Timelapse reply: ${reply.url}`);
  } catch (e) {
    console.warn(`Gap timelapse reply failed: ${e.message}`);
  }
}

runBin(main);
