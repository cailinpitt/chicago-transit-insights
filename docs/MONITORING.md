# Monitoring (Grafana Cloud)

`bin/export-metrics.js` runs every minute from cron and pushes health metrics
to Grafana Cloud's hosted Prometheus; the "CTA bots — health" dashboard is built
on them. The aim is to notice broken data within minutes, not weeks: a post
Bluesky rejects, a feed that errors instead of going quiet, an incident that
never clears, or a job that stops running all leave exit codes and freshness
checks green.

The metric schema matches atlanta-transit-insights (`marta_` prefix there,
`cta_` here), so both dashboards come from one generator:
`scripts/grafana/build-dashboard.py` in that repo (`... cta out.json`). Edit
the generator, not the Grafana UI; publishing overwrites the dashboard. Its
CTA-only "CTA GTFS-realtime (cancellations)" row and the cancellation panels on
the per-mode train/bus dashboards (`build-mode-dashboards.py`) chart the
`cta-rt` / `cancellation*` metrics below.

## How it works

- **Inputs:** `state/history.sqlite` opened read-only (indexed `MAX`/`COUNT`
  queries over short windows), including two health tables (7-day rolloff in
  `rolloffOld`):
  - `post_attempts`: one row per Bluesky post attempt, from `sendPost` in
    `src/shared/bluesky.js`.
  - `feed_fetches`: one row per upstream HTTP attempt, from `trackFetch`
    (`src/shared/feedFetches.js`) in the bus, train and Metra API clients. Feeds
    are `bus:<endpoint>` (`bus:getvehicles`, `bus:getpredictions`, …),
    `train:positions`, `metra:<feed>` and `cta-rt:vehicles` / `cta-rt:trips`
    (CTA GTFS-realtime). Retries count separately, and Bus
    Tracker errors returned inside an HTTP 200 (e.g. a spent daily limit) count
    as errors.

  CTA GTFS-realtime adds `cta_rt_polls` (one row per `observe-cta-rt` tick,
  7-day rolloff) and `cta_trip_cancellations` (docs/CTA_GTFS_RT.md).

  Also: the job-status files `bin/cron-run.sh` writes to `state/job-status/`,
  each job's schedule from `cron/crontab.txt` (`src/shared/cronSchedule.js`,
  which understands the `R=…/cron-run.sh` / `$R <job>` form), the positions
  manifest, the mtimes of `data/gtfs/index.json` and `data/gtfs/schedule.sqlite`,
  `/proc/meminfo` and `statfs`, and `HEAD`s of the site and of
  `alerts-recent.json`. `alerts-recent.json` (~10 MB) is downloaded only when its
  `Last-Modified` changes; the derived site view is cached in
  `state/metrics-site-view.json` and re-sent each minute.
- **No CTA API calls.** The exporter only reads what the observers stored, so it
  doesn't touch the Bus Tracker daily limit.
- **Output:** Influx line protocol POSTed to
  `<prometheus-host>/api/v1/push/influx/write`, which Grafana Cloud stores as
  Prometheus series (`m,tag=v value=1` becomes `m{tag="v"} 1`, plus a
  `__proxy_source__="influx"` label).
- **Config:** `GRAFANA_METRICS_URL`, `GRAFANA_METRICS_USER` (Prometheus instance
  id) and `GRAFANA_METRICS_TOKEN_FILE` (a chmod-600 file holding a Cloud
  access-policy token scoped to `metrics:write` only) in the server's `.env`.
  Unset → the job logs and exits without pushing. `node bin/export-metrics.js
  --dry-run` prints the payload instead.

Logic lives in `src/shared/metrics.js` (tested in `test/shared/metrics.test.js`).

## Metrics

All names carry the `cta_` prefix.

| Metric | Labels | Meaning |
|---|---|---|
| `feed_last_observation_age_seconds` | `feed` | Seconds since the newest stored row: `bus`, `train`, `metra` (observations, 2h lookback) and `metra-tripupdates` |
| `feed_vehicles_last_poll` | `feed` | Rows in the newest poll (for trains, the newest poll covering more than one line) |
| `feed_polls_10m` | `feed` | Distinct polls in 10 min (≈20 for the 30s observers) |
| `routes_seen_15m` | `feed` | Distinct routes / lines with a vehicle in 15 min |
| `vehicles_by_route` | `feed`, `route`, `name` | Vehicles per route / line in each mode's newest poll (`bus`, `train`, `metra`). Routes seen in the last hour but absent now report 0. `name` is the display label (`22 Clark`, `Red`, `UP-N`). Feeds the per-mode dashboards from `scripts/grafana/build-mode-dashboards.py` in atlanta-transit-insights |
| `feed_last_observation_age_seconds`, `feed_polls_10m`, `feed_vehicles_last_poll` (CTA GTFS-rt) | `feed` | Same meaning, from `cta_rt_polls`: `feed="cta-rt"` for age and polls (≈20 in 10 min), `cta-rt-bus` / `cta-rt-train` for vehicles in the latest poll |
| `rt_tracker_match_ratio` | `feed`, `of` | Latest GTFS-rt poll vs the newest Bus/Train Tracker snapshot. `of="tracker"`: share of Tracker vehicles the feed also reports; `of="rt"`: the reverse. Healthy ≥ ~0.95 |
| `cancellations_today` | `kind`, `route`, `name` | Confirmed CTA trip cancellations (seen in 2+ polls, not revoked) for today's service date, per route / line |
| `cancellations_today_total`, `cancellations_active_now` | `kind` | Confirmed today, total and with the scheduled trip window covering now |
| `cancellations_revoked_today`, `cancellations_withdrawn_today` | `kind` | Cancellations later seen running / gone from the feed before their scheduled start. Both should stay near 0; if not, the flag isn't reliable enough to post on |
| `cancellation_lead_minutes` | `kind`, `stat` | Scheduled start − first seen, `p50` / `p90`, today. How far ahead CTA announces them |
| `cancellations_churn_10m` | `kind` | Max − min cancelled count across polls in 10 min. Large swings = the flag flaps |
| `ghost_evaluations_24h` | `kind`, `outcome` | Hourly ghost checks by outcome (`fired`, `shadow`, or the dropping gate), from `ghost_evaluations` (60-day rolloff) |
| `ghost_fired_with_cancellations_24h`, `ghost_fired_unannounced_24h` | `kind` | Posted ghosts where CTA did / didn't cancel trips in that route, direction and hour |
| `ghost_cancellation_backed_drops_24h` | `kind` | Ghost checks dropped by the number-missing or steadiness gate while CTA cancellations covered ≥ 1.5 vehicles. Since 2026-12-13 those with ≥ 2 missing fire (docs/GHOSTING.md), so these are under 2 missing |
| `service_cuts_open` | `kind` | Service-cut episodes open now: CTA has cancelled ≥ 3 and ≥ 30% of a line/direction's next hour of departures (posts at ≥ 4 and ≥ 40%) |
| `service_cuts_opened_24h`, `service_cuts_posted_24h` | `kind`, `line`, `name` | Episodes opened per line in 24h, and how many posted |
| `train_on_time_share_today` | `line`, `name` | L on-time performance (record-only, docs/CTA_GTFS_RT.md): share of today's finished trips that reached their last stop between 1 min early and 5 min late |
| `train_finished_median_delay_minutes_today`, `train_trips_finished_today` | `line`, `name` | Median last-stop delay of today's finished trips, and how many there are |
| `train_delay_running_median_minutes`, `train_delay_running` | `line`, `name` | Trains running now (seen in the last 2 min) and their median delay at the next stop |
| `feed_oldest_row_age_seconds` | `feed` | Oldest stored row: `observations` ≈ 14–15 days, `metra-tripupdates` ≈ 7. Growth means retention stalled |
| `feed_fetches_10m`, `feed_fetches_24h` | `feed`, `result` | Upstream HTTP attempts, `ok` / `error`. `sum(cta_feed_fetches_24h{feed=~"bus:.*"})` is this repo's Bus Tracker usage against the 100k/day key limit (other apps sharing the key aren't counted) |
| `feed_last_ok_fetch_age_seconds` | `feed` | Seconds since that feed last answered successfully |
| `posts_24h` | `account`, `result` | Bluesky post attempts, `ok` / `failed` |
| `posts_trimmed_24h` | `account` | Posts the last-resort trim cut to 300 graphemes (builders should normally fit on their own) |
| `post_last_ok_age_seconds` | `account` | Seconds since the account last posted successfully |
| `detections_24h` | `kind`, `detector` | `meta_signals` rows per detector in 24h |
| `disruption_events_24h` | `kind`, `source` | Disruption rows in 24h (pulse / thin-gap firings and clears, Metra cancellations and delays) |
| `official_alerts_new_24h` | `kind` | Official alerts first seen in 24h |
| `official_alerts_last_seen_age_seconds` | `kind` | Seconds since that alerts job last saw any alert |
| `official_alerts_open_not_in_feed` | `kind` | Alerts open here but not in the agency feed for 10+ min: a missed clear. (Age alone isn't a signal: reroutes run for months) |
| `open_incidents`, `open_incidents_by_age` | `type`, `age` | Open `silence` (pulse / thin-gap), `roundup`, `official-alert` incidents, total and per age bucket (`lt1h`, `1h-6h`, `6h-24h`, `1d-7d`, `gt7d`). Gap/ghost/bunching events have no resolution in this repo, so no lifecycle |
| `open_incident_oldest_age_seconds` | `type` | Age of the oldest open incident of that type |
| `resolved_incidents_24h` | `type` | Incidents resolved in 24h |
| `resolved_incident_duration_seconds` | `type`, `stat` | How long those stayed open: `p50`, `p90`, `max` |
| `site_active_incidents_by_age` | `source`, `age` | Active events on the public site by `bot` / `official` / `both` and age |
| `site_active_incident_oldest_age_seconds` | `source` | Oldest active event on the site per source |
| `accessibility_active_outages`, `accessibility_last_seen_age_seconds` | | Active elevator/escalator outages, and seconds since the accessibility job last refreshed one |
| `job_last_end_timestamp_seconds`, `job_last_exit_code`, `job_last_duration_seconds`, `job_last_success_timestamp_seconds`, `job_last_skip_timestamp_seconds` | `job` | Latest run of each `cron-run.sh` job, its exit code and duration, last success, last lock-held skip |
| `job_expected_interval_seconds` | `job` | Longest gap between scheduled runs, from the crontab. Overdue = time since last run > 3× this |
| `file_age_seconds` | `file` | `gtfs-index`, `schedule-db`, rewritten nightly by `fetch-gtfs`. The index throws past 7 days |
| `positions_archive_lag_seconds` | | Time since the end of the newest Chicago day committed to the positions archive |
| `website_data_age_seconds`, `website_build_age_seconds` | | Age of the published `alerts-recent.json` and of the site homepage (last Pages deploy) |
| `host_mem_available_ratio`, `host_disk_free_ratio`, `db_size_bytes` | `file` | Shared host memory and disk; `history.sqlite` and its WAL |
| `exporter_duration_seconds` | | Exporter runtime |

## Job status files

`bin/cron-run.sh` writes, per job name, atomically (temp file + rename):

- `state/job-status/<job>.last`: `"<start> <end> <exit>"` in epoch seconds
- `state/job-status/<job>.ok`: end time of the latest successful run
- `state/job-status/<job>.skip`: time of the latest skipped tick

Writes are best-effort and never change the job's exit code. `push-web-data.sh`
and `backup-db.sh` don't run through `cron-run.sh`, so they aren't in the jobs
table (`website_data_age_seconds` covers the former).

## What "wrong" looks like

- bus / train / Metra / cta-rt feed age > 5 min during service hours
- `rt_tracker_match_ratio` below ~0.9, or cancellations revoked / withdrawn
  climbing above a handful a day
- feed fetch errors outside known flaky windows (Metra's API returns 500s a few
  times a day)
- Bus Tracker calls approaching 100k in 24h
- any failed Bluesky post
- an open roundup or silence older than 24h
- any official alert open but not in the agency feed
- a job's exit code ≠ 0, or no run in 3× its scheduled interval
- GTFS index older than 30h (it throws at 7 days)
- archive lag over 2 days, website data age > 30 min
- host memory available < 10%, disk free < 15%
