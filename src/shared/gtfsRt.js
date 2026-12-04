// GTFS-realtime fetch + decode shared by the Metra and CTA clients.
const axios = require('axios');
const GtfsRt = require('gtfs-realtime-bindings');
const { withRetry } = require('./retry');
const { trackFetch } = require('./feedFetches');

const { transit_realtime } = GtfsRt;
const FeedMessage = transit_realtime.FeedMessage;

// protobufjs decodes 64-bit fields as Long objects; everything downstream wants
// plain numbers (epoch seconds). Null-safe.
function longToNum(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  if (typeof v.toNumber === 'function') return v.toNumber();
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

function secondsToMs(sec) {
  return sec == null ? null : sec * 1000;
}

// Reverse an enum-values object ({SCHEDULED:0,…}) so we store readable strings
// ('CANCELED') instead of opaque ints.
function reverseEnum(enumObj) {
  const out = {};
  for (const [name, val] of Object.entries(enumObj)) out[val] = name;
  return out;
}
const TRIP_REL = reverseEnum(transit_realtime.TripDescriptor.ScheduleRelationship);
const STOP_REL = reverseEnum(transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship);
const ALERT_CAUSE = reverseEnum(transit_realtime.Alert.Cause);
const ALERT_EFFECT = reverseEnum(transit_realtime.Alert.Effect);

const relName = (map, v) => (v == null ? null : (map[v] ?? String(v)));

// First-translation text from a GTFS-rt TranslatedString.
function translatedText(ts) {
  const t = ts?.translation?.[0];
  return t?.text ?? null;
}

// Some agencies (CTA) answer auth and parameter errors with an XML/text body
// and HTTP 200, which would otherwise decode as garbage or an empty feed.
function nonProtobufError(res) {
  const type = String(res?.headers?.['content-type'] || '');
  if (!/xml|json|text|html/i.test(type)) return null;
  const body = Buffer.from(res.data || []).toString('utf8');
  const msg = /<errNm>([^<]*)<\/errNm>/.exec(body)?.[1] || body.slice(0, 200);
  return `non-protobuf response (${type}): ${msg}`;
}

// `feed` is the feed_fetches label (docs/MONITORING.md).
async function fetchFeed({ url, params, feed, label = feed, check = null }) {
  const { data } = await withRetry(
    () =>
      trackFetch(
        feed,
        () => axios.get(url, { params, responseType: 'arraybuffer', timeout: 15000 }),
        { check },
      ).then((res) => {
        const problem = check?.(res);
        if (problem) throw new Error(problem);
        return res;
      }),
    { label },
  );
  return FeedMessage.decode(new Uint8Array(data));
}

module.exports = {
  transit_realtime,
  FeedMessage,
  longToNum,
  secondsToMs,
  reverseEnum,
  relName,
  translatedText,
  nonProtobufError,
  fetchFeed,
  TRIP_REL,
  STOP_REL,
  ALERT_CAUSE,
  ALERT_EFFECT,
};
