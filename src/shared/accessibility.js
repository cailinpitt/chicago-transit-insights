const trainStations = require('../train/data/trainStations.json');
const metraStations = require('../metra/data/metraStations.json');
const { isSignificantAlert } = require('./ctaAlerts');
const { isSignificantMetraAlert, alertRelevance } = require('../metra/metraAlerts');

const ACCESS_PATTERNS = [
  /\b(?:elevator|escalator)\b/i,
  /\b(?:ada|accessib(?:le|ility)?)\b.{0,80}\b(?:out(?:\s+of\s+service)?|unavailable|closed|closure|issue|problem|not\s+available|not\s+working)\b/i,
  /\b(?:out(?:\s+of\s+service)?|unavailable|closed|closure|issue|problem|not\s+available|not\s+working)\b.{0,80}\b(?:ada|accessib(?:le|ility)?)\b/i,
  /\bentrance\b.{0,80}\b(?:closed|closure|unavailable|out\s+of\s+service)\b/i,
];

function slugifyStation(name) {
  if (!name) return null;
  const slug = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || null;
}

function displayCtaStationName(name) {
  return String(name || '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .trim();
}

function textForCtaAlert(alert) {
  return [alert?.headline, alert?.shortDescription, alert?.fullDescription]
    .filter(Boolean)
    .join(' ');
}

function textForMetraAlert(alert) {
  return [alert?.header, alert?.description].filter(Boolean).join(' ');
}

function classifyUnit(text) {
  if (/\belevator\b/i.test(text || '')) return 'elevator';
  if (/\bescalator\b/i.test(text || '')) return 'escalator';
  if (/\bentrance\b/i.test(text || '')) return 'entrance';
  return 'other';
}

function hasAccessibilityText(text) {
  return ACCESS_PATTERNS.some((re) => re.test(text || ''));
}

function ctaStationCandidates(stations = trainStations) {
  return stations.map((s) => ({
    name: displayCtaStationName(s.name),
    rawName: s.name,
    slug: slugifyStation(s.name),
    lines: s.lines || [],
    key: ctaNameKey(displayCtaStationName(s.name)),
  }));
}

function metraStationCandidates(stations = metraStations) {
  const byName = new Map();
  for (const [line, list] of Object.entries(stations)) {
    for (const s of list || []) {
      if (!s.name) continue;
      const rec = byName.get(s.name) || {
        name: s.name,
        rawName: s.name,
        slug: slugifyStation(s.name),
        lines: [],
        aliases: metraAliases(s.name),
      };
      if (!rec.lines.includes(line.toLowerCase())) rec.lines.push(line.toLowerCase());
      byName.set(s.name, rec);
    }
  }
  return [...byName.values()];
}

// --- CTA station resolution ------------------------------------------------
// The station an alert is ABOUT is the one the headline names ("Elevator at
// Damen …"). The description routinely names other stations (terminals in
// "Kimball-bound", alternates riders should use), so it only supplies the line
// that separates same-named stations.

function ctaNameKey(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/\./g, '')
    .replace(/\s*([-/])\s*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// Spellings CTA uses in headlines → roster name key.
const CTA_ALIASES = {
  '95th': '95th/dan ryan',
  conservatory: 'conservatory-central park drive',
  'h w library': 'harold washington library-state/van buren',
  'hw library': 'harold washington library-state/van buren',
  'ashland/lake': 'ashland',
  '63rd ashland': 'ashland/63rd',
  '35/archer': '35th/archer',
  '35th-bronzville': '35th-bronzeville-iit',
  '35th-bronzeville': '35th-bronzeville-iit',
  '203 n lasalle': 'clark/lake',
  cermak: 'cermak-mccormick place',
  'imd-ogden': 'illinois medical district',
  'quincy/wells': 'quincy',
  cumerland: 'cumberland',
  'jefferson park': 'jefferson park transit center',
  harlem: ['harlem', 'harlem/lake'],
};

const CTA_LINE_CODES = {
  red: 'red',
  blue: 'blue',
  brown: 'brn',
  green: 'g',
  orange: 'org',
  pink: 'pink',
  purple: 'p',
  yellow: 'y',
};
const COLOR = '(?:red|blue|brown|green|orange|pink|purple|yellow)';
const CTA_LINE_PHRASE = new RegExp(
  `\\b((?:${COLOR}(?:\\s*[,/&]\\s*|\\s+and\\s+))*${COLOR})\\s+(?:lines?|ln)\\b`,
  'gi',
);

// Each "Green, Pink Lines"-style mention, in order, as a list of line codes.
function ctaLineMentions(text) {
  return [...String(text || '').matchAll(CTA_LINE_PHRASE)].map((m) =>
    m[1].match(new RegExp(COLOR, 'gi')).map((c) => CTA_LINE_CODES[c.toLowerCase()]),
  );
}

function ctaElevatorPhrase(headline) {
  const m =
    /\b(?:elevators?|escalators?)\s+(?:at\s+)+(.+?)(?=\s+is\b|\s*temporarily|\s+out[- ]of|\s+back\s+in|$)/i.exec(
      headline || '',
    );
  return m ? m[1].replace(/\s*\([^)]*\)/g, '').trim() : null;
}

// Roster stations named in `text`, earliest mention first (longest on a tie).
// "63rd-bound" is a direction, and "State/Lake" is not "Lake".
function ctaStationsIn(text, candidates) {
  const hay = ctaNameKey(text);
  const hits = [];
  for (const s of candidates) {
    const escaped = s.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`(?<![\\w/-])${escaped}(?![\\w/]|-)`).exec(hay);
    if (m) hits.push({ s, at: m.index });
  }
  hits.sort((a, b) => a.at - b.at || b.s.key.length - a.s.key.length);
  return hits.map((h) => h.s);
}

// Narrow same-named stations by line, then by branch.
function pickCtaStation(matches, { headline, description, routeLines }) {
  const mentions = [
    ...ctaLineMentions(headline),
    ...ctaLineMentions(description),
    routeLines || [],
  ];
  const hint = mentions.find((lines) =>
    matches.some((s) => s.lines.some((l) => lines.includes(l))),
  );
  let narrowed = hint ? matches.filter((s) => s.lines.some((l) => hint.includes(l))) : matches;
  if (narrowed.length > 1) {
    const text = `${headline} ${description}`.replace(/’/g, "'");
    const branch = ["O'Hare", 'Forest Park'].filter((b) =>
      new RegExp(`${b}(?:\\s+Blue\\s+Line)?\\s*(?:branch|blue|\\))`, 'i').test(text),
    );
    if (branch.length === 1) {
      const byBranch = narrowed.filter((s) => s.rawName.includes(branch[0]));
      if (byBranch.length) narrowed = byBranch;
    }
  }
  const station = narrowed.length === 1 ? narrowed[0] : null;
  return {
    stationName: station?.name ?? matches[0].name,
    stationSlug: station?.slug ?? null,
    stationLines: station?.lines ?? hint ?? [],
  };
}

function resolveCtaStation(alert, candidates) {
  const { headline } = alert;
  const phrase = ctaElevatorPhrase(headline);
  let matches = [];
  if (phrase) {
    const key = ctaNameKey(phrase);
    const keys = [].concat(CTA_ALIASES[key] ?? key);
    matches = candidates.filter((s) => keys.includes(s.key));
  } else {
    const inHeadline = ctaStationsIn(headline, candidates);
    const named = /^(\S+?)\s+(?:elevated\s+)?station\b/i.exec(headline || '')?.[1];
    const found = inHeadline.length
      ? inHeadline
      : named
        ? []
        : ctaStationsIn(alert.description, candidates);
    if (found.length) matches = candidates.filter((s) => s.key === found[0].key);
    else if (named) return { stationName: named, stationSlug: null, stationLines: [] };
  }
  if (matches.length) return pickCtaStation(matches, alert);
  return {
    stationName: phrase || parseRawStationName(headline),
    stationSlug: null,
    stationLines: [],
  };
}

// --- Metra station resolution ----------------------------------------------

function metraKey(text) {
  return String(text || '')
    .replace(/(\d(?:st|nd|rd|th))(?=[A-Z])/g, '$1 ')
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/\bstreet\b/g, 'st')
    .replace(/\bavenue\b/g, 'ave')
    .replace(/\bvanburen\b/g, 'van buren')
    .replace(/[/-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Names Metra uses that the roster spelling doesn't cover.
const METRA_EXTRA_ALIASES = {
  'Millennium Station': ['south water'],
  'Van Buren St.': ['van buren'],
  'Museum Campus/11th St.': ['museum campus'],
  '51st/53rd St. (Hyde Park)': ['51st', '53rd'],
  'McCormick Place': ['mccormick'],
  'Chicago OTC': ['ogilvie transportation center', 'ogilvie'],
  'Chicago Union Station': ['union station'],
  '115th St. - Morgan Park': ['morgan park'],
};

function metraAliases(name) {
  const paren = /\(([^)]*)\)/.exec(name)?.[1];
  const bare = name.replace(/\s*\([^)]*\)/, '');
  const aliases = [name, bare, ...(METRA_EXTRA_ALIASES[name] || [])];
  // "Washington St (Grayslake)" names a town with its own station.
  if (paren && paren !== 'Grayslake') aliases.push(paren);
  return [...new Set(aliases.map(metraKey))];
}

const METRA_PREFIXES = [
  [/^(?:MED|ME|Metra Electric)/i, 'me'],
  [/^BNSF/i, 'bnsf'],
  [/^(?:UPNW|UP-NW)/i, 'up-nw'],
  [/^(?:UPN|UP-N)/i, 'up-n'],
  [/^(?:UPW|UP-W)/i, 'up-w'],
  [/^(?:MDN|MD-N)/i, 'md-n'],
  [/^(?:MDW|MD-W)/i, 'md-w'],
  [/^(?:HC|Heritage Corridor)/i, 'hc'],
  [/^SWS/i, 'sws'],
  [/^NCS/i, 'ncs'],
  [/^(?:RID|RI|Rock Island)\b/i, 'ri'],
];

function metraStationIn(text, candidates, lines, order) {
  const hay = metraKey(text);
  const hits = [];
  for (const s of candidates) {
    for (const alias of s.aliases) {
      const m = new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).exec(hay);
      if (m) hits.push({ s, at: m.index, length: alias.length });
    }
  }
  const onLine = hits.filter((h) => h.s.lines.some((l) => lines.includes(l)));
  const pool = onLine.length ? onLine : hits;
  pool.sort(order);
  return pool[0]?.s ?? null;
}

function resolveMetraStation({ headline, description, routeLines }, candidates) {
  const prefix = METRA_PREFIXES.find(([re]) => re.test(headline || ''))?.[1];
  const lines = routeLines?.length ? routeLines : prefix ? [prefix] : [];
  // Sentences telling riders where else to go name the wrong station. Some
  // headlines carry that sentence too.
  const own = (text) =>
    String(text || '')
      .split(/(?<=[.!?])\s+(?=[A-Z])/)
      .filter((t) => !/\b(?:use|alternate|alternative|instead|nearby)\b/i.test(t))
      .join(' ');
  const station =
    metraStationIn(
      own(headline),
      candidates,
      lines,
      (a, b) => b.length - a.length || a.at - b.at,
    ) ||
    metraStationIn(
      own(description),
      candidates,
      lines,
      (a, b) => a.at - b.at || b.length - a.length,
    );
  return {
    stationName: station?.name ?? null,
    stationSlug: station?.slug ?? null,
    stationLines: station?.lines ?? [],
  };
}

function parseRawStationName(text) {
  const patterns = [
    /\bat\s+([A-Za-z0-9][A-Za-z0-9./&' -]+?)(?:\s+station)?(?:\s+is\b|\s+will\b|\s+has\b|\s+for\b|[.,;]|$)/i,
    /\b(?:elevator|escalator|entrance)\s+(?:at|near)\s+([A-Za-z0-9][A-Za-z0-9./&' -]+?)(?:\s+station)?(?:\s+is\b|\s+will\b|\s+has\b|\s+for\b|[.,;]|$)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text || '');
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

function parseUnitLabel(text) {
  const unit = /\b(elevator|escalator|entrance)\b/i.exec(text || '');
  if (!unit) return null;
  const after = text.slice(unit.index + unit[0].length);
  const m =
    /^\s+(.+?)(?:\s+(?:at|near)\s+[A-Z0-9][A-Za-z0-9./&' -]+(?:\s+station)?\b|\s+is\b|\s+will\b|\s+has\b|[.;]|$)/i.exec(
      after,
    );
  if (!m?.[1]) return null;
  const label = m[1].replace(/\s+/g, ' ').trim();
  return label || null;
}

// `alert`: { headline, description, routeLines }. `description` is the alert's
// own body text; `routeLines` the lines the feed says it applies to.
function parseStationAndUnit(agency, alert, candidates) {
  const station =
    agency === 'metra'
      ? resolveMetraStation(alert, candidates)
      : resolveCtaStation(alert, candidates);
  const text = [alert.headline, alert.description].filter(Boolean).join(' ');
  return { ...station, unitLabel: parseUnitLabel(text) };
}

function isCtaAccessibilityAlert(alert) {
  if (!alert || isSignificantAlert(alert)) return false;
  if (alert.impact === 'Elevator Status') return true;
  if (/\bschedules?\b/i.test(alert.headline || '')) return false;
  return hasAccessibilityText(textForCtaAlert(alert));
}

function isMetraAccessibilityAlert(alert) {
  if (!alert || isSignificantMetraAlert(alert)) return false;
  if (alert.effect === 'ACCESSIBILITY_ISSUE') return true;
  return hasAccessibilityText(textForMetraAlert(alert));
}

function ctaRouteLines(alert) {
  return alert.trainLines || [];
}

function metraRouteLines(alert) {
  return alertRelevance(alert).lines.map((line) => line.toLowerCase());
}

function toCtaOutageRows(alerts, now = Date.now(), stations = trainStations) {
  const candidates = ctaStationCandidates(stations);
  return (alerts || []).filter(isCtaAccessibilityAlert).map((alert) => {
    const text = textForCtaAlert(alert);
    const descriptionText = [alert.shortDescription, alert.fullDescription]
      .filter(Boolean)
      .join(' ');
    const parsed = parseStationAndUnit(
      'cta',
      { headline: alert.headline, description: descriptionText, routeLines: ctaRouteLines(alert) },
      candidates,
    );
    const lines = parsed.stationLines.length ? parsed.stationLines : ctaRouteLines(alert);
    return {
      sourceId: `cta-${alert.id}`,
      agency: 'cta',
      stationName: parsed.stationName,
      stationSlug: parsed.stationSlug,
      lines,
      unitType: classifyUnit(text),
      unitLabel: parseUnitLabel(descriptionText) || parsed.unitLabel,
      headline: alert.headline || null,
      description: alert.shortDescription || alert.fullDescription || null,
      sourceUrl: alert.url || null,
      firstSeenTs: now,
    };
  });
}

function toMetraOutageRows(alerts, now = Date.now(), stations = metraStations) {
  const candidates = metraStationCandidates(stations);
  return (alerts || []).filter(isMetraAccessibilityAlert).map((alert) => {
    const text = textForMetraAlert(alert);
    const parsed = parseStationAndUnit(
      'metra',
      {
        headline: alert.header,
        description: alert.description,
        routeLines: metraRouteLines(alert),
      },
      candidates,
    );
    const lines = parsed.stationLines.length ? parsed.stationLines : metraRouteLines(alert);
    return {
      sourceId: `metra-${alert.id}`,
      agency: 'metra',
      stationName: parsed.stationName,
      stationSlug: parsed.stationSlug,
      lines,
      unitType: classifyUnit(text),
      unitLabel: parseUnitLabel(alert.description) || parsed.unitLabel,
      headline: alert.header || null,
      description: alert.description || null,
      sourceUrl: alert.url || null,
      firstSeenTs: now,
    };
  });
}

module.exports = {
  ACCESS_PATTERNS,
  classifyUnit,
  ctaStationCandidates,
  metraStationCandidates,
  isCtaAccessibilityAlert,
  isMetraAccessibilityAlert,
  parseStationAndUnit,
  parseUnitLabel,
  slugifyStation,
  toCtaOutageRows,
  toMetraOutageRows,
};
