#!/usr/bin/env bash
# Turns on the AI service's LLM features on the EC2 instance:
#   - llama3.2:3b on Ollama on this machine: the small tier of the parser, and the
#     embeddings (nomic-embed-text) for the semantic cache
#   - gpt-4o-mini through OpenAI: the frontier tier (hard requests) and the debate
#     (the Auditor's objection, the round-2 answers and votes, the explanation)
# Run it from the repo on the instance, after start.sh has run once:
#   bash deploy/aws/llm.sh                    asks for the OpenAI key once (hidden) and keeps it in .env
#   DEBATE=ollama bash deploy/aws/llm.sh      llama writes the debate instead of gpt-4o-mini (minutes per request on this CPU)
#   bash deploy/aws/llm.sh off                back to the rule-based defaults (Ollama stays installed)
# Safe to run again. The key only ever goes into .env, which git ignores.
set -euo pipefail
cd "$(dirname "$0")/../.."

step() { printf '\n==> %s\n' "$*"; }
setenv() {  # setenv KEY VALUE: replace the line in .env, or add it
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
}
AI="ai-service ai-parser ai-chair ai-matching ai-risk ai-fairness"

[ -f .env ] || { echo "No .env here: run deploy/aws/setup.sh and start.sh first"; exit 1; }
chmod 600 .env

if [ "${1:-}" = "off" ]; then
  step "LLM features off"
  for k in LLM_PROVIDER LLM_FRONTIER_PROVIDER; do setenv "$k" none; done
  for k in LLM_ROUTING SEMANTIC_CACHE LLM_DEBATE; do setenv "$k" off; done
  docker compose up -d $AI
  echo "Rule-based again. The OpenAI key stays in .env; delete the OPENAI_API_KEY line to remove it."
  exit 0
fi

DEBATE="${DEBATE:-openai}"
MODEL="${MODEL:-llama3.2:3b}"

step "Ollama"
if ! command -v ollama >/dev/null; then
  curl -fsSL https://ollama.com/install.sh | sh
fi
# Containers reach Ollama through the Docker bridge (host.docker.internal), so it has to
# listen beyond 127.0.0.1. Port 11434 must stay closed in the security group (only 22, 80
# and 443 are open). Models stay loaded: a cold load takes longer than the parse deadline.
sudo mkdir -p /etc/systemd/system/ollama.service.d
printf '[Service]\nEnvironment="OLLAMA_HOST=0.0.0.0:11434"\nEnvironment="OLLAMA_KEEP_ALIVE=-1"\nEnvironment="OLLAMA_MAX_LOADED_MODELS=2"\n' \
  | sudo tee /etc/systemd/system/ollama.service.d/staybook.conf >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now ollama
sudo systemctl restart ollama
until curl -fsS localhost:11434/api/tags >/dev/null; do sleep 2; done
ollama pull "$MODEL"
ollama pull nomic-embed-text

step "OpenAI key"
KEY="$(grep '^OPENAI_API_KEY=' .env | cut -d= -f2- || true)"
if [ -z "$KEY" ]; then
  read -rsp "Paste the OpenAI API key (starts with sk-; nothing is shown): " KEY; echo
  [ -n "$KEY" ] || { echo "No key given"; exit 1; }
  setenv OPENAI_API_KEY "$KEY"
fi
# Listing the models costs nothing and proves the key works.
code="$(curl -s -o /dev/null -w '%{http_code}' https://api.openai.com/v1/models -H "Authorization: Bearer $KEY")"
[ "$code" = 200 ] || { echo "OpenAI refused the key (HTTP $code). Check it, then: sed -i '/^OPENAI_API_KEY=/d' .env and run this again"; exit 1; }
echo "Key accepted"

step "Settings in .env"
setenv LLM_PROVIDER ollama
setenv LLM_MODEL "$MODEL"
setenv LLM_TIMEOUT_S 60          # a CPU-only parse; on timeout the parser falls back to its rules
setenv PARSE_DEADLINE_S 90       # above LLM_TIMEOUT_S, so the Chair waits for that fallback
setenv LLM_ROUTING on
setenv LLM_FRONTIER_PROVIDER openai
setenv LLM_FRONTIER_MODEL gpt-4o-mini
setenv LLM_FRONTIER_TIMEOUT_S 25
setenv OPENAI_BASE_URL ""
setenv SEMANTIC_CACHE on
setenv SEMANTIC_CACHE_EMBED_MODEL nomic-embed-text
setenv LLM_DEBATE on
setenv LLM_DEBATE_PROVIDER "$DEBATE"
if [ "$DEBATE" = openai ]; then setenv LLM_DEBATE_MODEL gpt-4o-mini; else setenv LLM_DEBATE_MODEL "$MODEL"; fi

step "Warm the models (the first load is slow on this CPU)"
curl -fsS localhost:11434/api/generate -d "{\"model\":\"$MODEL\",\"prompt\":\"ok\",\"stream\":false}" >/dev/null
curl -fsS localhost:11434/api/embed -d '{"model":"nomic-embed-text","input":"ok"}' >/dev/null

step "Restart the AI containers with the new settings"
docker compose up -d $AI
sleep 10
docker compose exec -T ai-parser python - <<'PY'
import httpx
from app import config
print("ollama from the containers:", httpx.get(config.LLM_BASE_URL + "/api/tags", timeout=10).status_code)
print("parser:", config.LLM_PROVIDER, config.LLM_MODEL, "| routing:", config.LLM_ROUTING, "| frontier:",
      config.LLM_FRONTIER_PROVIDER, config.LLM_FRONTIER_MODEL, "| cache:", config.SEMANTIC_CACHE,
      "| debate:", config.LLM_DEBATE, config.LLM_DEBATE_PROVIDER, config.LLM_DEBATE_MODEL)
PY

step "Done. Check it with: AI_STREAM_TIMEOUT_MS=300000 npm run smoke:ai"
