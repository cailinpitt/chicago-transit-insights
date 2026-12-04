#!/usr/bin/env node
require('../../src/shared/env');

const argv = require('minimist')(process.argv.slice(2));

const { LINE_COLORS, LINE_NAMES, shortStationName } = require('../../src/train/api');
const { getLatestTrainPositions } = require('../../src/shared/liveSnapshots');
const { detectAllTrainGaps } = require('../../src/train/gaps');
const { renderTrainGap } = require('../../src/map');
const { captureTrainGapVideo } = require('../../src/train/gapVideo');
const { loginTrain, postWithImage, postText, postWithVideo } = require('../../src/train/bluesky');
const { isOnCooldown } = require('../../src/shared/state');
const { commitAndPost } = require('../../src/shared/postDetection');
const {
  expectedTrainHeadwayMin,
  isTrainLoopLine,
  trainDirectionId,
} = require('../../src/shared/gtfs');
const {
  cancelledRunningNow,
  trainDirectionMatcher,
} = require('../../src/shared/ghostCancellations');
const history = require('../../src/shared/history');
const {
  recentPulseOnLine,
  recentGhostOnLine,
  chicagoStartOfRushPeriod,
  recordMetaSignal,
} = require('../../src/shared/history');
const { setup, writeDryRunAsset, runBin } = require('../../src/shared/runBin');
const {
  buildPostText,
  buildAltText,
  buildGapVideoPostText,
  buildGapVideoAltText,
} = require('../../src/train/gapPost');
const trainLines = require('../../src/train/data/trainLines.json');
const trainStations = require('../../src/train/data/trainStations.json');

const { findStationByDestination } = require('../../src/train/findStation');
const { trainScheduleDeviationMin } = require('../../src/train/adherence');

const TRAIN_GAP_DAILY_CAP = 2;

// Flank-station endpoints for a gap, short-named, so a roundup bullet can read
// "between A and B" without re-deriving the segment (meta_signals roll off at
// 48h, so it has to be stored at detection time). Stored on the meta_signal
// detail only — deliberately NOT as observation from/to_station, which would
// pull the roundup onto those stations' pages. A gap names a stretch; it isn't
// an event "at" either stop.
function gapSegmentDetail(g) {
  return {
    fromStation: g.flankBefore?.name ? shortStationName(g.flankBefore.name) : null,
    toStation: g.flankAfter?.name ? shortStationName(g.flankAfter.name) : null,
  };
}

async function main() {
  setup();

  const trains = getLatestTrainPositions();
  console.log(`Got ${trains.length} trains`);

  const gaps = detectAllTrainGaps(
    trains,
    trainLines,
    trainStations,
    findStationByDestination,
    (line, destStation) => expectedTrainHeadwayMin(line, destStation),
  );

  if (gaps.length === 0) {
    console.log('No significant train gaps detected');
    return;
  }

  console.log(`Found ${gaps.length} candidate gap(s); picking best available:`);
  for (const g of gaps) {
    console.log(
      `  ${LINE_NAMES[g.line]} ${g.trDr} — gap ${Math.round(g.gapMin)} min vs ${g.expectedMin} expected (ratio ${g.ratio.toFixed(2)})`,
    );
  }

  let gap = null;
  // Set when the chosen candidate broke through an active cooldown via the
  // severity-margin gate (see commitAndPost for why this matters).
  let cooldownOverridden = false;
  for (const candidate of gaps) {
    const dirKey = `train_gap_${candidate.line}_${candidate.trDr}`;
    const lineKey = `train_gap_line_${candidate.line}`;
    if (!argv['dry-run']) {
      const dirCd = isOnCooldown(dirKey);
      const lineCd = isOnCooldown(lineKey);
      // Both direction and line cooldown allow strictly-more-severe
      // escalations through (1.25× ratio margin) — mirrors the bunching
      // path. Without the margin, ratios would flap on the same incident
      // because schedule-derived expectedMin drifts.
      const cooldownAllows = history.gapCooldownAllows({
        kind: 'train',
        route: candidate.line,
        candidate: { ratio: candidate.ratio },
      });
      const dirCdOverride = dirCd && cooldownAllows;
      const lineCdOverride = lineCd && cooldownAllows;
      if ((dirCd && !dirCdOverride) || (lineCd && !lineCdOverride)) {
        const which = dirCd && !dirCdOverride ? 'direction' : 'line';
        console.log(`  skip ${LINE_NAMES[candidate.line]} ${candidate.trDr}: ${which} on cooldown`);
        history.recordGap({
          kind: 'train',
          route: candidate.line,
          direction: candidate.trDr,
          gapFt: candidate.gapFt,
          gapMin: candidate.gapMin,
          expectedMin: candidate.expectedMin,
          ratio: candidate.ratio,
          nearStop: candidate.nearStation?.name || candidate.leading.nextStation,
          posted: false,
        });
        recordMetaSignal({
          kind: 'train',
          line: candidate.line,
          direction: candidate.trDr,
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
      if (dirCdOverride || lineCdOverride) {
        const which = dirCdOverride ? 'direction' : 'line';
        console.log(
          `  override ${which} cooldown for ${LINE_NAMES[candidate.line]} ${candidate.trDr}: ${candidate.ratio.toFixed(2)}× clears decaying-margin or sustained-severity gate`,
        );
        cooldownOverridden = true;
      }
      const capAllows = history.gapCapAllows({
        kind: 'train',
        route: candidate.line,
        candidate: { ratio: candidate.ratio },
        cap: TRAIN_GAP_DAILY_CAP,
        windowStartTs: chicagoStartOfRushPeriod(Date.now()),
      });
      let capExemption = null;
      if (!capAllows) {
        const recentPulse = recentPulseOnLine({
          kind: 'train',
          line: candidate.line,
          withinMs: 30 * 60 * 1000,
        });
        const recentGhost = recentGhostOnLine({
          kind: 'train',
          line: candidate.line,
          withinMs: 90 * 60 * 1000,
        });
        if (recentPulse) {
          capExemption = `recent pulse@${Math.round((Date.now() - recentPulse.ts) / 60000)}m`;
        } else if (recentGhost) {
          capExemption = `recent ghost@${Math.round((Date.now() - recentGhost.ts) / 60000)}m`;
        }
      }
      if (!capAllows && !capExemption) {
        console.log(
          `  skip ${LINE_NAMES[candidate.line]} ${candidate.trDr}: line at rush-period cap (${TRAIN_GAP_DAILY_CAP}) and not more severe than this period's posts`,
        );
        history.recordGap({
          kind: 'train',
          route: candidate.line,
          direction: candidate.trDr,
          gapFt: candidate.gapFt,
          gapMin: candidate.gapMin,
          expectedMin: candidate.expectedMin,
          ratio: candidate.ratio,
          nearStop: candidate.nearStation?.name || candidate.leading.nextStation,
          posted: false,
        });
        recordMetaSignal({
          kind: 'train',
          line: candidate.line,
          direction: candidate.trDr,
          source: 'gap',
          severity: Math.min(1, candidate.ratio / 4),
          detail: { ratio: candidate.ratio, suppressed: 'cap', ...gapSegmentDetail(candidate) },
          posted: false,
        });
        continue;
      }
      if (capExemption) {
        console.log(
          `  cap-exempt ${LINE_NAMES[candidate.line]} ${candidate.trDr}: ${capExemption}`,
        );
      }
    }
    gap = candidate;
    break;
  }

  if (!gap) {
    console.log('All candidates filtered (cooldown), nothing to post');
    return;
  }

  console.log(
    `Posting: ${LINE_NAMES[gap.line]} Line toward ${gap.leading.destination} — ${Math.round(gap.gapMin)} min gap (${gap.ratio.toFixed(2)}x expected)`,
  );

  const callouts = history.gapCallouts({
    kind: 'train',
    route: gap.line,
    routeLabel: `${LINE_NAMES[gap.line]} Line`,
    ratio: gap.ratio,
  });
  if (callouts.length > 0) console.log(`Callouts: ${callouts.join(' · ')}`);

  console.log('Rendering map...');
  let image;
  try {
    image = await renderTrainGap(gap, LINE_COLORS, trainLines, trainStations);
  } catch (e) {
    console.warn(`Map render failed (${e.message}); will post text-only`);
    image = null;
  }
  // Loop lines carry both legs of a round trip under one GTFS direction, so a
  // per-direction count could include trips heading the other way: skip them.
  let cancelledNow = null;
  if (!isTrainLoopLine(gap.line)) {
    const dirId = trainDirectionId(
      gap.line,
      findStationByDestination(gap.line, gap.leading.destination),
    );
    if (dirId != null)
      cancelledNow = cancelledRunningNow({
        kind: 'train',
        route: gap.line,
        matchesDirection: trainDirectionMatcher(dirId),
        now: Date.now(),
      });
  }
  if (cancelledNow) console.log(`CTA cancellations running now in this direction: ${cancelledNow}`);
  // Schedule adherence for the two trains flanking the gap (+ late / − early).
  const leadingDev = trainScheduleDeviationMin(gap.leading, Date.now());
  const trailingDev = trainScheduleDeviationMin(gap.trailing, Date.now());
  if (leadingDev != null || trailingDev != null) {
    console.log(
      `Schedule adherence: last-seen #${gap.leading?.rn} ${leadingDev != null ? `${leadingDev.toFixed(1)}m` : 'n/a'}, next-up #${gap.trailing?.rn} ${trailingDev != null ? `${trailingDev.toFixed(1)}m` : 'n/a'}`,
    );
  }
  const text = buildPostText(gap, callouts, { cancelledNow, leadingDev, trailingDev });
  const alt = buildAltText(gap);

  if (argv['dry-run']) {
    const outPath = writeDryRunAsset(
      image,
      `train-gap-${LINE_NAMES[gap.line].toLowerCase()}-${Date.now()}.jpg`,
    );
    console.log(`\n--- DRY RUN ---\n${text}\n\nAlt: ${alt}\nImage: ${outPath}`);
    if (argv.video) {
      const ticks = argv.ticks ? Number(argv.ticks) : undefined;
      const tickMs = argv['tick-ms'] ? Number(argv['tick-ms']) : undefined;
      const interpolate = argv.interpolate ? Number(argv.interpolate) : undefined;
      console.log(`\nCapturing gap timelapse (ticks=${ticks || 'default'})...`);
      const video = await captureTrainGapVideo(gap, LINE_COLORS, trainLines, trainStations, {
        ticks,
        tickMs,
        interpolate,
      });
      if (!video) {
        console.log('Gap timelapse skipped (gap too deep, train resolved, or no approach)');
      } else {
        const videoPath = writeDryRunAsset(
          video.buffer,
          `train-gap-${LINE_NAMES[gap.line].toLowerCase()}-${Date.now()}.mp4`,
        );
        console.log(`Video: ${videoPath}\n${buildGapVideoPostText(gap, video)}`);
      }
    }
    return;
  }

  const dirKey = `train_gap_${gap.line}_${gap.trDr}`;
  const lineKey = `train_gap_line_${gap.line}`;
  const baseEvent = {
    kind: 'train',
    route: gap.line,
    direction: gap.trDr,
    gapFt: gap.gapFt,
    gapMin: gap.gapMin,
    expectedMin: gap.expectedMin,
    ratio: gap.ratio,
    nearStop: gap.nearStation?.name || gap.leading.nextStation,
  };
  const result = await commitAndPost({
    cooldownKeys: [dirKey, lineKey],
    forceClearCooldown: cooldownOverridden,
    recordSkip: () => history.recordGap({ ...baseEvent, posted: false }),
    agentLogin: loginTrain,
    image,
    text,
    alt,
    // Record both the typed gap_event and a meta_signal — the meta_signal
    // lets incident-roundup correlate this gap with any other detector that
    // fires on the same line, even though the gap itself was already posted.
    // Without it, posted gaps disappear from the roundup's view and a real
    // multi-detector incident on a line can fly under the cross-detector
    // threshold simply because its loudest signal already had its own post.
    // Mirrors the pattern already used by ghosts.
    recordPosted: (primary) => {
      history.recordGap({ ...baseEvent, posted: true, postUri: primary.uri });
      recordMetaSignal({
        kind: 'train',
        line: gap.line,
        direction: gap.trDr,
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

  // Timelapse reply: follow the next train approaching the wait stop. Non-fatal
  // — the primary gap post already went out. Returns null (no reply) when the
  // gap is too deep to frame usefully or the train doesn't close in — those
  // stay a still map, by design.
  try {
    console.log('Capturing train gap timelapse...');
    const video = await captureTrainGapVideo(gap, LINE_COLORS, trainLines, trainStations);
    if (!video) {
      console.log('Gap timelapse skipped (gap too deep, train resolved, or no approach)');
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
      buildGapVideoAltText(gap, video),
      replyRef,
    );
    console.log(`Timelapse reply: ${reply.url}`);
  } catch (e) {
    console.warn(`Gap timelapse reply failed: ${e.message}`);
  }
}

runBin(main);
