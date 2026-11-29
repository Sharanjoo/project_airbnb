#!/usr/bin/env bash
# Slide 5: AI recommendation throughput with 100 users, four configurations.
#
#   B             every request goes to the small model (LLM_ROUTING=off, SEMANTIC_CACHE=off)
#   B+S           + the semantic cache (SEMANTIC_CACHE=on, nomic-embed-text)
#   B+S+K         + Kafka consumer scaling: 3 replicas of the parser and of each analysis agent
#                 (matching, risk, fairness) share the 6 partitions of their topics. Messages are
#                 keyed by trace_id, so one request's messages stay on one replica; the Chair
#                 keeps its state in MongoDB and stays at 1.
#   B+S+K+Other   + model routing (LLM_ROUTING=on): requests the rules read fully skip the model
#
# Kafka carries every AI request in all four (the agents only talk through it), so K means
# scaling the Kafka consumers, not switching Kafka on.
#
#   bash tests/load/run-ai-configs.sh                  # all four, 100 users, 300 s each
#   CONFIGS="B B+S" DURATION=120 bash tests/load/run-ai-configs.sh
# Needs: jmeter, Ollama with llama3.2:3b and nomic-embed-text pulled.
# Leaves the AI services in their normal setup (rules only, 1 parser) and deletes the test data.
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a; . ./.env; set +a

THREADS="${THREADS:-100}"
DURATION="${DURATION:-300}"
CONFIGS="${CONFIGS:-B B+S B+S+K B+S+K+Other}"
OUT="tests/load/results"
RUN="ai-$(date -u +%Y%m%dT%H%M%S)"
COMPOSE=(docker compose -f docker-compose.yml -f tests/load/docker-compose.loadtest.yml -f tests/load/docker-compose.ai-loadtest.yml)
AI=(ai-service ai-parser ai-chair ai-matching ai-risk ai-fairness)
mongo() { docker compose exec -T mongo mongosh airbnb --quiet --eval "$1"; }

# A test-only Ollama with 4 parallel slots (see docker-compose.ai-loadtest.yml)
OLLAMA_BIN="$(command -v ollama || echo /Applications/Ollama.app/Contents/Resources/ollama)"
if ! curl -sf localhost:11435/api/version > /dev/null; then
  OLLAMA_HOST=127.0.0.1:11435 OLLAMA_NUM_PARALLEL=4 OLLAMA_KEEP_ALIVE=60m "$OLLAMA_BIN" serve > "$OUT/ollama-11435.log" 2>&1 &
  ollama_pid=$!
  for _ in $(seq 1 30); do curl -sf localhost:11435/api/version > /dev/null && break; sleep 1; done
fi

restore() {
  "${COMPOSE[@]:0:6}" up -d --no-deps --scale ai-parser=1 --scale ai-matching=1 --scale ai-risk=1 --scale ai-fairness=1 "${AI[@]}" > /dev/null 2>&1 || true
  node tests/load/booking-setup.js --cleanup || true
  mongo "db.ai_semantic_cache.deleteMany({ created_at: { \$gte: '$STARTED' } })" > /dev/null || true
  [ -n "${ollama_pid:-}" ] && kill "$ollama_pid" 2> /dev/null || true
}
STARTED="$(date -u +%Y-%m-%dT%H:%M:%S)"
trap restore EXIT

node tests/load/booking-setup.js --guests "$THREADS"
node tests/load/ai-requests.js
{
  echo "run: $RUN, $THREADS JMeter users, ${DURATION}s per configuration"
  echo "workload: each user submits one of 46 text requests (bench/requests.json), polls until the recommendation is ready, repeats"
  echo "model: llama3.2:3b on Ollama (4 parallel slots); pool: 10,000 listings; Kafka in every configuration"
} | tee "$OUT/ai-configs-run-info.txt"

for cfg in $CONFIGS; do
  case "$cfg" in
    B)            routing=off cache=off parsers=1 ;;
    B+S)          routing=off cache=on  parsers=1 ;;
    B+S+K)        routing=off cache=on  parsers=3 ;;
    B+S+K+Other)  routing=on  cache=on  parsers=3 ;;
    *) echo "unknown configuration $cfg"; exit 1 ;;
  esac
  echo "== $cfg: routing $routing, semantic cache $cache, $parsers replica(s) of parser and analysis agents"
  # wait for the previous configuration's tasks to finish, then start with an empty cache
  for _ in $(seq 1 120); do
    open=$(mongo "db.ai_tasks.countDocuments({ user_id: /^gst_lt_/, status: { \$in: ['QUEUED','PLANNING','ROUND_0','ROUND_1','ROUND_2','DECIDING'] } })")
    [ "$open" = "0" ] && break; sleep 5
  done
  mongo "db.ai_semantic_cache.deleteMany({ created_at: { \$gte: '$STARTED' } })" > /dev/null
  LLM_PROVIDER=ollama LLM_ROUTING=$routing SEMANTIC_CACHE=$cache \
    "${COMPOSE[@]}" up -d --no-deps --scale ai-parser="$parsers" --scale ai-matching="$parsers" \
    --scale ai-risk="$parsers" --scale ai-fairness="$parsers" "${AI[@]}" > /dev/null 2>&1
  sleep 20 # consumers rejoin their groups
  from="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  jtl="$OUT/ai-$cfg.jtl"; rm -f "$jtl"
  jmeter -n -t tests/load/ai.jmx -Jthreads="$THREADS" -Jduration="$DURATION" -Jrampup=10 \
    -l "$jtl" -j "$OUT/jmeter.log" > "$OUT/ai-$cfg.log" 2>&1
  to="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  node tests/load/ai-throughput.js "$jtl" --label "$cfg" --from "$from" --to "$to" \
    --users "$THREADS" --csv "$OUT/ai-configs-summary.csv" | tee -a "$OUT/ai-configs-run-info.txt"
done
