const { names: routeNames } = require('./routes');
const { formatCallouts } = require('../shared/history');
const {
  formatMinutes,
  elapsedMinutesLabel,
  formatDistance,
  formatDeviation,
} = require('../shared/format');
const { firstThatFits } = require('../shared/post');

function routeTitle(route) {
  const name = routeNames[route];
  return name ? `Route ${route} (${name})` : `Route ${route}`;
}

function buildPostText(gap, pattern, stop, callouts = [], opts = {}) {
  // `leading` is the bus already past the gap (last seen); `trailing` is the
  // next one a rider is waiting for. "(last)/(next)" read as ambiguous, so spell
  // the rider roles out — the map tags the two discs L/N to match. When the
  // caller supplies schedule adherence (opts.leadingDev/trailingDev, minutes,
  // + late / − early) we append it; an unplaceable bus keeps the bare id.
  const devSuffix = (min) => {
    const d = formatDeviation(min);
    return d ? ` (${d})` : '';
  };
  const lastSeen = gap.leading?.vid ? `#${gap.leading.vid}${devSuffix(opts.leadingDev)}` : null;
  const nextUp = gap.trailing?.vid ? `#${gap.trailing.vid}${devSuffix(opts.trailingDev)}` : null;
  const busesLine =
    lastSeen || nextUp
      ? `\n\n${[lastSeen && `Last seen: ${lastSeen}`, nextUp && `Next up: ${nextUp}`].filter(Boolean).join(' · ')}`
      : '';
  // Name the empty stretch as a range between the stops flanking it. A long gap
  // can span several stops, so "near <stop>" both under-states the hole and
  // disagrees with the map. Fall back to the single anchor stop when a flank is
  // missing (e.g. a gap reaching toward a terminal), and to nothing otherwise.
  const before = gap.flankBefore?.stopName;
  const after = gap.flankAfter?.stopName;
  const mid = stop?.stopName;
  let whereClause = '';
  if (before && after) whereClause = ` between ${before} and ${after}`;
  else if (before || after) whereClause = ` past ${before || after}`;
  else if (mid) whereClause = ` near ${mid}`;
  // Shorter fallback for long stop names: one stop instead of two.
  const shortWhere = mid ? ` near ${mid}` : before || after ? ` past ${before || after}` : '';
  // When the gap dwarfs the headway yet the next-up bus is close to schedule,
  // the wait isn't a late bus — it's the trips that should run between these two
  // buses not being on the street (cancelled / short-turned / never dispatched).
  // Spell that out so the adherence line doesn't read as contradicting the gap.
  // Only fires when we could place the next-up bus AND a late bus genuinely
  // can't account for the hole; otherwise the adherence already tells the story.
  const NEAR_SCHEDULE_MIN = 6;
  const explainMissing =
    opts.trailingDev != null &&
    Math.abs(opts.trailingDev) <= NEAR_SCHEDULE_MIN &&
    gap.expectedMin > 0 &&
    gap.gapMin >= 2 * gap.expectedMin;
  const missingLine = explainMissing
    ? '\n\nBoth buses here are near schedule — the gap is from trips missing between them.'
    : '';
  // CTA-confirmed cancellations in this direction scheduled to be running now
  // (opts.cancelledNow, ghostCancellations.cancelledRunningNow); shown when > 0.
  const n = opts.cancelledNow;
  const cancelledLine =
    n > 0
      ? `\n\nCTA has cancelled ${n} ${pattern.direction} trip${n === 1 ? '' : 's'} that should be running now.`
      : '';
  // Frame the number as a gap *between buses*, not "no bus for ~N min" — that
  // older phrasing read as "N minutes since a bus was here," but the span
  // measures the distance between the two buses bracketing the stretch. Tilde:
  // a distance/speed estimate, not a measured ETA.
  const tail = formatCallouts(callouts);
  const compose = ({
    at = whereClause,
    buses = busesLine,
    missing = missingLine,
    cancelled = cancelledLine,
    extra = tail,
  } = {}) => {
    const base = `🕳️ ${routeTitle(gap.route)} — ${pattern.direction}\n\nNo buses${at} — a ~${formatMinutes(gap.gapMin)} gap, scheduled around every ${formatMinutes(gap.expectedMin)} this hour${buses}${missing}${cancelled}`;
    return extra ? `${base}\n\n${extra}` : base;
  };
  // Bluesky caps posts at 300 graphemes. Shed optional detail, least important
  // first, rather than have the post rejected (bus-gaps lost ~15 posts/day to
  // this before).
  return firstThatFits([
    compose(),
    compose({ missing: '' }),
    compose({ missing: '', buses: '' }),
    compose({ missing: '', buses: '', at: shortWhere }),
    compose({ missing: '', buses: '', at: shortWhere, extra: '' }),
    compose({ missing: '', buses: '', at: shortWhere, extra: '', cancelled: '' }),
  ]);
}

function buildAltText(gap, pattern, stop) {
  const before = gap.flankBefore?.stopName;
  const after = gap.flankAfter?.stopName;
  const mid = stop?.stopName;
  let whereClause = ' between buses';
  if (before && after) whereClause = ` with no buses between ${before} and ${after}`;
  else if (mid) whereClause = ` between buses near ${mid}`;
  return `Map of ${routeTitle(gap.route)} ${pattern.direction.toLowerCase()} showing a ${formatMinutes(gap.gapMin)} gap${whereClause}.`;
}

// Timelapse reply text. The clip is framed at the gap *midpoint* (videoStop, in
// bin/bus/gaps.js — its name rides on `result.stopName`), and the trailing
// ("Next up") bus is filmed closing on it — so the reply names that midpoint
// stop and flags it as "the middle of the gap" to explain why the bus still has
// distance to cover (it's only crossing the back half). Tying the vehicle id to
// the still post's "Next up: #N" line keeps the thread coherent. Progress is the
// concrete remaining distance, not a vague bucket.
function buildGapVideoPostText(gap, result) {
  const station = result.stopName;
  const run = gap.trailing?.vid ? ` (#${gap.trailing.vid})` : '';
  const elapsed = elapsedMinutesLabel(result.elapsedSec);
  const lead = `~${result.gapMin} min ${routeTitle(gap.route)} gap.`;
  if (result.reached) {
    const where = station ? `${station} — the middle of the gap —` : 'the middle of the gap';
    return `${lead} The next bus${run} reached ${where} ${elapsed} later.`;
  }
  const remaining = formatDistance(Math.max(0, result.endDistFt || 0));
  const where = station ? `${station} — the middle of the gap` : 'the middle of the gap';
  return `${lead} ${elapsed} later, the next bus${run} had closed to within ~${remaining} of ${where}.`;
}

function buildGapVideoAltText(gap, pattern, result) {
  const stop = result.stopName;
  const where = stop ? `${stop}, the middle of the gap,` : 'the middle of the gap';
  return `Timelapse map of ${routeTitle(gap.route)} ${pattern.direction.toLowerCase()}: the next bus closing on ${where} over ${formatMinutes(result.elapsedSec / 60)}.`;
}

module.exports = { buildPostText, buildAltText, buildGapVideoPostText, buildGapVideoAltText };
