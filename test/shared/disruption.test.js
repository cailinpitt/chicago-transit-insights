const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildPostText,
  buildAltText,
  buildClearPostText,
  buildBusPostText,
  buildBusClearPostText,
  buildBusHeldPostText,
  evidenceLine,
} = require('../../src/shared/disruption');

function observed(overrides = {}) {
  return {
    line: 'blue',
    suspendedSegment: { from: "O'Hare", to: 'Forest Park' },
    alternative: null,
    reason: null,
    source: 'observed',
    detectedAt: 1_700_000_000_000,
    evidence: {
      runLengthMi: 13.7,
      minutesSinceLastTrain: 18,
      lookbackMin: 20,
      coldThresholdMin: 15,
      trainsOutsideRun: 12,
    },
    ...overrides,
  };
}

test('buildPostText for observed disruption includes evidence sentence', () => {
  const text = buildPostText(observed());
  assert.match(text, /Between O'Hare and Forest Park\./);
  assert.match(text, /📡 No trains have moved through this 13\.7-mi stretch in the last 18 min/);
  assert.match(text, /12 trains still moving elsewhere on the line/);
  assert.match(text, /Trains may be holding in stations/);
  assert.match(text, /Inferred from live train positions/);
});

test('observed pulse title says "trains stalled" rather than "suspended"', () => {
  const text = buildPostText(observed());
  assert.match(text, /^🚇⚠️ Blue Line: trains stalled/);
  assert.doesNotMatch(text, /service suspended/);
  assert.doesNotMatch(text, /not seen/);
});

test('cta-alert title keeps the strong "service suspended" framing', () => {
  const text = buildPostText({
    line: 'red',
    suspendedSegment: { from: 'Belmont', to: 'Howard' },
    alternative: null,
    reason: null,
    source: 'cta-alert',
    detectedAt: 1_700_000_000_000,
  });
  assert.match(text, /^🚇⚠️ Red Line service suspended/);
});

test('evidenceLine falls back to lookback minutes when nothing was ever observed', () => {
  const text = evidenceLine({
    runLengthMi: 5.2,
    minutesSinceLastTrain: null,
    lookbackMin: 20,
    trainsOutsideRun: 0,
  });
  assert.match(text, /5\.2-mi stretch in the last 20 min/);
  assert.match(text, /\(0 trains still moving elsewhere on the line\)/);
});

test('evidenceLine uses singular "train still moving" when count is 1', () => {
  const text = evidenceLine({
    runLengthMi: 5.2,
    minutesSinceLastTrain: 17,
    lookbackMin: 20,
    trainsOutsideRun: 1,
  });
  assert.match(text, /\(1 train still moving elsewhere on the line\)/);
});

test('held-cluster post uses "service halted" title and "stationary" evidence', () => {
  const text = buildPostText({
    line: 'red',
    suspendedSegment: { from: 'Sox-35th', to: 'Roosevelt' },
    alternative: null,
    reason: null,
    source: 'observed-held',
    kind: 'held',
    detectedAt: 1_700_000_000_000,
    evidence: {
      runLengthMi: 4.8,
      minutesSinceLastTrain: null,
      lookbackMin: 20,
      coldStations: 5,
      coldStationNames: ['Sox-35th', 'Cermak-Chinatown', 'Roosevelt'],
      trainsOutsideRun: 0,
      held: { trainCount: 3, stationaryMs: 14 * 60 * 1000, cohesionFt: 4000 },
    },
  });
  assert.match(text, /^🚇🚨 Red Line: service halted around Sox-35th/);
  assert.match(text, /🛑 3 trains stationary 14\+ min near Sox-35th, Cermak-Chinatown, Roosevelt/);
  assert.match(text, /No moving trains nearby/);
});

test('cold-segment alt text describes "have not advanced through"', () => {
  const alt = buildAltText(observed());
  assert.match(alt, /have not advanced through that stretch/);
  assert.doesNotMatch(alt, /no trains.*were seen/);
});

test('held-cluster alt text describes "held in stations"', () => {
  const alt = buildAltText({
    line: 'red',
    suspendedSegment: { from: 'Sox-35th', to: 'Roosevelt' },
    source: 'observed-held',
    kind: 'held',
  });
  assert.match(alt, /held in stations/);
});

test('buildPostText omits evidence line for cta-alert source', () => {
  const text = buildPostText({
    line: 'blue',
    suspendedSegment: { from: 'Belmont', to: 'Howard' },
    alternative: null,
    reason: null,
    source: 'cta-alert',
    detectedAt: 1_700_000_000_000,
  });
  assert.doesNotMatch(text, /📡/);
  assert.match(text, /Per CTA/);
});

test('buildPostText is under 300 graphemes for typical observed pulse', () => {
  const text = buildPostText(observed());
  assert.ok(text.length < 300, `text was ${text.length} chars: ${text}`);
});

test('buildClearPostText (no CTA alert) says CTA never issued one', () => {
  const text = buildClearPostText({
    line: 'red',
    suspendedSegment: { from: 'Belmont', to: 'Howard' },
  });
  assert.match(text, /^🚇✅ Red Line trains running through Belmont ↔ Howard again\./);
  assert.match(text, /No relevant CTA alert was posted/);
});

test('buildClearPostText (CTA alert open) frames the clear as a pulse observation, not an alert resolution', () => {
  const text = buildClearPostText(
    { line: 'red', suspendedSegment: { from: 'Belmont', to: 'Howard' } },
    { ctaAlertOpen: true },
  );
  // Headline must NOT start with the ✅ "everything resolved" framing —
  // that's what made earlier replies read like the CTA alert had cleared.
  assert.doesNotMatch(text, /^🚇✅/);
  assert.match(text, /pulse observation cleared/i);
  assert.match(text, /CTA's alert.*is still active/i);
  assert.doesNotMatch(text, /no relevant CTA alert/i);
});

test('buildClearPostText stays under 300 graphemes for typical segments', () => {
  const text = buildClearPostText(
    {
      line: 'blue',
      suspendedSegment: { from: "O'Hare", to: 'Forest Park' },
    },
    { ctaAlertOpen: true },
  );
  assert.ok(text.length < 300, `text was ${text.length} chars: ${text}`);
});

test('buildAltText still describes the dimmed segment', () => {
  const alt = buildAltText(observed());
  assert.match(alt, /Map of the Blue Line/);
  assert.match(alt, /between O'Hare and Forest Park/);
});

test('buildBusPostText (no CTA alert) renders the strict-zero blackout shape', () => {
  const text = buildBusPostText(
    { route: '66', name: 'Chicago', lookbackMin: 25, minHeadwayMin: 8 },
    { ctaAlertOpen: false },
  );
  assert.match(text, /^🚌⚠️ #66 Chicago service appears suspended/);
  assert.match(text, /No buses observed on the route in the last 25 min/);
  assert.match(text, /currently scheduled every 8 min/);
  assert.match(text, /no relevant CTA alert at this time/);
});

test('buildBusPostText (CTA alert open) defers to the threaded CTA alert', () => {
  const text = buildBusPostText(
    { route: '79', name: '79th', lookbackMin: 25, minHeadwayMin: 7 },
    { ctaAlertOpen: true },
  );
  assert.match(text, /See CTA alert in this thread/);
  assert.doesNotMatch(text, /no relevant CTA alert/i);
});

test('buildBusPostText omits headway clause when GTFS lookup returns null', () => {
  const text = buildBusPostText({
    route: '4',
    name: 'Cottage Grove',
    lookbackMin: 25,
    minHeadwayMin: null,
  });
  assert.match(text, /No buses observed on the route in the last 25 min\.\n/);
  assert.doesNotMatch(text, /scheduled every/);
});

test('buildBusPostText stays under 300 graphemes for typical inputs', () => {
  const text = buildBusPostText({
    route: '147',
    name: 'Outer DuSable Lake Shore Exp.',
    lookbackMin: 30,
    minHeadwayMin: 15,
  });
  assert.ok(text.length < 300, `text was ${text.length} chars: ${text}`);
});

test('buildBusClearPostText (no CTA alert) calls out absence', () => {
  const text = buildBusClearPostText({ route: '66', name: 'Chicago' }, { ctaAlertOpen: false });
  assert.match(text, /^🚌✅ #66 Chicago buses observed again\./);
  assert.match(text, /No relevant CTA alert was posted/);
});

test('buildBusClearPostText (CTA alert open) frames the clear as a pulse observation, not an alert resolution', () => {
  const text = buildBusClearPostText({ route: '66', name: 'Chicago' }, { ctaAlertOpen: true });
  // Headline must NOT start with the ✅ "everything resolved" framing —
  // that's what made the 2026-05-16 Route 60 thread read like CTA's
  // reroute alert had been called off.
  assert.doesNotMatch(text, /^🚌✅/);
  assert.match(text, /pulse observation cleared/i);
  assert.match(text, /CTA's alert.*is still active/i);
  assert.doesNotMatch(text, /no relevant CTA alert/i);
});

test('buildBusHeldPostText surfaces the stuck-buses framing', () => {
  const text = buildBusHeldPostText({
    route: '147',
    name: 'Outer DuSable Lake Shore Express',
    candidate: { busCount: 3, stationaryMs: 18 * 60 * 1000 },
  });
  assert.match(text, /^🚌🚨 #147/);
  assert.match(text, /Outer DuSable Lake Shore Express/);
  assert.match(text, /buses stuck/);
  assert.match(text, /3 buses stationary 18\+ min/);
  assert.match(text, /No other buses making it through/);
  assert.match(text, /Inferred from live bus positions/);
});

test('buildBusHeldPostText singular when busCount=1 (defensive)', () => {
  const text = buildBusHeldPostText({
    route: '66',
    name: 'Chicago',
    candidate: { busCount: 1, stationaryMs: 12 * 60 * 1000 },
  });
  assert.match(text, /1 bus stationary 12\+ min/);
});

test('buildBusHeldPostText threads under open CTA alert when present', () => {
  const text = buildBusHeldPostText(
    { route: '147', name: 'X', candidate: { busCount: 2, stationaryMs: 10 * 60 * 1000 } },
    { ctaAlertOpen: true },
  );
  assert.match(text, /See CTA alert in this thread/);
});

test('pulse posts add line-wide CTA cancellations running now (cold only, > 0)', () => {
  const cold = {
    line: 'blue',
    suspendedSegment: { from: 'Damen', to: 'Logan Square' },
    alternative: null,
    reason: null,
    source: 'observed',
    evidence: {
      runLengthMi: 2.1,
      minutesSinceLastTrain: 22,
      lookbackMin: 20,
      trainsOutsideRun: 9,
      headwayMin: 8,
    },
    detectedAt: 1_700_000_000_000,
  };
  const opts = { cancelledNow: 3, cancelledLabel: 'Blue Line' };
  const text = buildPostText(cold, opts);
  assert.match(text, /CTA has cancelled 3 Blue Line trips that should be running now\./);
  assert.ok([...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)].length <= 300);
  assert.doesNotMatch(buildPostText(cold, { ...opts, cancelledNow: 0 }), /CTA has cancelled/);
  assert.doesNotMatch(buildPostText(cold), /CTA has cancelled/);
  assert.doesNotMatch(
    buildPostText(
      { ...cold, kind: 'held', evidence: { held: { trainCount: 2, stationaryMs: 600000 } } },
      opts,
    ),
    /CTA has cancelled/,
  );
});

test('bus pulse post adds route-wide CTA cancellations running now when > 0', () => {
  const c = { route: '79', name: '79th', lookbackMin: 30, minHeadwayMin: 10 };
  assert.match(
    buildBusPostText(c, { cancelledNow: 1 }),
    /CTA has cancelled 1 #79 trip that should be running now\./,
  );
  assert.doesNotMatch(buildBusPostText(c, { cancelledNow: 0 }), /CTA has cancelled/);
  assert.doesNotMatch(buildBusPostText(c), /CTA has cancelled/);
});
