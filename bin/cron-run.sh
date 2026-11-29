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
mkdir -p cron/.locks
exec 9>"cron/.locks/$NAME.lock"
if ! flock -n 9; then
  echo "skipped: previous $NAME run still in progress" >> "$LOG"
  exit 0
fi

set +e
# 9>&- keeps the lock fd out of node, so an orphaned grandchild (chromium,
# ffmpeg) can't hold the lock after the job exits.
/usr/bin/node "$SCRIPT" "$@" >> "$LOG" 2>&1 9>&-
rc=$?

exit $rc
