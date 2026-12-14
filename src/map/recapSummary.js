const sharp = require('sharp');
const { xmlEscape, fitText } = require('./common');
const { formatDelta, formatPct } = require('../shared/recapSummary');

// Same canvas + palette as gapChart.js and heatmap.js so the thread is one set.
const SIZE = 1200;
const BG = '#1a1a1d';
const TILE = '#26262b';
const RULE = '#2d2d33';
const TEXT = '#f5f5f7';
const SUBTEXT = '#9a9aa2';
const BAR = '#c9c9d1';
const FONT = 'Inter, Helvetica, Arial, sans-serif';

const PAD = 48;
const TILE_TOP = 160;
const TILE_H = 190;
const TABLE_TOP = TILE_TOP + TILE_H + 56;
const FOOTER_H = 70;
const NAME_W = 330;
const SHIELD_W = 60;
const COL_GUTTER = 56;

const txt = (
  x,
  y,
  s,
  { size = 20, weight = 500, fill = TEXT, anchor = 'start', spacing = 0 } = {},
) =>
  `<text x="${x}" y="${y}" fill="${fill}" text-anchor="${anchor}" font-family="${FONT}" font-size="${size}" font-weight="${weight}"${spacing ? ` letter-spacing="${spacing}"` : ''}>${xmlEscape(String(s))}</text>`;

function tile(x, w, label, value, delta) {
  return [
    `<rect x="${x}" y="${TILE_TOP}" width="${w}" height="${TILE_H}" rx="14" fill="${TILE}"/>`,
    txt(x + 28, TILE_TOP + 46, label.toUpperCase(), {
      size: 18,
      weight: 700,
      fill: SUBTEXT,
      spacing: 1.5,
    }),
    txt(x + 28, TILE_TOP + 124, value, { size: 68, weight: 800 }),
    delta ? txt(x + 28, TILE_TOP + 164, delta, { size: 22, fill: SUBTEXT }) : '',
  ].join('');
}

// Line chip: brand-color dot + name (CTA L, Metra).
async function lineChip(x, cy, color, name, maxW, size = 28) {
  const fit = await fitText(name, maxW - 38, size, 18);
  return [
    `<circle cx="${x + 12}" cy="${cy}" r="12" fill="#${color || 'fff'}" stroke="#fff" stroke-opacity="0.35" stroke-width="1.5"/>`,
    txt(x + 38, cy + fit.size * 0.36, fit.text, { size: fit.size, weight: 700 }),
  ].join('');
}

// Bus chip: white route shield + route name.
async function busChip(x, cy, route, name, maxW) {
  const w = Math.max(SHIELD_W, 16 + route.length * 14);
  const fit = await fitText(name, maxW - w - 34, 26, 20);
  return [
    `<rect x="${x}" y="${cy - 18}" width="${w}" height="36" rx="6" fill="#fff"/>`,
    txt(x + w / 2, cy + 8, route, { size: 22, weight: 800, fill: BG, anchor: 'middle' }),
    txt(x + w + 14, cy + 9, fit.text, { size: fit.size, weight: 700 }),
  ].join('');
}

/**
 * Generic recap scorecard: three headline tiles over a per-line/route table.
 * tiles:   [{ label, value, note? }]
 * columns: [{ label, value: (row) => number|null, format: (v) => string, bar?, barOffset? }]
 * rowLabel: async (x, cy, row, maxW) => svg
 */
async function renderScorecard({
  title,
  subtitle,
  tiles,
  firstColLabel,
  columns,
  rows,
  rowLabel,
  footer,
  nameW = NAME_W,
}) {
  const gap = 24;
  const tileW = (SIZE - PAD * 2 - gap * (tiles.length - 1)) / tiles.length;
  const colX0 = PAD + nameW;
  const colW = (SIZE - PAD - colX0) / columns.length;
  const headerY = TABLE_TOP + 20;
  const rowsTop = headerY + 24;
  const rowH = Math.min(96, (SIZE - FOOTER_H - rowsTop) / Math.max(1, rows.length));
  const valueSize = Math.min(28, Math.round(rowH * 0.42));
  const header = (x, label) =>
    txt(x, headerY, label.toUpperCase(), { size: 18, weight: 700, fill: SUBTEXT, spacing: 1.5 });

  const parts = [
    txt(PAD, 78, title, { size: 48, weight: 700 }),
    txt(PAD, 122, subtitle, { size: 26, fill: SUBTEXT }),
    ...tiles.map((t, i) => tile(PAD + i * (tileW + gap), tileW, t.label, t.value, t.note)),
    header(PAD, firstColLabel),
    ...columns.map((c, i) => header(colX0 + i * colW, c.label)),
  ];

  const maxOf = columns.map((c) => Math.max(0, ...rows.map((r) => c.value(r) || 0)));
  const tableBottom = rowsTop + rows.length * rowH;
  for (let j = 1; j < columns.length; j++) {
    const x = colX0 + j * colW - COL_GUTTER / 2;
    parts.push(
      `<line x1="${x}" y1="${headerY - 22}" x2="${x}" y2="${tableBottom - 12}" stroke="${RULE}" stroke-width="2"/>`,
    );
  }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const top = rowsTop + i * rowH;
    const cy = top + rowH / 2;
    parts.push(
      `<line x1="${PAD}" y1="${top}" x2="${SIZE - PAD}" y2="${top}" stroke="${RULE}" stroke-width="2"/>`,
      await rowLabel(PAD, cy, r, nameW - 20),
    );
    columns.forEach((c, j) => {
      const v = c.value(r);
      const x = colX0 + j * colW;
      parts.push(
        txt(x, cy + valueSize * 0.36, c.format(v), {
          size: valueSize,
          weight: 700,
          fill: v ? TEXT : SUBTEXT,
        }),
      );
      if (c.bar && v && maxOf[j] > 0) {
        const offset = c.barOffset ?? 110;
        const barMax = colW - offset - COL_GUTTER;
        const w = Math.max(4, (v / maxOf[j]) * barMax);
        parts.push(
          `<rect x="${x + offset}" y="${cy - 5}" width="${w.toFixed(1)}" height="10" rx="4" fill="${BAR}" fill-opacity="0.8"/>`,
        );
      }
    });
  }
  parts.push(txt(PAD, SIZE - 32, footer, { size: 19, fill: SUBTEXT }));

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">
    <rect width="${SIZE}" height="${SIZE}" fill="${BG}"/>
    ${parts.join('\n')}
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 90 }).toBuffer();
}

async function renderRecapSummary({
  kind,
  window,
  windowLabel,
  summary,
  formatRoute,
  routeName = null,
  lineColors = {},
}) {
  const { current: cur, prior, rows } = summary;
  const vs = window === 'month' ? 'vs prior month' : 'vs prior week';
  const withVs = (d) => (d ? `${d} ${vs}` : null);
  const count = (v) => String(v ?? 0);

  return renderScorecard({
    title: `CTA ${kind === 'bus' ? 'buses' : 'trains'} · ${window === 'month' ? 'month' : 'week'} in review`,
    subtitle: windowLabel,
    tiles: [
      {
        label: 'Bunches',
        value: cur.bunches.toLocaleString('en-US'),
        note: withVs(formatDelta(cur.bunches, prior.bunches)),
      },
      {
        label: 'Headway gaps',
        value: cur.gaps.toLocaleString('en-US'),
        note: withVs(formatDelta(cur.gaps, prior.gaps)),
      },
      {
        label: 'Trips cancelled',
        value: cur.cancelRate == null ? '—' : formatPct(cur.cancelRate),
        note:
          cur.cancelRate == null
            ? 'No fully tracked days'
            : withVs(formatDelta(cur.cancelRate, prior.cancelRate, { rate: true })),
      },
    ],
    firstColLabel: kind === 'bus' ? 'Most bunches + gaps' : 'Line',
    columns: [
      { label: 'Bunches', value: (r) => r.bunches, format: count, bar: true },
      { label: 'Gaps', value: (r) => r.gaps, format: count, bar: true },
      {
        label: 'Cancelled',
        value: (r) => r.cancelRate,
        format: (v) => (v == null ? '—' : formatPct(v)),
        bar: true,
      },
    ].filter((c) => c.label !== 'Cancelled' || cur.cancelRate != null),
    rows,
    rowLabel: (x, cy, r, maxW) =>
      kind === 'bus'
        ? busChip(x, cy, r.route, routeName ? routeName(r.route) : '', maxW)
        : lineChip(x, cy, lineColors[r.route], formatRoute(r.route), maxW),
    footer: 'Bunches and gaps: only what the bot observed. Cancellations: CTA’s realtime feed.',
  });
}

module.exports = { renderRecapSummary, renderScorecard, lineChip };
