#!/bin/bash
# Usage: cron-run.sh <log-name> <script> [args...]
# Runs `node <script> <args...>` from the repo root, appending stamped output
# to cron/<log-name>-cron.log. Exists so crontab entries don't each repeat the
# cd/printf/redirect boilerplate.
set -e
cd "$(dirname "$0")/.."
NAME=$1
SCRIPT=$2
shift 2
LOG=cron/$NAME-cron.log
printf "\n\n=== $(date) $NAME ===\n" >> "$LOG"

# One instance per job: if the previous run is still going (stuck on a DB lock,
# a slow API, a long timelapse), skip this tick rather than stack another node
# process on top of it.
mkdir -p cron/.locks state/job-status
STATUS="state/job-status/$NAME"
exec 9>"cron/.locks/$NAME.lock"
if ! flock -n 9; then
  echo "skipped: previous $NAME run still in progress" >> "$LOG"
  date +%s >"$STATUS.skip" || true
  exit 0
fi

# Job status for bin/export-metrics.js (docs/MONITORING.md):
#   <job>.last  "<start> <end> <exit>" (epoch s) for the latest finished run
#   <job>.ok    end time of the latest successful run
#   <job>.skip  time of the latest lock-held skip
# Written via a temp file + rename so the exporter never reads a partial line.
START=$(date +%s)

set +e
# 9>&- keeps the lock fd out of node, so an orphaned grandchild (chromium,
# ffmpeg) can't hold the lock after the job exits.
/usr/bin/node "$SCRIPT" "$@" >> "$LOG" 2>&1 9>&-
rc=$?

END=$(date +%s)
# Status is best-effort: a write failure must never change the job's exit code.
{ echo "$START $END $rc" >"$STATUS.last.tmp" && mv "$STATUS.last.tmp" "$STATUS.last"; } || true
if [ "$rc" -eq 0 ]; then
  { echo "$END" >"$STATUS.ok.tmp" && mv "$STATUS.ok.tmp" "$STATUS.ok"; } || true
fi

exit $rc
