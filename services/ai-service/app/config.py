import os
from pathlib import Path

KAFKA_BROKERS = os.getenv("KAFKA_BROKERS", "localhost:9094")
KAFKA_ENABLED = os.getenv("KAFKA_ENABLED", "true").lower() == "true"
# false = in-memory task store (offline tests only: agents are separate processes and cannot see it)
MONGO_ENABLED = os.getenv("MONGO_ENABLED", "true").lower() == "true"
MONGO_URL = os.getenv("MONGO_URL", "mongodb://localhost:27018")
MONGO_DB = os.getenv("MONGO_DB", "airbnb")
CONFIG_VERSION = os.getenv("AI_CONFIG_VERSION", "matcher-v1")
JWT_SECRET = os.getenv("JWT_SECRET", "change-me-dev-secret")

STREAM_POLL_S = float(os.getenv("STREAM_POLL_S", "0.25"))

# Below the gateway's 3 s proxy timeout, so a Kafka outage returns 503 from here
PUBLISH_TIMEOUT_S = float(os.getenv("PUBLISH_TIMEOUT_S", "2"))

# LLM-written debate (agents/llm_debate.py): round-2 answers and votes, the Fairness
# Auditor's objection and the explanation. Off = the formula debate, fully deterministic.
LLM_DEBATE = os.getenv("LLM_DEBATE", "off").strip().lower() == "on"
LLM_DEBATE_PROVIDER = os.getenv("LLM_DEBATE_PROVIDER", "ollama").strip().lower()
LLM_DEBATE_MODEL = os.getenv("LLM_DEBATE_MODEL", os.getenv("LLM_MODEL", "llama3.2:3b"))
LLM_DEBATE_TIMEOUT_S = float(os.getenv("LLM_DEBATE_TIMEOUT_S", "120"))  # one call; on timeout the agent uses the formula

# Debate deadlines (API doc §11). A local model answers the three agents one after the
# other, so the LLM debate needs longer rounds.
ROUND0_DEADLINE_S = float(os.getenv("ROUND0_DEADLINE_S", "60" if LLM_DEBATE else "20"))
ROUND2_DEADLINE_S = float(os.getenv("ROUND2_DEADLINE_S", "300" if LLM_DEBATE else "15"))
PARSE_DEADLINE_S = float(os.getenv("PARSE_DEADLINE_S", "30"))
# Last resort: a task still open after this long is closed, whatever went wrong.
TASK_DEADLINE_S = float(os.getenv("TASK_DEADLINE_S", "480" if LLM_DEBATE else "120"))
SWEEP_INTERVAL_S = float(os.getenv("SWEEP_INTERVAL_S", "0.5"))
# Plan step 6. Empty = skip the check and say so in limitations.
PROPERTY_SERVICE_URL = os.getenv("PROPERTY_SERVICE_URL", "")
MAX_OPEN_TASKS_PER_USER = int(os.getenv("MAX_OPEN_TASKS_PER_USER", "3"))

# Optional LLM (app/llm.py). "none" = deterministic, no model needed.
LLM_PROVIDER = os.getenv("LLM_PROVIDER", "none").strip().lower()
LLM_MODEL = os.getenv("LLM_MODEL", "llama3.2:3b")
LLM_BASE_URL = os.getenv("LLM_BASE_URL", "http://localhost:11434")
LLM_TIMEOUT_S = float(os.getenv("LLM_TIMEOUT_S", "15"))  # on timeout the parser falls back to rules
LLM_PRICES = os.getenv("LLM_PRICES", "")  # JSON {"model": [usd_in_per_mtok, usd_out_per_mtok]}, adds to app/llm.py PRICES

# Model routing (agents/routing.py): rules only, the small model, or the frontier model,
# per request. Off = every request goes to LLM_PROVIDER, as before.
LLM_ROUTING = os.getenv("LLM_ROUTING", "off").strip().lower() == "on"
LLM_FRONTIER_PROVIDER = os.getenv("LLM_FRONTIER_PROVIDER", "none").strip().lower()
LLM_FRONTIER_MODEL = os.getenv("LLM_FRONTIER_MODEL", "claude-opus-5-5")
LLM_FRONTIER_TIMEOUT_S = float(os.getenv("LLM_FRONTIER_TIMEOUT_S", "25"))
# OpenAI (provider "openai", for the frontier tier or the debate). The key is only read
# from the environment: never put it in a committed file.
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")
OPENAI_MODEL = os.getenv("OPENAI_MODEL", "gpt-4o-mini")
OPENAI_DEFAULT_URL = "https://api.openai.com/v1"
OPENAI_BASE_URL = os.getenv("OPENAI_BASE_URL", "") or OPENAI_DEFAULT_URL

# Semantic cache of LLM parses (agents/semantic_cache.py). Only used when an LLM is on.
SEMANTIC_CACHE = os.getenv("SEMANTIC_CACHE", "off").strip().lower() == "on"
SEMANTIC_CACHE_THRESHOLD = float(os.getenv("SEMANTIC_CACHE_THRESHOLD", "0.9"))
# Ollama embedding model; empty = a local hashed bag-of-words vector, no model needed.
SEMANTIC_CACHE_EMBED_MODEL = os.getenv("SEMANTIC_CACHE_EMBED_MODEL", "")

# contracts/ lives at the repo root locally, /app/contracts in Docker
CONTRACTS_DIR = Path(os.getenv("CONTRACTS_DIR", Path(__file__).resolve().parents[3] / "contracts"))

# data/ lives at the repo root locally, /app/data in Docker
PROPERTY_POOL_PATH = Path(os.getenv("PROPERTY_POOL_PATH", CONTRACTS_DIR.parent / "data" / "property-pool-200.json"))
