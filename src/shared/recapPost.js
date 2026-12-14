const WINDOW_LABELS = { week: 'this week', month: 'this month' };
const OBSERVED_FOOTER = 'Only what the bot observed; real totals may be higher.';

function titleFor(mode, window, windowLabel) {
  const label = windowLabel || WINDOW_LABELS[window] || window;
  return `📍 Where ${mode === 'bus' ? 'buses' : 'trains'} bunched, ${label}`;
}

function pluralize(n, singular, plural) {
  return `${n} ${n === 1 ? singular : plural}`;
}

// Train ranks stations; bus ranks routes (a week of bus bunching is mostly one
// per stop, so stops don't rank meaningfully). `top`: [{ label, count, detail? }].
function buildBunchingReplyText({ mode, window, windowLabel, total, placeCount, top }) {
  const lines = [titleFor(mode, window, windowLabel)];
  if (total === 0) {
    lines.push('', 'No bunching recorded.');
    return lines.join('\n');
  }
  const places =
    mode === 'bus'
      ? `on ${pluralize(placeCount, 'route', 'routes')}`
      : `at ${pluralize(placeCount, 'station', 'stations')}`;
  lines.push('', `${pluralize(total, 'bunch', 'bunches')} ${places}. Most:`);
  for (const t of top.slice(0, 3)) lines.push(`· ${formatBullet(t)}`);
  lines.push('', OBSERVED_FOOTER);
  return lines.join('\n');
}

function formatBullet(t) {
  return t.detail ? `${t.label} — ${t.detail} (${t.count})` : `${t.label} (${t.count})`;
}

function buildBunchingReplyAlt({ mode, window, windowLabel, total, placeCount, top }) {
  const label = windowLabel || WINDOW_LABELS[window] || window;
  const inPhrase = windowLabel ? `from ${label}` : label;
  if (total === 0) {
    return `Map of Chicago with nothing plotted: no ${mode} bunching was recorded ${inPhrase}.`;
  }
  const list = top.map(formatBullet).join(', ');
  if (mode === 'bus') {
    return `Map of Chicago showing where buses bunched ${inPhrase}: ${pluralize(total, 'bunch', 'bunches')} on ${pluralize(placeCount, 'route', 'routes')}, one amber dot per stop sized by count. The most-bunched routes are drawn and ranked beside the map: ${list}.`;
  }
  return `Map of the CTA train network showing where trains bunched ${inPhrase}: ${pluralize(total, 'bunch', 'bunches')} at ${pluralize(placeCount, 'station', 'stations')}, one white dot per station sized by count. Top stations, numbered on the map and ranked beside it: ${list}.`;
}

function buildGapReplyText({
  mode,
  window,
  windowLabel,
  entries,
  totalGaps,
  routeCount,
  formatRoute,
}) {
  const label = windowLabel || WINDOW_LABELS[window] || window;
  const lines = [`⏰ Headway gaps, ${label}`];
  if (totalGaps === 0 || entries.length === 0) {
    lines.push('', 'No gaps recorded in this window.');
    return lines.join('\n');
  }
  const [nounSing, nounPlur] = mode === 'bus' ? ['route', 'routes'] : ['line', 'lines'];
  const gaps = pluralize(totalGaps, 'gap', 'gaps');
  const routes = pluralize(routeCount ?? entries.length, nounSing, nounPlur);
  lines.push('', `${gaps} observed across ${routes}. Where service was thinnest:`);
  for (const e of entries.slice(0, 3)) {
    lines.push(`· ${formatRoute ? formatRoute(e.route) : e.route} (${e.count})`);
  }
  lines.push('', OBSERVED_FOOTER);
  return lines.join('\n');
}

function buildGapReplyAlt({ mode, window, windowLabel, entries, totalGaps, formatRoute }) {
  const label = windowLabel || WINDOW_LABELS[window] || window;
  const inPhrase = windowLabel ? `from ${label}` : label;
  const subject = mode === 'bus' ? 'bus routes' : 'train lines';
  if (totalGaps === 0 || entries.length === 0) {
    return `Chart showing no headway gaps recorded across ${subject} ${inPhrase}.`;
  }
  const top = entries
    .slice(0, 3)
    .map((e) => `${formatRoute ? formatRoute(e.route) : e.route} (${e.count})`)
    .join(', ');
  return `Horizontal bar chart of headway gaps by ${mode === 'bus' ? 'route' : 'line'} ${inPhrase}: ${totalGaps} total gaps. Worst: ${top}.`;
}

module.exports = {
  buildBunchingReplyText,
  buildBunchingReplyAlt,
  buildGapReplyText,
  buildGapReplyAlt,
  titleFor,
};
