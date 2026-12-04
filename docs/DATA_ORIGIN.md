# Web data origin (R2)

The public data files are served from **Cloudflare R2** at
`https://data.chicagotransitalerts.app`, not committed into the Pages repo. This
removes the every-~7-minutes data commit (and the deploy it triggered) from
`cta-alert-history`.

The incident data is published as **bounded shards** rather than one growing
file: `alerts-recent.json` (active + last 93 days), the monthly archive shards
`alerts/<YYYY-MM>.json`, all-time per-line files `incidents/by-line/<key>.json`,
the `alerts-index.json` manifest, and precomputed `aggregates.json` — alongside
`daily-counts.json`, `alerts.csv`, and `cancellations.json` (CTA trip
cancellations; docs/CTA_GTFS_RT.md). The legacy full-history `alerts.json` is
still published but deprecated (see the site's `public/data/CHANGELOG.md`); the
build reassembles it from the shards rather than depending on the published copy.

## Data flow

```
cta-insights (server)                         cta-alert-history (GitHub Pages)
─────────────────────                         ────────────────────────────────
bin/push-web-data.sh                          runtime: client fetch()s
  export-web.js   -> alerts.json + shards         https://data.chicago…/alerts-recent.json
    (alerts-recent, alerts/<YYYY-MM>,             (VITE_DATA_BASE_URL, always fresh)
     by-line, alerts-index, aggregates)
  export-daily.js -> daily-counts
  export-csv.js   -> alerts.csv
  cmp vs .last  ── unchanged? stop
        │ changed
        ├─ rclone … r2web:cta-alert-history-data    build time: scripts/fetch-data.js
        │   (shards tiered; hot files max-age=30)   reassembles all-time alerts.json
        └─ POST repository_dispatch ─────────►      from the R2 shards into public/data/,
            {event_type: data-updated}              then vite + postbuild prerender
```

- **Live app data** comes straight from R2 — fresh regardless of when the site
  was last built.
- **Prerendered per-incident OG cards** (for social crawlers) still need a build.
  That's triggered two ways, mirroring the old dual web-push model:
  - **event-driven** — `push-web-data.sh` fires `repository_dispatch` on change,
  - **catch-up** — `deploy.yml`'s `schedule` (every 30 min) for any missed dispatch.

`CHANGELOG.md` stays site-served (low-churn documentation).

## One-time setup

### R2 bucket + custom domain (Cloudflare dashboard)

Requires the `chicagotransitalerts.app` zone on Cloudflare (see the DNS
migration). Then:

1. **R2 → Create bucket** → `cta-alert-history-data` (separate from `cta-insights-db-backups`).
2. **Bucket → Settings → Custom Domains → Connect Domain** → `data.chicagotransitalerts.app`.
   Cloudflare provisions the cert and auto-creates the proxied DNS record.
3. **Bucket → Settings → CORS policy** → add:

   ```json
   [
     {
       "AllowedOrigins": ["*"],
       "AllowedMethods": ["GET", "HEAD"],
       "AllowedHeaders": ["*"],
       "MaxAgeSeconds": 86400
     }
   ]
   ```

   Use `["*"]` (the data is public — see the README "Data as an API"). A
   specific-origin list also works for CORS, but `*` lets any consumer fetch it
   cross-origin, which is the documented intent.

### Edge caching (REQUIRED — do not skip)

   **Without this, every poll and every visitor is proxied to the R2 origin, and
   R2's TTFB spikes badly under load (observed 4–37s on 2026-06-10) hit real
   users.** With it, origin is touched only on the ~30s revalidation per edge
   colo and everyone else gets a fast edge HIT (~70ms TTFB).

   The blocker is that **R2 always emits `Vary: Origin` on any CORS-matched
   response — even with `AllowedOrigins: ["*"]`** (confirmed 2026-06-10; the
   CORS policy alone does NOT remove it). Cloudflare refuses to cache any
   response whose `Vary` is anything other than `Accept-Encoding`, so the file
   sits at `cf-cache-status: DYNAMIC` until the header is stripped at the edge.
   Two rules on the `chicagotransitalerts.app` zone fix it:

   1. **Transform Rules → Modify Response Header → Create:** If _Hostname equals
      `data.chicagotransitalerts.app`_ → **Remove** header `Vary`. (Runs before
      the object is written to cache, so it makes the response cacheable. CORS
      still works — `Access-Control-Allow-Origin: *` is origin-independent.)
   2. **Caching → Cache Rules → Create:** If _Hostname equals
      `data.chicagotransitalerts.app`_ → Cache eligibility **Eligible for cache**;
      Edge TTL **"Use cache-control header if present"** (respects the upload's
      `max-age=30`). Optionally set Browser TTL **"Respect origin"** too —
      otherwise Cloudflare rewrites the client-facing `Cache-Control` to the zone
      default Browser Cache TTL (4h); harmless to the SPA (it fetches `no-cache`)
      but stale for direct API consumers.

   Verify: `curl -sI -H 'Origin: https://chicagotransitalerts.app'
   https://data.chicagotransitalerts.app/alerts.json | grep -i 'cf-cache-status\|vary'`
   — expect **no** `Vary: Origin`, and `cf-cache-status` flips `MISS` → `HIT`
   (with a climbing `age:`, resetting to `REVALIDATED` every ~30s) on repeat
   requests.

### R2 write credentials (server)

The backups token is scoped to `cta-insights-db-backups` only, so the data
bucket needs its own token + rclone remote (leaving the backup setup untouched).

1. **R2 → Manage R2 API Tokens → Create** → Object Read & Write, scoped to
   **`cta-alert-history-data`** only. Save the Access Key ID, Secret, and the
   account S3 endpoint.
2. On the server, add a dedicated `r2web` remote (paste your own creds — stays
   in `~/.config/rclone/rclone.conf`, never in git):
   ```sh
   rclone config create r2web s3 \
     provider=Cloudflare \
     access_key_id=<ACCESS_KEY_ID> \
     secret_access_key=<SECRET_ACCESS_KEY> \
     endpoint=https://<account-id>.r2.cloudflarestorage.com \
     acl=private
   ```
   Verify: `rclone lsf r2web:cta-alert-history-data` returns cleanly (empty, no
   AccessDenied).

### GitHub dispatch token (server)

`push-web-data.sh` needs a token to fire the rebuild. Create a **fine-grained
PAT** scoped to the `cailinpitt/chicago-transit-alerts` repo with **Contents:
Read and write** (sufficient to POST `repository_dispatch`). Put it in the
server's cta-insights env (the same place other secrets live, e.g. `.env` /
`debugging/config.sh`) as `GITHUB_DISPATCH_TOKEN`, so both cron and the
event-driven spawn inherit it.

## Cutover (flip the switch once the origin is verified)

Do these together, then watch one deploy:

1. **Verify the origin** is live: `curl -I https://data.chicagotransitalerts.app/alerts.json`
   returns 200 (after `push-web-data.sh` has run once and uploaded).
2. **Frontend repo** — stop tracking the data files so they leave git history
   going forward:
   ```sh
   git rm --cached public/data/alerts.json public/data/daily-counts.json
   printf 'public/data/alerts.json\npublic/data/daily-counts.json\n' >> .gitignore
   ```
   (`CHANGELOG.md` / `alerts.csv` stay tracked.)
3. **Deploy** the frontend changes (R2-origin fetch, `prebuild` fetch, new
   `deploy.yml` triggers). The client reads R2 by default — the origin is baked
   into `src/lib/dataSource.js` (`VITE_DATA_BASE_URL` only overrides it, e.g.
   for a staging bucket).
4. **Server** — deploy the new `push-web-data.sh`, set `GITHUB_DISPATCH_TOKEN`,
   and confirm a run logs `uploaded to r2web:cta-alert-history-data` + `repository_dispatch
   … (http 204)`.

## Rollback

The client now reads R2 as its hardcoded default (`src/lib/dataSource.js`); there
is no longer a site-local `data/` fallback. To revert to the old git-commit flow:
point `DATA_ORIGIN` back at the site-local `data/` path (or set
`VITE_DATA_BASE_URL` to it), restore the old `push-web-data.sh` git-commit flow,
and re-commit the data files. The R2 objects are harmless to leave in place.
```
