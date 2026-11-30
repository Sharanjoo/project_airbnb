"""Optional LLMs for the request parser. Nothing else in the service knows which
provider is used: to add one, write a class with complete() and list it in PROVIDERS.
With LLM_PROVIDER=none the system is fully deterministic.

Two tiers (agents/routing.py picks one per request when LLM_ROUTING=on):
  small     LLM_PROVIDER / LLM_MODEL, a local Ollama model by default
  frontier  LLM_FRONTIER_PROVIDER / LLM_FRONTIER_MODEL, Claude by default; off unless
            LLM_FRONTIER_PROVIDER is set and its credentials are available

complete() returns (data, usage); usage has the provider's own token counts."""
import json

import httpx

from . import config


class LLMError(Exception):
    """The provider is down, slow, refused, or returned something that is not JSON."""


# US dollars per million tokens (input, output), list prices. Local models cost no
# money per token, which is the point of the small tier. Used for the cost comparison
# in bench/compare.py; override with LLM_PRICES='{"model": [in, out]}'.
PRICES = {
    "claude-opus-5-5": (4.00, 20.00),
    "claude-sonnet-5-5": (2.00, 10.00),
    "claude-haiku-5-5": (0.10, 0.50),
    "llama3.2:3b": (0.0, 0.0),
    **{k: tuple(v) for k, v in json.loads(config.LLM_PRICES or "{}").items()},
}


def cost_usd(model: str, prompt_tokens: int, completion_tokens: int) -> float | None:
    """None when the model has no known price."""
    if model not in PRICES:
        return None
    pin, pout = PRICES[model]
    return round((prompt_tokens * pin + completion_tokens * pout) / 1_000_000, 8)


def _usage(model: str, prompt_tokens, completion_tokens) -> dict:
    p, c = int(prompt_tokens or 0), int(completion_tokens or 0)
    return {"model": model, "prompt_tokens": p, "completion_tokens": c, "cost_usd": cost_usd(model, p, c)}


class OllamaProvider:
    name = "ollama"

    def __init__(self, model: str | None = None, timeout_s: float | None = None):
        self.model = model or config.LLM_MODEL
        self.timeout_s = timeout_s or config.LLM_TIMEOUT_S

    async def complete(self, system: str, user: str, schema: dict) -> tuple[dict, dict]:
        body = {"model": self.model, "stream": False, "format": schema, "options": {"temperature": 0, "seed": 42},
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        try:
            async with httpx.AsyncClient(timeout=self.timeout_s) as client:
                r = await client.post(f"{config.LLM_BASE_URL.rstrip('/')}/api/chat", json=body)
                r.raise_for_status()
                reply = r.json()
                data = json.loads(reply["message"]["content"])
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, KeyError, TypeError) as exc:
            raise LLMError(f"{type(exc).__name__}: {exc}") from exc
        if not isinstance(data, dict):
            raise LLMError("response is not a JSON object")
        return data, _usage(self.model, reply.get("prompt_eval_count"), reply.get("eval_count"))

    async def complete_json(self, system: str, user: str, schema: dict) -> dict:
        return (await self.complete(system, user, schema))[0]


def strict_schema(schema):
    """The same JSON schema with additionalProperties: false on every object, which
    Claude's structured outputs require."""
    if isinstance(schema, dict):
        out = {k: strict_schema(v) for k, v in schema.items()}
        if out.get("type") == "object":
            out["additionalProperties"] = False
        return out
    if isinstance(schema, list):
        return [strict_schema(v) for v in schema]
    return schema


class AnthropicProvider:
    """Claude through the official SDK. Credentials come from the environment
    (ANTHROPIC_API_KEY or an `ant auth login` profile); nothing is stored here."""
    name = "anthropic"

    def __init__(self, model: str | None = None):
        import anthropic  # only needed when this tier is switched on

        self.anthropic = anthropic
        self.model = model or config.LLM_FRONTIER_MODEL
        self.client = anthropic.AsyncAnthropic(timeout=config.LLM_FRONTIER_TIMEOUT_S, max_retries=1)

    async def complete(self, system: str, user: str, schema: dict) -> tuple[dict, dict]:
        a = self.anthropic
        try:
            # Extraction is easy work: low effort keeps thinking short. The server-side
            # fallback re-runs a refused request on another model inside the same call.
            msg = await self.client.beta.messages.create(
                model=self.model, max_tokens=4000, system=system, messages=[{"role": "user", "content": user}],
                output_config={"effort": "low", "format": {"type": "json_schema", "schema": strict_schema(schema)}},
                betas=["server-side-fallback-2026-07-01"], fallbacks="default")
        except a.RateLimitError as exc:
            raise LLMError(f"rate limited: {exc.message}") from exc
        except a.APIStatusError as exc:
            raise LLMError(f"HTTP {exc.status_code}: {exc.message}") from exc
        except a.APIConnectionError as exc:
            raise LLMError(f"connection: {exc}") from exc
        if msg.stop_reason == "refusal":
            raise LLMError("the model declined the request")
        text = next((b.text for b in msg.content if b.type == "text"), None)
        try:
            data = json.loads(text or "")
        except ValueError as exc:
            raise LLMError("response is not JSON") from exc
        if not isinstance(data, dict):
            raise LLMError("response is not a JSON object")
        return data, _usage(msg.model, msg.usage.input_tokens, msg.usage.output_tokens)

    async def complete_json(self, system: str, user: str, schema: dict) -> dict:
        return (await self.complete(system, user, schema))[0]


PROVIDERS = {"ollama": OllamaProvider, "anthropic": AnthropicProvider}
OFF = ("", "none", "mock", "deterministic")


def get_provider():
    """The small-tier provider, or None for deterministic mode."""
    name = config.LLM_PROVIDER
    if name in OFF:
        return None
    if name not in PROVIDERS:
        raise ValueError(f"unknown LLM_PROVIDER {name!r}, use none or one of {sorted(PROVIDERS)}")
    return PROVIDERS[name]()


def get_frontier():
    """The frontier-tier provider, or None when it is not configured or cannot start
    (for example no API key). The router then sends those requests to the small tier."""
    name = config.LLM_FRONTIER_PROVIDER
    if name in OFF:
        return None
    if name not in PROVIDERS:
        raise ValueError(f"unknown LLM_FRONTIER_PROVIDER {name!r}, use none or one of {sorted(PROVIDERS)}")
    try:
        return PROVIDERS[name](config.LLM_FRONTIER_MODEL)
    except Exception:  # noqa: BLE001 - missing package or credentials: run without this tier
        return None


def get_debater():
    """The model that writes the debate (LLM_DEBATE=on), or None for the formula debate.
    Ollama by default; anthropic only when it is named and has credentials."""
    if not config.LLM_DEBATE:
        return None
    name = config.LLM_DEBATE_PROVIDER
    if name not in PROVIDERS:
        raise ValueError(f"unknown LLM_DEBATE_PROVIDER {name!r}, use one of {sorted(PROVIDERS)}")
    if name == "ollama":
        return OllamaProvider(config.LLM_DEBATE_MODEL, config.LLM_DEBATE_TIMEOUT_S)
    return PROVIDERS[name](config.LLM_DEBATE_MODEL)


async def complete(provider, system: str, user: str, schema: dict) -> tuple[dict, dict]:
    """(data, usage) from any provider; one with only complete_json() reports no usage."""
    if hasattr(provider, "complete"):
        return await provider.complete(system, user, schema)
    return await provider.complete_json(system, user, schema), {}
