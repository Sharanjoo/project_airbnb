#!/usr/bin/env bash
# Rejected messages under load (spec §6.2): a booking load test with bad messages mixed in.
#
#   1. JMeter sends valid bookings through the gateway (RATE per second for DURATION s)
#   2. while it runs, rejects.js publishes COUNT malformed messages and COUNT invalid
#      envelopes straight to booking.requested
#   3. booking-e2e.js checks every accepted booking was still written exactly once
#   4. rejects.js counts the dead-letter records for the bad ones, per consumer group
#
#   bash tests/load/run-rejections.sh                   # 200/s for 30 s, 10 + 10 bad messages
#   RATE=50 COUNT=25 bash tests/load/run-rejections.sh
# Deletes the test data at the end. Local/dev only.
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a; . ./.env; set +a

RATE="${RATE:-200}"
DURATION="${DURATION:-30}"
COUNT="${COUNT:-10}"
RUN="rejects-$(date -u +%Y%m%dT%H%M%S)"
OUT="tests/load/results"

trap 'node tests/load/booking-setup.js --cleanup' EXIT
node tests/load/booking-setup.js --guests 100
{
  echo "run: rejected messages at $(date -u +%Y-%m-%dT%H:%M:%SZ) ($RUN)"
  echo "load: ${RATE} bookings/s for ${DURATION}s through the gateway; injected: ${COUNT} malformed + ${COUNT} invalid envelopes into booking.requested"
  echo "consumer groups on booking.requested: booking-worker-cg, messaging-cg, analytics-cg, notify-cg"
} | tee "$OUT/rejected-messages-run-info.txt"

jm() { jmeter -n -t tests/load/booking.jmx -Jsample_variables=idem -j "$OUT/jmeter.log" "$@"; }
jm -Jthreads=5 -Jduration=5 -Jrampup=1 -Jrate=300 -l "$OUT/rejects-warmup.jtl" > /dev/null 2>&1 || true
sleep 3

jtl="$OUT/rejects-load.jtl"
rm -f "$jtl"
jm -Jthreads=50 -Jduration="$DURATION" -Jrampup=5 -Jrate=$((RATE * 60)) -l "$jtl" > "$OUT/rejects-load.log" 2>&1 &
jmeter_pid=$!
sleep 6
node tests/load/rejects.js inject --run "$RUN" --count "$COUNT" --spread-s $((DURATION - 12))
wait "$jmeter_pid"

node tests/load/booking-e2e.js "$jtl" --label "$RUN-valid" --csv "$OUT/rejected-messages-valid-summary.csv" | tee -a "$OUT/rejected-messages-run-info.txt"
node tests/load/rejects.js count --run "$RUN" --expected $((COUNT * 2)) | tee -a "$OUT/rejected-messages-run-info.txt"
rm -f "$OUT/rejects-$RUN-traces.json"
