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

- **Ghost posts** (bus + train): "· CTA cancelled N trips" / "· no
  cancellations from CTA" on each line, plus the `ghost_evaluations` log.
  Display and evidence only; firing is unchanged.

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
