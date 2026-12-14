# CTA GTFS-realtime

CTA launched GTFS-realtime feeds on 2026-12-04. They carry the same vehicle
locations and predictions as Bus Tracker and Train Tracker, plus two things the
Trackers don't have:

- **Trip cancellations, for trains too.** Train Tracker has never reported them.
- **A `trip_id` that matches the static GTFS schedule.**

This bot uses the feed for exactly those two things. **Bus Tracker and Train
Tracker stay the position source** for every detector. The feed lacks bus
`pid`/`pdist`/`dly`/`des` and train destination/next-station/heading, so it
can't replace them.

Findings, decisions and the phased plan are in `plan-12-4-26.md` (repo root).

## Feeds

```
https://transitdata.transitchicago.com/GtfsRealtime/VehiclePositions.pb?key=…
https://transitdata.transitchicago.com/GtfsRealtime/TripUpdates.pb?key=…
https://transitdata.transitchicago.com/GtfsRealtime/ServiceAlerts.pb?key=…   (unused)
```

- **Key:** `CTA_GTFS_RT_KEY`, separate from the Tracker keys and off the Bus
  Tracker 100k/day budget.
- **Errors arrive as HTTP 200 with an XML body** (`errCd`/`errNm`).
  `nonProtobufError` in `src/shared/gtfsRt.js` turns them into fetch errors.
- **ServiceAlerts is unused.** It has no severity or cause and mostly
  `UNKNOWN_EFFECT`, so the Customer Alerts API in `src/shared/ctaAlerts.js`
  stays the alert source.

## Feed shape (decoded 2026-12-04)

- **`route_id`:**
  - Bus: the route number.
  - Rail: `Red, Blue, Brn, G, Org, P, Pink, Y`, mapped to Train Tracker codes by
    `routeOf` in `src/shared/ctaRt.js`.
- **`vehicle.id`:**
  - Bus: the bus number, the same as Bus Tracker `vid`.
  - Train: the run number, the same as Train Tracker `rn` (label
    `"Blue Line #116"`).
- **`direction_id`:** rail only. Bus direction comes from `sched_trips`.
  - protobufjs serves a default `0` for absent fields, so `ctaRt.js` checks the
    field is actually on the wire.
- **Train timestamps:** a train's position timestamp is the feed time, not the
  fix time. Don't use it for staleness.
- **Cancellations:** `trip.schedule_relationship = CANCELED`.
  - Many are posted well **ahead** of the trip: trains up to ~1 h, buses hours.
  - They stay on the wire ~80 min after the trip.
  - Train cancellations carry the run number. Both legs of one run cancelled =
    a train pulled from service.
- **Detours:** bus detours (trip modifications) carry a shortened `trip_id` and
  the static id in `modified_trip.affected_trip_id`. Some bus cancellations
  carry *only* the affected id.
  - The canonical id is `affected_trip_id ?? trip_id` (`canonicalTripId`).
- **Unpositioned trains:** the feed omits trains without a fresh fix (the ones
  Train Tracker returns at 0,0). It also briefly drops a few live trains
  between polls.

## Ingestion

`scripts/observeCtaRt.js`:

- Runs every minute, 2 ticks 30 s apart: ~5.8k calls/day.
- Fetches TripUpdates, then VehiclePositions. A VehiclePositions failure only
  skips revocations and agreement for that tick.
- Writes via `recordCtaRtPoll` in `src/shared/ctaRtStore.js`, into three tables
  (schema in `src/shared/history.js#db()`).

### `cta_trip_cancellations`

- **Key:** `(service_date, trip_id)`. Kept forever: it's the cancellation-rate
  dataset.
- **Service date:** the trip's `start_date`. When that's absent, the Chicago
  date with a 3 AM rollover.
- **Columns:**
  - `kind`, `route`, `run`.
  - `direction_id`, `direction`, `sched_start_sec`, `sched_end_sec`, resolved
    through `sched_trips`. `start_time` is the fallback for the start.
  - `first_seen_ts`, `last_seen_ts`, `seen_count`, `revoked_ts`.
- **Confirmed** = `seen_count >= 2 AND revoked_ts IS NULL` (`isConfirmed`).
- **Revoked** = a vehicle position later reports running that trip.
  - Live predictions alone don't revoke: buses carry predictions for upcoming
    trips on their block before they start them.
  - Dropping off the feed doesn't revoke either.
  - A cancellation that disappears *before* its scheduled start is a quiet
    reversal. It's counted by the `cancellations_withdrawn_today` metric, not
    revoked.

### `cta_vehicle_trips`

- Latest `(kind, vehicle_id) → route, trip_id, start_time, start_date,
  direction_id`. 1-day rolloff.
- Joins a Tracker observation (bus `vid` / train `rn`) to its scheduled trip.

### `cta_rt_polls`

- One row per tick: vehicle and trip counts, cancellations in the tick, and how
  many vehicles in the newest Bus/Train Tracker snapshot the feed also reports
  (`readTrackerSnapshot` + `trackerAgreement`). 7-day rolloff.
- The source for the feed-health and agreement metrics.

### Schedule join

- `scripts/fetch-gtfs.js` writes `sched_trips` (every in-scope bus and rail
  trip: route, mode, direction, service_id, first departure, last arrival) into
  `data/gtfs/schedule.sqlite`.
- `schedTrip(tripId)` in `src/shared/gtfs.js` reads it, and returns null on an
  older DB without the table. Cancellations recorded before the nightly
  rebuild just have null direction/window.

## Reading cancellations

- `getCancellations({ kind, route, serviceDate })`: confirmed rows for one route
  on one service date.
- `cancelledActiveEquivalent(cancellations, fromSec, toSec)`: cancelled trips as
  vehicles-in-service over a window. Each trip's overlap ÷ window length, the
  same area-under-the-curve unit as the ghost detectors' `expectedActive`, so
  "~3 missing" and "~2 cancelled" compare directly.
- `getCancellationsByRoute({ kind, serviceDate })` and
  `isCtaRtFeedHealthy(now, windowMs)` back the ghost detectors
  (`src/shared/ghostCancellations.js`, docs/GHOSTING.md).

## Consumers

- **Ghost posts** (bus + train): "· 2 cancelled by CTA, 1
  unannounced" / "· all 4 cancelled by CTA" / "· none cancelled by CTA" on each line, plus the `ghost_evaluations` log.
  Below the 3-missing floor, a 2-missing deficit fires when cancellations
  cover ≥ 1.5 of it (docs/GHOSTING.md, "Cancellation-backed override").
- **Gap and pulse posts** (bus + train): a line naming how many confirmed
  cancellations should be running now. Gaps count only the gap's direction
  (loop-line train gaps skipped); pulse counts line- or route-wide.
  `cancelledRunningNow` in `src/shared/ghostCancellations.js`; shown only when
  > 0 and the feed was polled continuously for 10 min. docs/GAPS.md,
  docs/ALERTS.md.
- **Website cancellation stats.** `bin/export-cancellations.js` (run by
  `bin/push-web-data.sh`) publishes `cancellations.json` to the R2 data origin:
  per service day (last 90), per train line (full names, as in `alerts.json`) and
  bus route, `cancelled` (confirmed) vs `scheduled`, with `by_hour` and a
  day-level `coverage`.
  - **Denominators are snapshotted** into `cta_scheduled_trips_daily` while
    `schedule.sqlite` still covers the date (yesterday and today). Poll counts go
    into `cta_rt_daily_coverage` before `cta_rt_polls` rolls off. Both are kept
    forever.
  - **Coverage** is measured from the service day's 3 AM start, so the first day
    (tracking began 14:26) reads as partial.
  - **Non-fatal:** an export failure skips the file; the alerts publish goes
    ahead.
  - **Site:** shown on CTA line and bus route pages (chicago-transit-alerts
    `CtaCancellationStats`). Summary figures use completed service days only; the
    in-progress day is a faded "so far" bar.
- **Train schedule adherence**: train gap and bunching posts tag runs "(4 min
  late)" from the run's `trip_id` (`cta_vehicle_trips`) and that trip's stop
  curve (`sched_rail_stops`). `src/train/adherence.js`; docs/BUNCHING.md.
  Runs reading more than 10 min early are left untagged (see wrong trip tags
  below).
- **L on-time performance** (trains, **record-only** since 2026-12-13).
  `observe-cta-rt` turns each poll's train trip updates into delays
  (`src/shared/trainDelays.js`):
  - **Delay:** predicted arrival at the train's next stop minus that stop's
    scheduled time on its trip (`sched_rail_stops.stop_id`; a loop trip that
    calls twice at a stop matches the nearer call). Trip updates carry
    predicted times only, no `delay` field. Only trips a vehicle is running
    now count; a trip update alone can be a future block trip.
  - **Final delay:** the forecast at the trip's last stop, kept from the
    latest poll that included it. With ≤ 3 stops to go it stands in for the
    actual arrival.
  - **Storage:** one row per trip in `cta_train_delays` (samples, sum, max,
    first, last and final delay; 400-day rolloff).
  - **On time:** finished between 1 min early and 5 min late.
  - **Wrong trip tags:** CTA sometimes tags a train with a later trip than it
    is running. On 2026-12-13 an Orange train finishing a round trip at Midway
    was tagged with the trip that had started 10 min earlier, so it read 48 min
    early. L trains don't run more than ~5 min early, so samples (and post
    adherence tags) more than 10 min early are dropped. A train tagged with an
    *earlier* trip reads as late and can't be told apart from a genuinely late
    one, so the late tail is noisy. CTA also runs the L by headway, so read
    on-time share as a trend.
  - **Exposed:** Grafana only (`train_on_time_share_today` and friends,
    docs/MONITORING.md). Recaps and the site wait on a week or two of data.
- **Weekly/monthly recaps** (bus + train): the last reply in the recap thread,
  after the gap-chart reply, gives trips CTA cancelled as a share of trips
  scheduled (`src/shared/cancellationRecap.js`). The overall rate, its change
  vs the prior window, and the per-route rate also appear on the root summary
  scorecard (`src/shared/recapSummary.js`).
  - **Days counted:** the window's service dates (weekly = the prior
    Sunday–Saturday) with at least `FULL_COVERAGE` (95%) feed coverage. "Based
    on N of M days fully tracked" when some fall short; no reply when none
    qualify.
  - **Trains:** every line's rate, then the lines with none.
  - **Buses:** the systemwide rate, then the highest-rate routes with at least
    100 scheduled trips in the window.
  - Rows shed to fit 300 graphemes.
- **Service-cut heads-up** (trains, posting since 2026-12-13). After each train-pulse
  run, `runServiceCuts` in `bin/train/pulse.js` checks every line and direction
  for CTA having cancelled **≥ 3 and ≥ 30%** of the departures scheduled in the
  next 60 min (`src/train/serviceCuts.js`).
  - **Counting:** only cancellations of trips in that window count, so the share
    is always "N of the M scheduled".
  - **Scheduled trips:** `scheduledTrainDepartures` joins `sched_trips` to
    `sched_service_dates`, the services that run on that date per
    calendar/calendar_dates, written nightly by `fetch-gtfs`.
  - **Episodes:** one row per episode in `service_cuts`, refreshed every
    2 min while it lasts and closed after 6 quiet minutes. Each row keeps the
    peak "N of M", the union of cancelled trip ids, and the post it **would**
    make.
  - **Labels:** bi-directional lines name every terminal with ≥ 40% of the
    busiest pattern's trips ("Ashland/63rd & Cottage Grove" for Green
    southbound; Blue's UIC-Halsted short-turns don't count). Loop lines say
    "trips": both legs of a round trip share one GTFS direction, so the counts
    are legs.
  - **Text:** counts only, no "gaps up to N min", because a gap figure would mix
    both loop ends and both Green branches.
  - **Skips:** the whole check is skipped unless `observe-cta-rt` polled
    continuously for the last 10 min.
  - **Posting:** an episode posts once to `@ctaalertinsights`, the first tick it
    reaches **≥ 4 and ≥ 40%** (`meetsPostBar`), as a reply to an open CTA alert
    on the line when there is one. Episodes below that bar are still recorded.
    `posted`/`post_uri` mark it, so a reopened episode doesn't post again.
    `SERVICE_CUTS_RECORD_ONLY=1` (or `PULSE_DRY_RUN=1`) logs instead.
  - **Why that bar:** the Dec 7–13 review (`npm run review-service-cuts --
    --days=7`) found 37 episodes at ≥ 3 / 30%, up to 12 a day, against a normal
    Blue/Brown cancellation rate near 13–15%. ≥ 4 / 40% kept 10, at most 4 a
    day.

## Monitoring

Exporter metrics (`src/shared/metrics.js#ctaRtMetrics`) are listed in
`docs/MONITORING.md`:

- Feed age and polls (`feed="cta-rt"`).
- Vehicles per mode.
- Tracker match ratio.
- Cancellations today / active now / revoked / withdrawn, lead time, churn.

The rows in `plan-12-4-26.md` describe the Grafana panels, which come from the
dashboard generator in atlanta-transit-insights.

What healthy looks like:

- **Match ratio ≥ ~0.95 both ways.** The feed keeps buses ~1–2 min longer as
  they leave service and drops a couple of trains briefly.
- **Revoked and withdrawn near 0.** If they climb, the CANCELED flag isn't
  reliable enough to post on.
- **Churn small.** Big swings mean cancellations flap and need more than
  `MIN_SEEN = 2` sightings.
