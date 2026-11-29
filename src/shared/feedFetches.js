// Record each upstream HTTP attempt in feed_fetches (health dashboard,
// docs/MONITORING.md): an erroring feed and an empty one otherwise look the
// same, and the bus rows count Bus Tracker calls against the daily key limit.
//
// `check(result)` returns an error string for responses that arrived but are
// failures (Bus Tracker reports errors, including a spent daily limit, inside an
// HTTP 200). Errors are recorded, then rethrown. Wrap the individual attempt
// (inside withRetry) so retries count as the separate requests they are.
function defaultRecord(outcome) {
  require('./history').recordFeedFetch(outcome);
}

async function trackFetch(feed, fn, { check = null, record = defaultRecord } = {}) {
  let result;
  try {
    result = await fn();
  } catch (e) {
    record({ feed, ok: false, error: e.message });
    throw e;
  }
  const problem = check ? check(result) : null;
  record(problem ? { feed, ok: false, error: problem } : { feed, ok: true });
  return result;
}

module.exports = { trackFetch };
