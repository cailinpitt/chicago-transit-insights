// Root post of the weekly/monthly recap thread: headline totals vs the prior
// window plus a per-line (train) or worst-routes (bus) scorecard. The replies
// under it carry the detail (bunching map, gap chart, cancellations).

const { getDb } = require('./history');
const { loadGapLeaderboard, rangeForWindow } = require('./recap');
const { loadCancellationRecap, MIN_BUS_SCHEDULED } = require('./cancellationRecap');
const { normalizeTrainLine } = require('./observationDescribe');
const { firstThatFits } = require('./post');

const BUS_ROWS = 8;
const OBSERVED_FOOTER = 'Bunches and gaps are only what the bot observed.';

function loadBunchingByRoute(kind, since, until) {
  return getDb()
    .prepare(`
    SELECT route, COUNT(*) AS count FROM bunching_events
    WHERE kind = ? AND posted = 1 AND ts >= ? AND ts < ?
    GROUP BY route
  `)
    .all(kind, since, until);
}

function totalsFor(kind, since, until, now) {
  const bunching = loadBunchingByRoute(kind, since, until);
  const gaps = loadGapLeaderboard(kind, since, until);
  const cancel = loadCancellationRecap({ kind, since, until, now });
  return {
    bunching,
    gaps,
    cancel,
    bunches: bunching.reduce((s, r) => s + r.count, 0),
    gapCount: gaps.reduce((s, r) => s + r.count, 0),
  };
}

// `lineOrder` (train) fixes the rows to every line; bus ranks routes by
// bunches + gaps and keeps the worst BUS_ROWS.
function loadRecapSummary({ kind, window, since, until, now = Date.now(), lineOrder = null }) {
  const cur = totalsFor(kind, since, until, now);
  const priorRange = rangeForWindow(window, since);
  const prior = totalsFor(kind, priorRange.since, priorRange.until, now);

  const cancelKey = (route) => (kind === 'train' ? normalizeTrainLine(route) : String(route));
  const cancelByRoute = new Map((cur.cancel?.routes || []).map((r) => [r.route, r]));
  const bunchBy = new Map(cur.bunching.map((r) => [r.route, r.count]));
  const gapBy = new Map(cur.gaps.map((r) => [r.route, r.count]));

  const routeIds = lineOrder || [...new Set([...bunchBy.keys(), ...gapBy.keys()])];
  let rows = routeIds.map((route) => {
    const c = cancelByRoute.get(cancelKey(route));
    const rated = c && (kind === 'train' || c.scheduled >= MIN_BUS_SCHEDULED);
    return {
      route,
      bunches: bunchBy.get(route) || 0,
      gaps: gapBy.get(route) || 0,
      cancelRate: rated ? c.rate : null,
    };
  });
  if (!lineOrder) {
    rows = rows
      .sort(
        (a, b) =>
          b.bunches + b.gaps - (a.bunches + a.gaps) ||
          a.route.localeCompare(b.route, 'en', { numeric: true }),
      )
      .slice(0, BUS_ROWS);
  }

  const top = (list, value) =>
    list.length ? list.reduce((a, b) => (value(b) > value(a) ? b : a)) : null;
  const rated = (cur.cancel?.routes || []).filter(
    (r) => r.cancelled > 0 && (kind === 'train' || r.scheduled >= MIN_BUS_SCHEDULED),
  );
  const routeForCancel = (key) =>
    kind === 'train' ? routeIds.find((r) => cancelKey(r) === key) || key : key;
  const topB = top(cur.bunching, (r) => r.count);
  const topG = top(cur.gaps, (r) => r.count);
  const topC = top(rated, (r) => r.rate);
  const leaders = {
    bunches: topB && { route: topB.route, value: topB.count },
    gaps: topG && { route: topG.route, value: topG.count },
    cancelRate: topC && { route: routeForCancel(topC.route), value: topC.rate },
  };

  const pick = (t) => ({
    bunches: t.bunches,
    gaps: t.gapCount,
    cancelRate: t.cancel ? t.cancel.totals.rate : null,
  });
  return {
    current: pick(cur),
    prior: pick(prior),
    cancel: cur.cancel,
    rows,
    leaders,
    routeCount: kind === 'bus' ? new Set([...bunchBy.keys(), ...gapBy.keys()]).size : null,
  };
}

function formatPct(rate) {
  const pct = rate * 100;
  return `${pct > 0 && pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

// "▲ 12%" for counts, "▲ 1.2 pts" for rates; null when there's no baseline.
function formatDelta(cur, prev, { rate = false } = {}) {
  if (cur == null || prev == null) return null;
  if (rate) {
    const pts = (cur - prev) * 100;
    if (Math.abs(pts) < 0.05) return 'no change';
    return `${pts > 0 ? '▲' : '▼'} ${Math.abs(pts).toFixed(1)} pts`;
  }
  if (prev === 0) return null;
  const pct = Math.round(((cur - prev) / prev) * 100);
  if (pct === 0) return 'no change';
  return `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%`;
}

const n = (x) => x.toLocaleString('en-US');

function summaryTitle(mode, window, windowLabel) {
  const emoji = mode === 'bus' ? '🚌' : '🚆';
  const noun = mode === 'bus' ? 'CTA buses' : 'CTA trains';
  return `${emoji} ${noun}, ${window === 'month' ? 'month' : 'week'} in review: ${windowLabel}`;
}

function buildSummaryText({ mode, window, windowLabel, summary, formatRoute }) {
  const { current: cur, prior, leaders } = summary;
  const vs = window === 'month' ? 'vs prior month' : 'vs prior week';
  const stats = (withVs) => {
    const line = (base, d) => (d ? `${base} (${withVs ? `${d} ${vs}` : d})` : base);
    const out = [
      line(`${n(cur.bunches)} bunches`, formatDelta(cur.bunches, prior.bunches)),
      line(`${n(cur.gaps)} headway gaps`, formatDelta(cur.gaps, prior.gaps)),
    ];
    if (cur.cancelRate != null) {
      out.push(
        line(
          `${formatPct(cur.cancelRate)} of trips cancelled`,
          formatDelta(cur.cancelRate, prior.cancelRate, { rate: true }),
        ),
      );
    }
    return out;
  };
  const callouts = [
    ['Most bunching', leaders.bunches, (v) => v],
    ['Most gaps', leaders.gaps, (v) => v],
    ['Highest cancel rate', leaders.cancelRate, formatPct],
  ]
    .filter(([, l]) => l)
    .map(([label, l, fmt]) => `${label}: ${formatRoute(l.route)} (${fmt(l.value)})`);
  const compose = (withVs, withCallouts) =>
    [
      summaryTitle(mode, window, windowLabel),
      '',
      ...stats(withVs),
      ...(withCallouts && callouts.length ? ['', ...callouts] : []),
      '',
      `Details by ${mode === 'bus' ? 'route' : 'line'} in the thread 🧵`,
    ].join('\n');
  return firstThatFits([compose(true, true), compose(false, true), compose(false, false)]);
}

function buildSummaryAlt({ mode, windowLabel, summary, formatRoute }) {
  const { current: cur } = summary;
  const subject = mode === 'bus' ? 'CTA bus routes with the most problems' : 'every CTA train line';
  const parts = [
    `Scorecard for ${windowLabel}: ${n(cur.bunches)} bunches, ${n(cur.gaps)} headway gaps`,
  ];
  if (cur.cancelRate != null) parts.push(`${formatPct(cur.cancelRate)} of trips cancelled`);
  const rows = summary.rows
    .map(
      (r) =>
        `${formatRoute(r.route)}: ${r.bunches} bunches, ${r.gaps} gaps${r.cancelRate != null ? `, ${formatPct(r.cancelRate)} cancelled` : ''}`,
    )
    .join('; ');
  return `${parts.join(', ')}. Table of ${subject}: ${rows}.`;
}

module.exports = {
  loadRecapSummary,
  buildSummaryText,
  buildSummaryAlt,
  summaryTitle,
  formatDelta,
  formatPct,
  OBSERVED_FOOTER,
};
