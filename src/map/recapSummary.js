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

function routeChip(kind, x, cy, row, { lineColors, formatRoute }) {
  if (kind === 'train') {
    return [
      `<circle cx="${x + 12}" cy="${cy}" r="12" fill="#${lineColors[row.route] || 'fff'}" stroke="#fff" stroke-opacity="0.35" stroke-width="1.5"/>`,
      txt(x + 38, cy + 10, formatRoute(row.route), { size: 28, weight: 700 }),
    ].join('');
  }
  const w = Math.max(SHIELD_W, 16 + row.route.length * 14);
  return [
    `<rect x="${x}" y="${cy - 18}" width="${w}" height="36" rx="6" fill="#fff"/>`,
    txt(x + w / 2, cy + 8, row.route, { size: 22, weight: 800, fill: BG, anchor: 'middle' }),
  ].join('');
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
  const title = `CTA ${kind === 'bus' ? 'buses' : 'trains'} · ${window === 'month' ? 'month' : 'week'} in review`;

  const tiles = [
    [
      'Bunches',
      cur.bunches.toLocaleString('en-US'),
      withVs(formatDelta(cur.bunches, prior.bunches)),
    ],
    ['Headway gaps', cur.gaps.toLocaleString('en-US'), withVs(formatDelta(cur.gaps, prior.gaps))],
    [
      'Trips cancelled',
      cur.cancelRate == null ? '—' : formatPct(cur.cancelRate),
      cur.cancelRate == null
        ? 'No fully tracked days'
        : withVs(formatDelta(cur.cancelRate, prior.cancelRate, { rate: true })),
    ],
  ];
  const gap = 24;
  const tileW = (SIZE - PAD * 2 - gap * 2) / 3;

  const metrics = [
    { key: 'bunches', label: 'Bunches', fmt: (v) => String(v) },
    { key: 'gaps', label: 'Gaps', fmt: (v) => String(v) },
    { key: 'cancelRate', label: 'Cancelled', fmt: (v) => (v == null ? '—' : formatPct(v)) },
  ].filter((m) => m.key !== 'cancelRate' || cur.cancelRate != null);
  const colX0 = PAD + NAME_W;
  const colW = (SIZE - PAD - colX0) / metrics.length;
  const headerY = TABLE_TOP + 20;
  const rowsTop = headerY + 24;
  const rowH = Math.min(96, (SIZE - FOOTER_H - rowsTop) / Math.max(1, rows.length));

  const parts = [
    txt(PAD, 78, title, { size: 48, weight: 700 }),
    txt(PAD, 122, windowLabel, { size: 26, fill: SUBTEXT }),
    ...tiles.map(([l, v, d], i) => tile(PAD + i * (tileW + gap), tileW, l, v, d)),
    txt(PAD, headerY, kind === 'bus' ? 'MOST BUNCHES + GAPS' : 'LINE', {
      size: 18,
      weight: 700,
      fill: SUBTEXT,
      spacing: 1.5,
    }),
    ...metrics.map((m, i) =>
      txt(colX0 + i * colW, headerY, m.label.toUpperCase(), {
        size: 18,
        weight: 700,
        fill: SUBTEXT,
        spacing: 1.5,
      }),
    ),
  ];

  const maxOf = Object.fromEntries(
    metrics.map((m) => [m.key, Math.max(...rows.map((r) => r[m.key] || 0))]),
  );
  const tableBottom = rowsTop + rows.length * rowH;
  for (let j = 1; j < metrics.length; j++) {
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
    );
    parts.push(routeChip(kind, PAD, cy, r, { lineColors, formatRoute }));
    if (kind === 'bus' && routeName) {
      const shieldW = Math.max(SHIELD_W, 16 + r.route.length * 14);
      const name = await fitText(routeName(r.route), NAME_W - shieldW - 34, 26, 20);
      parts.push(txt(PAD + shieldW + 14, cy + 9, name.text, { size: name.size, weight: 700 }));
    }
    metrics.forEach((m, j) => {
      const v = r[m.key];
      const x = colX0 + j * colW;
      const label = m.fmt(v);
      parts.push(txt(x, cy + 10, label, { size: 28, weight: 700, fill: v ? TEXT : SUBTEXT }));
      if (v && maxOf[m.key] > 0) {
        const barMax = colW - 96 - COL_GUTTER;
        const w = Math.max(4, (v / maxOf[m.key]) * barMax);
        parts.push(
          `<rect x="${x + 96}" y="${cy - 5}" width="${w.toFixed(1)}" height="10" rx="4" fill="${BAR}" fill-opacity="0.8"/>`,
        );
      }
    });
  }
  parts.push(
    txt(
      PAD,
      SIZE - 32,
      'Bunches and gaps: only what the bot observed. Cancellations: CTA’s realtime feed.',
      {
        size: 19,
        fill: SUBTEXT,
      },
    ),
  );

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}">
    <rect width="${SIZE}" height="${SIZE}" fill="${BG}"/>
    ${parts.join('\n')}
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 90 }).toBuffer();
}

module.exports = { renderRecapSummary };
