// Root image of the Metra recap thread: the same scorecard as the CTA recaps
// (src/map/recapSummary.js), with on-time %, cancellations and late trips.

const { renderScorecard, lineChip } = require('../recapSummary');
const { LINE_NAMES, LINE_COLORS } = require('../../metra/lines');
const { chartEntries, formatDelta } = require('../../metra/recap');

const count = (v) => (v ?? 0).toLocaleString('en-US');

function renderMetraRecapSummary({ recap, prior, window, windowLabel }) {
  const s = recap.systemwide;
  const p = prior?.systemwide?.scheduled > 0 ? prior.systemwide : null;
  const vs = window === 'month' ? 'vs prior month' : 'vs prior week';
  const withVs = (d) => (d ? `${d} ${vs}` : null);
  return renderScorecard({
    title: `Metra · ${window === 'month' ? 'month' : 'week'} in review`,
    subtitle: `${windowLabel} · ${count(s.scheduled)} scheduled trips`,
    tiles: [
      {
        label: 'On time',
        value: s.reliabilityPct == null ? '—' : `${s.reliabilityPct.toFixed(1)}%`,
        note: withVs(formatDelta(s.reliabilityPct, p?.reliabilityPct, { pts: true })),
      },
      {
        label: 'Trips cancelled',
        value: count(s.cancelled),
        note: withVs(formatDelta(s.cancelled, p?.cancelled)),
      },
      {
        label: 'Trips 15+ min late',
        value: count(s.delayed),
        note: withVs(formatDelta(s.delayed, p?.delayed)),
      },
    ],
    firstColLabel: 'Line · least on time first',
    nameW: 420,
    columns: [
      { label: 'On time', value: (r) => r.reliabilityPct, format: (v) => `${v.toFixed(1)}%` },
      { label: 'Cancelled', value: (r) => r.cancelled, format: count, bar: true, barOffset: 64 },
      { label: 'Late', value: (r) => r.delayed, format: count, bar: true, barOffset: 74 },
    ],
    rows: chartEntries(recap),
    rowLabel: (x, cy, r, maxW) =>
      lineChip(x, cy, LINE_COLORS[r.line], LINE_NAMES[r.line] || r.line, maxW, 26),
    footer: 'On time = within 15 min and not cancelled. Late = 15+ min behind schedule.',
  });
}

module.exports = { renderMetraRecapSummary };
