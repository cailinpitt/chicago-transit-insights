const test = require('node:test');
const assert = require('node:assert');
const Fs = require('node:fs');
const Os = require('node:os');
const Path = require('node:path');

process.env.HISTORY_DB_PATH = Path.join(
  Fs.mkdtempSync(Path.join(Os.tmpdir(), 'acc-retention-')),
  'history.sqlite',
);
const h = require('../../src/shared/history');
const { buildAccessibilityPayload } = require('../../bin/export-accessibility');

const DAY = 24 * 60 * 60 * 1000;

test('restored outages are kept 400 days while the export window stays 180', () => {
  const now = Date.parse('2027-08-01T12:00:00Z');
  const ages = { recent: 10, old: 250, expired: 410 };
  for (const [id, days] of Object.entries(ages)) {
    const ts = now - days * DAY;
    h.upsertAccessibilityOutages(
      [{ sourceId: id, agency: 'cta', unitType: 'elevator', firstSeenTs: ts }],
      ts,
    );
    for (let i = 0; i < h.ACCESSIBILITY_CLEAR_TICKS; i++) {
      h.reconcileAccessibilityOutages(new Set(), ts);
    }
  }
  h.rolloffOld(now);

  const stored = h.getAccessibilityOutages(0).map((r) => r.sourceId);
  assert.deepStrictEqual(stored.sort(), ['old', 'recent']);

  const payload = buildAccessibilityPayload({ now });
  assert.strictEqual(payload.window_days, 180);
  assert.deepStrictEqual(
    payload.outages.map((o) => o.id),
    ['recent'],
  );
});
