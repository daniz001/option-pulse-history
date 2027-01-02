#!/usr/bin/env bash
# Saves this hour, then stays and saves each next hour at five past, for up to HOURS_TO_STAY hours.
# GitHub starts the schedule only about every 7 hours, and a job may last at most 6.
set -uo pipefail
end=$(( $(date +%s) + ${HOURS_TO_STAY:-5} * 3600 + 1800 ))
failed=0
while :; do
  saved=no
  for wait in 0 60 300; do
    sleep "$wait"
    if bash scripts/save-snapshot.sh; then saved=yes; break; fi
  done
  if [ "$saved" = no ]; then echo "::warning::$(date -u +'%Y-%m-%d %H:00') UTC was not saved"; failed=1; fi
  now=$(date +%s)
  next=$(( (now / 3600 + 1) * 3600 + 300 ))
  if [ "$next" -gt "$end" ]; then break; fi
  sleep $(( next - now ))
done
exit "$failed"   # a missed hour shows the run as failed, after the other hours were saved
