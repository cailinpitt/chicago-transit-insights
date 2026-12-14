#!/usr/bin/env node
// Metra recap — weekly/monthly thread posted to @metrainsights (loginMetra, the
// analytics account). The Metra sibling of bin/train/recap.js:
//   root     — summary scorecard (on-time %, cancelled, late vs prior window)
//   reply 1  — per-line on-time chart
//   reply 2  — how late the late trains were
//   reply 3  — cancellations, confirmed vs inferred
//
// Metra's rider-facing story is schedule adherence:
//   reliability = (scheduled − disrupted) / scheduled
//   disrupted   = cancelled (confirmed or inferred) + ran 15+ min late
// Both numerator inputs come from disruption_events (kind='metra', 90-day
// rolloff — covers week AND month); the scheduled-trip denominator is counted
// from the static GTFS index (trips whose service_id is active each day in the
// window). The detector (src/metra/recap.js) is pure; this bin wires it to the
// DB, the index, the renderer, and Bluesky.
//
// Cadence: weekly + monthly, mirroring bus-/train-recap (see cron/crontab.txt).

require('../../src/shared/env');

const Path = require('node:path');
const Fs = require('node:fs');

const argv = require('minimist')(process.argv.slice(2));

const { setup, writeDryRunAsset, runBin } = require('../../src/shared/runBin');
const { rangeForWindow } = require('../../src/shared/recap');
const { getMetraDisruptions } = require('../../src/shared/history');
const { activeServiceIds, chicagoDateStr } = require('../../src/metra/schedule');
const { LINE_COLORS } = require('../../src/metra/lines');
const {
  buildRecap,
  chartEntries,
  buildPostText,
  buildAltText,
  buildSummaryText,
  buildSummaryAlt,
  buildDelaysReplyText,
  buildCancellationsReplyText,
} = require('../../src/metra/recap');
const { renderRecapChart } = require('../../src/map/metra/recapChart');
const { renderMetraRecapSummary } = require('../../src/map/metra/recapSummary');
const { loginMetra, postWithImage, postText } = require('../../src/metra/bluesky');
const { publishThread } = require('../../src/shared/postThread');

const DRY_RUN = process.env.METRA_DRY_RUN === '1' || argv['dry-run'];
const HALF_DAY_MS = 12 * 60 * 60 * 1000;

function loadIndex() {
  try {
    const p = Path.join(__dirname, '..', '..', 'data', 'metra-gtfs', 'index.json');
    return JSON.parse(Fs.readFileSync(p, 'utf8'));
  } catch (_e) {
    return null;
  }
}

// Scheduled trip count per line across every service day in [since, until). Steps
// every 12h with a date-string dedup so a DST-short day is never skipped and a
// DST-long day is never double-counted. Uses the CURRENT static schedule as the
// baseline — Metra timetables change rarely, so it's a sound denominator for a
// recent week/month.
function scheduledCountsByLine(index, since, until) {
  const counts = {};
  const seen = new Set();
  for (let ms = since; ms < until; ms += HALF_DAY_MS) {
    const dateStr = chicagoDateStr(ms);
    if (seen.has(dateStr)) continue;
    seen.add(dateStr);
    const active = activeServiceIds(index, dateStr);
    for (const trip of Object.values(index.trips || {})) {
      if (!active.has(trip.service_id)) continue;
      counts[trip.route_id] = (counts[trip.route_id] || 0) + 1;
    }
  }
  return counts;
}

async function main() {
  setup();
  const window = argv.window || 'month';
  if (window !== 'week' && window !== 'month') {
    console.error(`Unknown --window: ${window}. Use week or month.`);
    process.exit(1);
  }

  const index = loadIndex();
  if (!index) {
    console.error('metra recap: schedule index missing — run fetch-metra-gtfs first');
    return;
  }

  const { since, until, label: windowLabel } = rangeForWindow(window);
  console.log(`Metra recap, ${window} (${windowLabel})`);

  const recapFor = (from, to) =>
    buildRecap({
      events: getMetraDisruptions(from, to),
      scheduledByLine: scheduledCountsByLine(index, from, to),
    });
  const recap = recapFor(since, until);
  const priorRange = rangeForWindow(window, since);
  const prior = recapFor(priorRange.since, priorRange.until);

  const { systemwide } = recap;
  console.log(
    `  ${systemwide.scheduled} scheduled trips · ${systemwide.cancelled} cancelled · ${systemwide.delayed} delayed (≥15min) → ${systemwide.reliabilityPct}% on-time`,
  );

  if (systemwide.scheduled === 0) {
    console.log('No Metra schedule data for this window — nothing to post.');
    return;
  }

  const posts = [
    {
      name: 'summary',
      text: buildSummaryText({ recap, prior, window, windowLabel }),
      alt: buildSummaryAlt({ recap, windowLabel }),
      image: await renderMetraRecapSummary({ recap, prior, window, windowLabel }),
    },
    {
      name: 'on-time',
      text: buildPostText({ recap, windowLabel }),
      alt: buildAltText({ recap, windowLabel }),
      image: await renderRecapChart({
        entries: chartEntries(recap),
        window,
        windowLabel,
        lineColors: LINE_COLORS,
      }),
    },
  ];
  if (systemwide.delayed > 0) {
    posts.push({ name: 'delays', text: buildDelaysReplyText({ recap, windowLabel }) });
  }
  if (systemwide.cancelled > 0) {
    posts.push({
      name: 'cancellations',
      text: buildCancellationsReplyText({ recap, windowLabel }),
    });
  }

  if (DRY_RUN) {
    for (const p of posts) {
      console.log(`\n--- DRY RUN (${p.name}) ---\n${p.text}`);
      if (p.image) {
        const out = writeDryRunAsset(p.image, `recap-metra-${window}-${p.name}-${Date.now()}.jpg`);
        console.log(`\nAlt: ${p.alt}\nImage: ${out}`);
      }
    }
    return;
  }

  const agent = await loginMetra();
  await publishThread(agent, posts, { postWithImage, postText });
}

if (require.main === module) {
  runBin(main);
}

module.exports = { scheduledCountsByLine };
