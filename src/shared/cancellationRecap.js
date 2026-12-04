// Trip-cancellation reply for the weekly/monthly recaps (bin/{bus,train}/recap.js):
// trips CTA confirmed cancelled (GTFS-realtime) as a share of trips scheduled,
// over the window's completed, fully observed service days. docs/CTA_GTFS_RT.md.

const store = require('./ctaRtStore');
const { normalizeTrainLine } = require('./observationDescribe');
const { firstThatFits } = require('./post');

// Bus routes need this many scheduled trips in the window to rank by rate, so
// a route that runs a handful of trips can't top the list on one cancellation.
const MIN_BUS_SCHEDULED = 100;
const BUS_ROWS = 5;
const SOURCE_LINE = 'From CTA’s realtime feed.';

function chicagoYmd(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(new Date(ms))
    .replace(/-/g, '');
}

// Service dates from the Chicago date of `since` up to (not including) that of
// `until`: a Sunday-morning weekly run covers the prior Sunday through Saturday.
function serviceDatesInRange(since, until) {
  const out = [];
  const last = chicagoYmd(until);
  for (let t = since; chicagoYmd(t) < last; t += 24 * 60 * 60 * 1000) {
    const d = chicagoYmd(t);
    if (out.at(-1) !== d) out.push(d);
  }
  return out;
}

const keyFor = (kind, route) => (kind === 'train' ? normalizeTrainLine(route) : String(route));

// Per-route totals over the window's fully observed days, or null when none are.
function loadCancellationRecap(
  { kind, since, until, now = Date.now() },
  { read = store.readDailyCancellationInputs } = {},
) {
  const dates = serviceDatesInRange(since, until);
  if (dates.length === 0) return null;
  const { cancellations, scheduled, coverage } = read(dates[0]);
  const polls = new Map(coverage.map((c) => [c.serviceDate, c.polls]));
  const full = new Set(
    dates.filter((d) => (store.coverageFor(d, polls.get(d) || 0, now) ?? 0) >= store.FULL_COVERAGE),
  );
  if (full.size === 0) return null;

  const routes = new Map();
  const row = (route) => {
    if (!routes.has(route)) routes.set(route, { route, cancelled: 0, scheduled: 0 });
    return routes.get(route);
  };
  for (const s of scheduled)
    if (s.kind === kind && full.has(s.serviceDate))
      row(keyFor(kind, s.route)).scheduled += s.scheduled;
  for (const c of cancellations)
    if (c.kind === kind && full.has(c.serviceDate)) row(keyFor(kind, c.route)).cancelled += c.n;

  const list = [...routes.values()]
    .filter((r) => r.scheduled > 0)
    .map((r) => ({ ...r, rate: r.cancelled / r.scheduled }));
  const cancelled = list.reduce((a, r) => a + r.cancelled, 0);
  const sched = list.reduce((a, r) => a + r.scheduled, 0);
  return {
    days: dates.length,
    fullDays: full.size,
    routes: list,
    totals: { cancelled, scheduled: sched, rate: sched > 0 ? cancelled / sched : 0 },
  };
}

function formatPct(rate) {
  const pct = rate * 100;
  return `${pct > 0 && pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

const n = (x) => x.toLocaleString('en-US');
const share = (r) => `${formatPct(r.rate)} (${n(r.cancelled)} of ${n(r.scheduled)})`;

// `formatRoute(key)` → display name ("Blue", "#95 95th").
function buildCancellationReplyText({ mode, windowLabel, recap, formatRoute }) {
  const header =
    mode === 'bus'
      ? `🚫 Bus trips CTA cancelled, ${windowLabel}`
      : `🚫 Trips CTA cancelled, ${windowLabel}`;
  const { totals } = recap;
  const coverageNote =
    recap.fullDays < recap.days
      ? `Based on ${recap.fullDays} of ${recap.days} days fully tracked.`
      : null;
  const footer = [SOURCE_LINE, coverageNote].filter(Boolean).join(' ');

  if (totals.cancelled === 0) {
    return `${header}\n\nNone: 0 of ${n(totals.scheduled)} scheduled trips.\n\n${footer}`;
  }
  const overall = `${formatPct(totals.rate)} of scheduled trips${mode === 'bus' ? ' systemwide' : ''} (${n(totals.cancelled)} of ${n(totals.scheduled)}).`;
  const compose = (rows, { extra = null, withFooter = true } = {}) =>
    [
      header,
      '',
      overall,
      '',
      ...rows,
      ...(extra ? ['', extra] : []),
      ...(withFooter ? ['', footer] : []),
    ].join('\n');

  const byRate = [...recap.routes].sort((a, b) => b.rate - a.rate || b.cancelled - a.cancelled);
  if (mode === 'bus') {
    const ranked = byRate.filter((r) => r.cancelled > 0 && r.scheduled >= MIN_BUS_SCHEDULED);
    const rows = (k) => [
      'Highest rates:',
      ...ranked.slice(0, k).map((r) => `${formatRoute(r.route)} ${share(r)}`),
    ];
    return firstThatFits([
      compose(rows(BUS_ROWS)),
      compose(rows(4)),
      compose(rows(3)),
      compose(rows(3), { withFooter: false }),
    ]);
  }
  const hit = byRate.filter((r) => r.cancelled > 0);
  const none = byRate.filter((r) => r.cancelled === 0).map((r) => formatRoute(r.route));
  const rows = hit.map((r) => `${formatRoute(r.route)} ${share(r)}`);
  const noneLine = none.length > 0 ? `None cancelled: ${none.join(', ')}` : null;
  const shortRows = hit.map((r) => `${formatRoute(r.route)} ${formatPct(r.rate)}`);
  return firstThatFits([
    compose(rows, { extra: noneLine }),
    compose(rows),
    compose(shortRows, { extra: noneLine }),
    compose(shortRows, { withFooter: false }),
  ]);
}

module.exports = {
  MIN_BUS_SCHEDULED,
  serviceDatesInRange,
  loadCancellationRecap,
  buildCancellationReplyText,
};
