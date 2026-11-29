// Expected run interval per cron-run.sh job, read from cron/crontab.txt,
// so the health dashboard can flag a job that stopped running entirely (one
// that never fails never shows up as "failing"). See docs/MONITORING.md.
//
// Supports the cron syntax the template uses: *, n, a-b, */n, a-b/n and
// comma lists, in all five fields, with standard day-of-month / day-of-week OR
// semantics when both are restricted.

const FIELD_RANGES = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 6], // day of week (7 is also Sunday)
];

function parseField(spec, [lo, hi]) {
  const out = new Set();
  for (const part of spec.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`unsupported cron field "${spec}"`);
    const step = m[4] ? Number(m[4]) : 1;
    let from = lo;
    let to = hi;
    if (m[2] != null) {
      from = Number(m[2]);
      to = m[3] != null ? Number(m[3]) : m[4] ? hi : from;
    }
    for (let v = from; v <= to; v += step) out.add(v === 7 && hi === 6 ? 0 : v);
  }
  return out;
}

function parseSchedule(fields) {
  const sets = fields.map((f, i) => parseField(f, FIELD_RANGES[i]));
  return { sets, domStar: fields[2] === '*', dowStar: fields[4] === '*' };
}

function matches({ sets, domStar, dowStar }, d) {
  const [min, hour, dom, mon, dow] = sets;
  if (!min.has(d.getUTCMinutes()) || !hour.has(d.getUTCHours()) || !mon.has(d.getUTCMonth() + 1))
    return false;
  const domOk = dom.has(d.getUTCDate());
  const dowOk = dow.has(d.getUTCDay());
  if (domStar && dowStar) return true;
  if (domStar) return dowOk;
  if (dowStar) return domOk;
  return domOk || dowOk;
}

// Longest gap between consecutive runs (seconds), simulated minute by minute
// on a fixed calendar (UTC getters stand in for the server's local clock; DST
// shifts are ignored): two weeks, or three months (spanning a 31-day month)
// for jobs that run less than twice in two weeks. Null if it never fires.
function runMinutes(sched, days) {
  const start = Date.UTC(2026, 0, 5); // a Monday
  const runs = [];
  for (let i = 0; i < days * 24 * 60; i++)
    if (matches(sched, new Date(start + i * 60_000))) runs.push(i);
  return runs;
}

function maxIntervalSeconds(fields) {
  const sched = parseSchedule(fields);
  let runs = runMinutes(sched, 14);
  if (runs.length < 2) runs = runMinutes(sched, 92);
  if (runs.length === 0) return null;
  if (runs.length === 1) return 31 * 24 * 3600;
  let max = 0;
  for (let i = 1; i < runs.length; i++) max = Math.max(max, runs[i] - runs[i - 1]);
  return max * 60;
}

// { job → expected interval seconds } for every cron-run.sh line. A job listed
// twice (e.g. weekly + monthly recaps) keeps its shortest interval. The CTA
// crontab names the wrapper once (`R=/path/bin/cron-run.sh`) and calls it as
// `$R <job> <script>`, so variables bound to cron-run.sh count as the wrapper.
function jobIntervals(crontabText) {
  const out = new Map();
  const lines = crontabText.split('\n').map((l) => l.trim());
  const aliases = lines
    .map((l) => /^([A-Za-z_][A-Za-z0-9_]*)=\S*cron-run\.sh\s*$/.exec(l)?.[1])
    .filter(Boolean)
    .map((v) => `\\$\\{?${v}\\}?`);
  const wrapper = new RegExp(
    `^(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(\\S+)\\s+(?:\\S*cron-run\\.sh${aliases.map((a) => `|${a}`).join('')})\\s+(\\S+)`,
  );
  for (const t of lines) {
    if (!t || t.startsWith('#')) continue;
    const m = wrapper.exec(t);
    if (!m) continue;
    const interval = maxIntervalSeconds(m.slice(1, 6));
    if (interval == null) continue;
    const job = m[6];
    out.set(job, Math.min(out.get(job) ?? Infinity, interval));
  }
  return out;
}

module.exports = { jobIntervals, maxIntervalSeconds, parseField };
