// Metra recap — the weekly/monthly performance digest, the Metra analog of the
// CTA bus/train recaps (src/shared/recap.js). Pure aggregation: the bin
// (bin/metra/recap.js) reads disruption_events + the schedule index and injects
// them here, so this module is unit-testable with no DB/clock.
//
// Mental model: Metra is timetabled, so the rider-facing performance number is
// "what fraction of scheduled trains ran roughly on time." We define
//   reliability = (scheduled − disrupted) / scheduled
// where a trip is "disrupted" if it was cancelled (confirmed or inferred) OR ran
// 15+ min late. Those are exactly the events Phase 2/3 record to
// disruption_events (kind='metra'), 90-day rolloff — so this works for both the
// weekly and the monthly window. The scheduled-trip denominator comes from the
// static GTFS index (count of trips whose service_id is active on each day in the
// window), injected as `scheduledByLine`.
//
// This is descriptive data, not an editorial verdict — we report the percentage
// and the counts, never a letter grade (see the killed A–F grade rationale).

const { LINE_NAMES } = require('./lines');
const { firstThatFits } = require('../shared/post');

function round1(n) {
  return Math.round(n * 10) / 10;
}

// One trip can be recorded once per source bucket (the bin dedups by
// trip_id+serviceDate), so a delayed trip and a cancelled trip are distinct
// rows. `disrupted` = cancelled + delayed; reliability subtracts that from the
// scheduled count. A line with no scheduled trips in the window (index gap) gets
// reliabilityPct: null and is dropped from the chart/text rather than shown as 0%.
function buildRecap({ events, scheduledByLine }) {
  const byLine = new Map();
  const ensure = (line) => {
    if (!byLine.has(line)) {
      byLine.set(line, { line, scheduled: 0, cancelled: 0, inferred: 0, delayed: 0 });
    }
    return byLine.get(line);
  };

  // Seed from the schedule so a line with zero incidents still appears at 100%.
  for (const [line, scheduled] of Object.entries(scheduledByLine || {})) {
    ensure(line).scheduled = scheduled;
  }

  let worstDelay = null;
  const delays = [];
  for (const ev of events || []) {
    const rec = ensure(ev.line);
    if (ev.source === 'delay') {
      rec.delayed += 1;
      const min = ev.evidence?.delayMin;
      if (Number.isFinite(min)) {
        delays.push({
          line: ev.line,
          delayMin: min,
          headsign: ev.evidence?.headsign || null,
          depLabel: ev.evidence?.scheduledDepLabel || null,
          depTs: ev.evidence?.scheduledDepTs ?? ev.ts ?? null,
        });
      }
      if (Number.isFinite(min) && (!worstDelay || min > worstDelay.delayMin)) {
        worstDelay = {
          line: ev.line,
          delayMin: min,
          headsign: ev.evidence?.headsign || null,
          depLabel: ev.evidence?.scheduledDepLabel || null,
        };
      }
    } else {
      // 'cancellation' or 'cancellation-inferred'
      rec.cancelled += 1;
      if (ev.source === 'cancellation-inferred') rec.inferred += 1;
    }
  }

  const lines = [...byLine.values()].map((r) => {
    const disrupted = r.cancelled + r.delayed;
    const reliabilityPct =
      r.scheduled > 0 ? round1(((r.scheduled - disrupted) / r.scheduled) * 100) : null;
    return { ...r, disrupted, reliabilityPct };
  });

  // Systemwide totals fold in only lines we have a denominator for, so the
  // headline percentage is honest (a line with incidents but no schedule data
  // would otherwise drag the numerator without a matching denominator).
  let sScheduled = 0;
  let sCancelled = 0;
  let sDelayed = 0;
  let sInferred = 0;
  for (const r of lines) {
    if (r.scheduled <= 0) continue;
    sScheduled += r.scheduled;
    sCancelled += r.cancelled;
    sInferred += r.inferred;
    sDelayed += r.delayed;
  }
  const sDisrupted = sCancelled + sDelayed;
  const systemwide = {
    scheduled: sScheduled,
    cancelled: sCancelled,
    inferred: sInferred,
    delayed: sDelayed,
    disrupted: sDisrupted,
    reliabilityPct: sScheduled > 0 ? round1(((sScheduled - sDisrupted) / sScheduled) * 100) : null,
  };

  delays.sort((a, b) => b.delayMin - a.delayMin);
  return { lines, systemwide, worstDelay, delays };
}

// Chart rows: lines with a real denominator, least-reliable first (worst on top,
// like the gap chart leads with the worst offender).
function chartEntries(recap) {
  return recap.lines
    .filter((r) => r.reliabilityPct != null && r.scheduled > 0)
    .sort((a, b) => a.reliabilityPct - b.reliabilityPct || b.scheduled - a.scheduled);
}

function pluralize(n, singular, plural) {
  return `${n.toLocaleString('en-US')} ${n === 1 ? singular : plural}`;
}

// Compact worst-delay label: "6:30 PM Aurora (BNSF)" — departure + headsign +
// line. Pieces that are missing are simply dropped.
function worstDelayLabel(w) {
  if (!w) return null;
  const head = [w.depLabel, w.headsign].filter(Boolean).join(' ');
  const name = LINE_NAMES[w.line] || w.line;
  const subject = head || name;
  return head ? `${subject} (${name})` : subject;
}

const n = (x) => x.toLocaleString('en-US');
const lineName = (line) => LINE_NAMES[line] || line;
const pct = (v) => `${v.toFixed(1)}%`;
const DAY_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short' });

// "▲ 1.2 pts" for percentages, "▲ 12%" for counts; null without a baseline.
function formatDelta(cur, prev, { pts = false } = {}) {
  if (cur == null || prev == null) return null;
  if (pts) {
    const d = cur - prev;
    if (Math.abs(d) < 0.05) return 'no change';
    return `${d > 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(1)} pts`;
  }
  if (prev === 0) return null;
  const pct = Math.round(((cur - prev) / prev) * 100);
  if (pct === 0) return 'no change';
  return `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%`;
}

const hasData = (recap) =>
  recap.systemwide.reliabilityPct != null && recap.systemwide.scheduled > 0;

function topBy(recap, field) {
  const rows = recap.lines.filter((r) => r.scheduled > 0 && r[field] > 0);
  return rows.length ? rows.reduce((a, b) => (b[field] > a[field] ? b : a)) : null;
}

// Root of the recap thread: headline numbers vs the prior window + worst lines.
function buildSummaryText({ recap, prior, window, windowLabel }) {
  const head = `🚆 Metra, ${window === 'month' ? 'month' : 'week'} in review: ${windowLabel}`;
  if (!hasData(recap)) return `${head}\n\nNo Metra schedule data for this window.`;
  const s = recap.systemwide;
  const p = prior && hasData(prior) ? prior.systemwide : null;
  const vs = window === 'month' ? 'vs prior month' : 'vs prior week';
  const stats = (withVs) => {
    const line = (base, d) => (d ? `${base} (${withVs ? `${d} ${vs}` : d})` : base);
    return [
      line(
        `${pct(s.reliabilityPct)} of trips on time`,
        formatDelta(s.reliabilityPct, p?.reliabilityPct, { pts: true }),
      ),
      line(`${n(s.cancelled)} trips cancelled`, formatDelta(s.cancelled, p?.cancelled)),
      line(`${n(s.delayed)} trips 15+ min late`, formatDelta(s.delayed, p?.delayed)),
    ];
  };
  const least = chartEntries(recap)[0];
  const mostCx = topBy(recap, 'cancelled');
  const mostLate = topBy(recap, 'delayed');
  const callouts = [
    least && least.reliabilityPct < 100
      ? `Least on time: ${lineName(least.line)} (${pct(least.reliabilityPct)})`
      : null,
    mostCx ? `Most cancelled: ${lineName(mostCx.line)} (${mostCx.cancelled})` : null,
    mostLate ? `Most late: ${lineName(mostLate.line)} (${mostLate.delayed})` : null,
  ].filter(Boolean);
  const compose = (withVs, withCallouts) =>
    [
      head,
      '',
      ...stats(withVs),
      ...(withCallouts && callouts.length ? ['', ...callouts] : []),
      '',
      'Details by line in the thread 🧵',
    ].join('\n');
  return firstThatFits([compose(true, true), compose(false, true), compose(false, false)]);
}

function buildSummaryAlt({ recap, windowLabel }) {
  if (!hasData(recap)) return `Scorecard with no data: no Metra schedule for ${windowLabel}.`;
  const s = recap.systemwide;
  const rows = chartEntries(recap)
    .map(
      (r) =>
        `${lineName(r.line)}: ${r.reliabilityPct}% on time, ${r.cancelled} cancelled, ${r.delayed} late`,
    )
    .join('; ');
  return `Metra scorecard for ${windowLabel}: ${s.reliabilityPct}% of ${n(s.scheduled)} scheduled trips on time, ${n(s.cancelled)} cancelled, ${n(s.delayed)} ran 15+ minutes late. Table of every line, least on time first: ${rows}.`;
}

// Reply: the per-line on-time chart.
function buildPostText({ recap, windowLabel }) {
  const lines = [`📊 Metra on time by line, ${windowLabel}`];
  if (!hasData(recap)) {
    lines.push('', 'No Metra schedule data for this window.');
    return lines.join('\n');
  }
  const worst = chartEntries(recap)
    .filter((r) => r.reliabilityPct < 100)
    .slice(0, 3);
  if (worst.length > 0) {
    lines.push(
      '',
      'Least reliable:',
      ...worst.map((r) => `· ${lineName(r.line)} ${pct(r.reliabilityPct)}`),
    );
  } else {
    lines.push('', 'Every line ran on time.');
  }
  lines.push(
    '',
    `On time = within 15 min, not cancelled. ${n(recap.systemwide.scheduled)} scheduled trips.`,
  );
  return lines.join('\n');
}

function buildAltText({ recap, windowLabel }) {
  const { systemwide } = recap;
  if (!hasData(recap)) {
    return `Chart with no data — no Metra schedule was available for ${windowLabel}.`;
  }
  const top = chartEntries(recap)
    .slice(0, 3)
    .map((r) => `${lineName(r.line)} ${r.reliabilityPct}%`)
    .join(', ');
  return `Horizontal bar chart of Metra on-time reliability by line for ${windowLabel}: ${systemwide.reliabilityPct}% systemwide across ${pluralize(systemwide.scheduled, 'scheduled trip', 'scheduled trips')}. A trip counts as on-time if it ran within 15 minutes and was not cancelled. Least reliable: ${top}.`;
}

// Reply: how late the late trains were. delayMin is the lateness when the trip
// was first flagged, so it's a floor ("at least"), not the peak.
function buildDelaysReplyText({ recap, windowLabel }) {
  const head = `⏱ Metra trains 15+ min late, ${windowLabel}`;
  const { systemwide } = recap;
  if (!systemwide.delayed) return `${head}\n\nNone recorded.`;
  // Same lines the systemwide count folds in, so the bands add up to it.
  const scheduled = new Set(recap.lines.filter((r) => r.scheduled > 0).map((r) => r.line));
  const delays = recap.delays.filter((d) => scheduled.has(d.line));
  const band = (lo, hi) => delays.filter((d) => d.delayMin >= lo && d.delayMin < hi).length;
  const bands = [
    ['15–29 min', band(0, 30)],
    ['30–59 min', band(30, 60)],
    ['60+ min', band(60, Infinity)],
  ]
    .filter(([, c]) => c > 0)
    .map(([l, c]) => `${l}: ${n(c)}`)
    .join(' · ');
  const worst = (k) =>
    delays.slice(0, k).map((d) => {
      const day = d.depTs ? `${DAY_FMT.format(new Date(d.depTs))} ` : '';
      const trip = [d.depLabel, d.headsign && `to ${d.headsign}`].filter(Boolean).join(' ');
      return `· ${d.delayMin}+ min — ${day}${trip || 'train'} (${lineName(d.line)})`;
    });
  const compose = (k) =>
    [
      head,
      '',
      `${pluralize(systemwide.delayed, 'trip', 'trips')} ran late.`,
      bands,
      ...(k ? ['', 'Most late:', ...worst(k)] : []),
    ].join('\n');
  return firstThatFits([compose(3), compose(2), compose(1), compose(0)]);
}

// Reply: cancellations, confirmed (Metra said so) vs inferred (scheduled but
// never seen in the feed — unconfirmed).
function buildCancellationsReplyText({ recap, windowLabel }) {
  const head = `🚫 Metra cancellations, ${windowLabel}`;
  const s = recap.systemwide;
  if (!s.cancelled) return `${head}\n\nNone recorded.`;
  const confirmed = s.cancelled - s.inferred;
  const rate = s.scheduled > 0 ? ((s.cancelled / s.scheduled) * 100).toFixed(1) : null;
  const byLine = recap.lines
    .filter((r) => r.cancelled > 0)
    .sort((a, b) => b.cancelled - a.cancelled || a.line.localeCompare(b.line));
  const compose = (k, long) =>
    [
      head,
      '',
      `${pluralize(s.cancelled, 'trip', 'trips')}${rate ? ` (${rate}% of scheduled)` : ''}:`,
      `· ${n(confirmed)} cancelled by Metra`,
      `· ${n(s.inferred)} scheduled but not seen (unconfirmed)`,
      '',
      'By line:',
      ...byLine.slice(0, k).map((r) => `${long ? lineName(r.line) : r.line} ${r.cancelled}`),
    ].join('\n');
  return firstThatFits([compose(6, true), compose(5, true), compose(5, false), compose(3, false)]);
}

module.exports = {
  buildRecap,
  chartEntries,
  buildPostText,
  buildAltText,
  buildSummaryText,
  buildSummaryAlt,
  buildDelaysReplyText,
  buildCancellationsReplyText,
  formatDelta,
  worstDelayLabel,
};
