// Weekly/monthly recap thread, shared by bin/{bus,train}/recap.js:
//   root     — summary scorecard (src/shared/recapSummary.js)
//   reply 1  — where vehicles bunched (map)
//   reply 2  — headway gaps by line/route (bar chart)
//   reply 3  — CTA-cancelled trips (text)

const {
  loadTrainHeatmap,
  loadBusHeatmap,
  loadBusRouteLeaderboard,
  loadGapLeaderboard,
  rangeForWindow,
} = require('./recap');
const { loadRecapSummary, buildSummaryText, buildSummaryAlt } = require('./recapSummary');
const {
  buildBunchingReplyText,
  buildBunchingReplyAlt,
  buildGapReplyText,
  buildGapReplyAlt,
} = require('./recapPost');
const { buildCancellationReplyText } = require('./cancellationRecap');
const { normalizeTrainLine } = require('./observationDescribe');
const { renderHeatmap, renderGapChart, renderRecapSummary } = require('../map');
const { LINE_COLORS, LINE_NAMES } = require('../train/api');
const { names: BUS_ROUTE_NAMES } = require('../bus/routes');
const trainLines = require('../train/data/trainLines.json');

const RANKED_ROWS = 8;
const BUS_GAP_CHART_CAP = 10;
const LINE_ORDER = ['red', 'blue', 'brn', 'g', 'org', 'p', 'pink', 'y'];

const LINE_NAME_SET = new Set(Object.values(LINE_NAMES));
// Drops trailing " (Red/Brown)" but keeps richer parentheticals like
// "Harlem (Blue - O'Hare Branch)", which would otherwise collide.
function stripLineParens(label) {
  const m = label.match(/^(.+?)\s*\(([^()]+)\)\s*$/);
  if (!m) return label;
  const tokens = m[2].split('/').map((t) => t.trim());
  return tokens.every((t) => LINE_NAME_SET.has(t)) ? m[1] : label;
}

// cancellationRecap keys trains by full line name ('brown'); LINE_NAMES by code.
const LINE_NAME_BY_FULL = Object.fromEntries(
  Object.entries(LINE_NAMES).map(([code, name]) => [normalizeTrainLine(code), name]),
);

const sortLines = (routes) =>
  [...routes].sort((a, b) => LINE_ORDER.indexOf(a) - LINE_ORDER.indexOf(b));

const busRouteName = (r) => BUS_ROUTE_NAMES[r] || `Route ${r}`;

const MODES = {
  train: {
    formatRoute: (r) => LINE_NAMES[r] || r,
    formatCancelRoute: (r) => LINE_NAME_BY_FULL[r] || r,
    lineOrder: LINE_ORDER,
    bunching(since, until) {
      const points = loadTrainHeatmap(since, until);
      const ranked = points.slice(0, RANKED_ROWS).map((p, i) => {
        const lines = sortLines(p.routes);
        return {
          badge: String(i + 1),
          label: stripLineParens(p.label),
          count: p.count,
          lat: p.lat,
          lon: p.lon,
          lineText: lines.map((r) => LINE_NAMES[r] || r).join(', '),
          detail: lines.map((r) => ({ text: LINE_NAMES[r] || r, color: `#${LINE_COLORS[r]}` })),
        };
      });
      return {
        points,
        ranked,
        total: points.reduce((s, p) => s + p.count, 0),
        placeCount: points.length,
        placeNoun: ['station', 'stations'],
        top: ranked.map((r) => ({ label: r.label, count: r.count, detail: r.lineText })),
      };
    },
    gapEntries(since, until) {
      const counts = new Map(
        loadGapLeaderboard('train', since, until).map((e) => [e.route, e.count]),
      );
      // Every line, so the chart shows the whole system rather than just offenders.
      return LINE_ORDER.map((route) => ({ route, count: counts.get(route) || 0 })).sort(
        (a, b) => b.count - a.count,
      );
    },
  },
  bus: {
    formatRoute: (r) => `#${r} ${busRouteName(r)}`,
    formatCancelRoute: (r) => `Route ${r}`,
    lineOrder: null,
    bunching(since, until) {
      const points = loadBusHeatmap(since, until);
      const routes = loadBusRouteLeaderboard(since, until);
      const ranked = routes.slice(0, RANKED_ROWS).map((r) => ({
        badge: r.route,
        label: busRouteName(r.route),
        count: r.count,
        path: r.path,
        anchor: r.anchor,
        detail: r.anchor ? [{ text: `Most at ${r.anchor.label}` }] : [],
      }));
      return {
        points,
        ranked: ranked.filter((r) => r.anchor),
        total: routes.reduce((s, r) => s + r.count, 0),
        placeCount: routes.length,
        placeNoun: ['route', 'routes'],
        top: ranked.map((r) => ({ label: `#${r.badge} ${r.label}`, count: r.count })),
      };
    },
    gapEntries(since, until) {
      return loadGapLeaderboard('bus', since, until);
    },
  },
};

// Returns the thread's posts in order: [{ name, text, image?, alt? }]. Empty
// when the window has nothing to report.
async function buildRecapThread({ mode, window, now = Date.now() }) {
  const cfg = MODES[mode];
  const { since, until, label: windowLabel } = rangeForWindow(window, now);

  const summary = loadRecapSummary({
    kind: mode,
    window,
    since,
    until,
    now,
    lineOrder: cfg.lineOrder,
  });
  const cancelRecap = summary.cancel;
  if (summary.current.bunches === 0 && summary.current.gaps === 0 && !cancelRecap) return [];

  const posts = [
    {
      name: 'summary',
      text: buildSummaryText({ mode, window, windowLabel, summary, formatRoute: cfg.formatRoute }),
      alt: buildSummaryAlt({ mode, windowLabel, summary, formatRoute: cfg.formatRoute }),
      image: await renderRecapSummary({
        kind: mode,
        window,
        windowLabel,
        summary,
        formatRoute: cfg.formatRoute,
        routeName: busRouteName,
        lineColors: LINE_COLORS,
      }),
    },
  ];

  const b = cfg.bunching(since, until);
  if (b.total > 0) {
    const [sing, plur] = b.placeNoun;
    const more = b.placeCount - b.ranked.length;
    const textArgs = {
      mode,
      window,
      windowLabel,
      total: b.total,
      placeCount: b.placeCount,
      top: b.top,
    };
    posts.push({
      name: 'bunching',
      text: buildBunchingReplyText(textArgs),
      alt: buildBunchingReplyAlt(textArgs),
      image: await renderHeatmap({
        kind: mode,
        points: b.points,
        ranked: b.ranked,
        trainLines: mode === 'train' ? trainLines : null,
        lineColors: LINE_COLORS,
        title: `Where ${mode === 'bus' ? 'buses' : 'trains'} bunched`,
        subtitle: `${windowLabel} · ${b.total.toLocaleString('en-US')} bunches ${mode === 'bus' ? 'on' : 'at'} ${b.placeCount} ${b.placeCount === 1 ? sing : plur}`,
        panelTitle: mode === 'bus' ? 'Most bunched routes' : 'Most bunching',
        footnote: more > 0 ? `+ ${more} more ${more === 1 ? sing : plur}` : null,
      }),
    });
  }

  const gapAll = cfg.gapEntries(since, until);
  const totalGaps = gapAll.reduce((s, e) => s + e.count, 0);
  if (totalGaps > 0) {
    const entries = mode === 'bus' ? gapAll.slice(0, BUS_GAP_CHART_CAP) : gapAll;
    const formatGapRoute = mode === 'bus' ? (r) => `Route ${r}` : cfg.formatRoute;
    const common = { mode, window, windowLabel, entries, totalGaps, formatRoute: formatGapRoute };
    posts.push({
      name: 'gaps',
      text: buildGapReplyText({
        ...common,
        routeCount: gapAll.filter((e) => e.count > 0).length,
      }),
      alt: buildGapReplyAlt(common),
      image: await renderGapChart({
        kind: mode,
        entries,
        window,
        windowLabel,
        totalGaps,
        lineNames: LINE_NAMES,
        lineColors: LINE_COLORS,
        formatRoute: formatGapRoute,
      }),
    });
  }

  if (cancelRecap) {
    posts.push({
      name: 'cancellations',
      text: buildCancellationReplyText({
        mode,
        windowLabel,
        recap: cancelRecap,
        formatRoute: cfg.formatCancelRoute,
      }),
    });
  }
  return posts;
}

// Posts the thread: each reply hangs off the previous post, all under the root.
async function publishThread(agent, posts, { postWithImage, postText }) {
  let root = null;
  let parent = null;
  for (const p of posts) {
    const ref = root
      ? { root: { uri: root.uri, cid: root.cid }, parent: { uri: parent.uri, cid: parent.cid } }
      : undefined;
    const res = p.image
      ? await postWithImage(agent, p.text, p.image, p.alt, ref)
      : await postText(agent, p.text, ref);
    console.log(`${p.name}: ${res.url}`);
    root = root || res;
    parent = res;
  }
}

module.exports = { buildRecapThread, publishThread, stripLineParens };
