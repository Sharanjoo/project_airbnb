"""The OpenAI provider (gpt-4o-mini as the frontier tier or the debate model). Every test
answers from a fake HTTP server, so no key is needed and nothing is paid for."""
import asyncio
import json
from datetime import date

import httpx
import pytest

from agents.parsing import parse_request
from app import config, llm
from app.llm import LLMError, OpenAIProvider
from app.pool import load_pool

POOL = load_pool()
TODAY = date(2026, 11, 24)
HARD = "We want a big house by the beach for the family, not too far, but not in a city either. Somewhere calm."


def server(content=None, status=200, seen=None, refusal=None, usage=None):
    """A fake /chat/completions that records each request and answers with `content`."""
    def handle(request: httpx.Request):
        if seen is not None:
            seen.append({"url": str(request.url), "auth": request.headers.get("authorization"), "body": json.loads(request.content)})
        if status != 200:
            return httpx.Response(status, json={"error": {"message": "nope"}})
        message = {"role": "assistant", "content": content if isinstance(content, str) else json.dumps(content), "refusal": refusal}
        return httpx.Response(200, json={"model": "gpt-4o-mini-2024-07-18", "choices": [{"message": message}],
                                         "usage": usage or {"prompt_tokens": 1000, "completion_tokens": 100}})
    return httpx.MockTransport(handle)


@pytest.fixture
def key(monkeypatch):
    monkeypatch.setattr(config, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(config, "OPENAI_BASE_URL", config.OPENAI_DEFAULT_URL)


def call(provider, schema=None):
    return asyncio.run(provider.complete("system text", "user text", schema or {"type": "object"}))


def test_sends_the_schema_and_key_and_prices_by_the_requested_model(key):
    seen = []
    schema = {"type": "object", "properties": {"city": {"type": "string"}}}
    data, usage = call(OpenAIProvider("gpt-4o-mini", transport=server({"city": "Oakland"}, seen=seen)), schema)
    assert data == {"city": "Oakland"}
    req = seen[0]
    assert req["url"] == "https://api.openai.com/v1/chat/completions" and req["auth"] == "Bearer sk-test"
    assert req["body"]["model"] == "gpt-4o-mini" and req["body"]["temperature"] == 0
    assert req["body"]["response_format"]["json_schema"]["schema"] == schema
    assert [m["role"] for m in req["body"]["messages"]] == ["system", "user"]
    # 1,000 tokens in at $0.15/M and 100 out at $0.60/M
    assert usage == {"model": "gpt-4o-mini", "prompt_tokens": 1000, "completion_tokens": 100, "cost_usd": pytest.approx(0.00021)}


@pytest.mark.parametrize("transport, message", [
    (server(status=429), "out of credit"),
    (server(status=401), "HTTPStatusError"),
    (server("not json"), "JSONDecodeError"),
    (server([1, 2]), "not a JSON object"),
    (server({}, refusal="I can't help with that"), "declined"),
])
def test_failures_become_llm_errors(key, transport, message):
    with pytest.raises(LLMError, match=message):
        call(OpenAIProvider(transport=transport))


def test_without_a_key_it_does_not_start(monkeypatch):
    monkeypatch.setattr(config, "OPENAI_API_KEY", "")
    monkeypatch.setattr(config, "OPENAI_BASE_URL", config.OPENAI_DEFAULT_URL)
    with pytest.raises(LLMError, match="OPENAI_API_KEY"):
        OpenAIProvider()
    # the frontier tier is then off (the router uses the small model) ...
    monkeypatch.setattr(config, "LLM_FRONTIER_PROVIDER", "openai")
    assert llm.get_frontier() is None
    # ... and the agents still start, with the formula debate
    monkeypatch.setattr(config, "LLM_DEBATE", True)
    monkeypatch.setattr(config, "LLM_DEBATE_PROVIDER", "openai")
    assert llm.get_debater() is None


def test_a_compatible_server_needs_no_key(monkeypatch):
    monkeypatch.setattr(config, "OPENAI_API_KEY", "")
    monkeypatch.setattr(config, "OPENAI_BASE_URL", "http://localhost:11434/v1/")
    seen = []
    call(OpenAIProvider("llama3.2:3b", transport=server({}, seen=seen)))
    assert seen[0]["url"] == "http://localhost:11434/v1/chat/completions" and seen[0]["auth"] is None


def test_frontier_and_debate_pick_it_up_from_the_config(key, monkeypatch):
    monkeypatch.setattr(config, "LLM_FRONTIER_PROVIDER", "openai")
    monkeypatch.setattr(config, "LLM_FRONTIER_MODEL", "gpt-4o-mini")
    assert isinstance(llm.get_frontier(), OpenAIProvider) and llm.get_frontier().model == "gpt-4o-mini"
    monkeypatch.setattr(config, "LLM_DEBATE", True)
    monkeypatch.setattr(config, "LLM_DEBATE_PROVIDER", "openai")
    monkeypatch.setattr(config, "LLM_DEBATE_MODEL", "gpt-4o-mini")
    d = llm.get_debater()
    assert isinstance(d, OpenAIProvider) and d.timeout_s == config.LLM_DEBATE_TIMEOUT_S


def test_a_hard_request_goes_to_gpt_and_its_answer_is_still_grounded(key):
    """Routing sends the hard request to the frontier tier (OpenAI here), and the bigger
    model gets no say the guest did not give: values its quotes do not back are dropped."""
    reply = {"city": {"value": "Santa Cruz", "quote": "by the beach"}, "amenities": [{"value": "pool", "quote": "big house"}]}
    seen = []
    big = OpenAIProvider("gpt-4o-mini", transport=server(reply, seen=seen))

    class Small:
        model, calls = "llama3.2:3b", 0

        async def complete(self, *a):
            Small.calls += 1
            return {}, {}

    out = asyncio.run(parse_request({"request_text": HARD}, POOL, today=TODAY, provider=Small(), frontier=big, routing=True))
    assert out["route"]["tier"] == "frontier" and len(seen) == 1 and Small.calls == 0
    assert out["usage"]["model"] == "gpt-4o-mini" and out["usage"]["cost_usd"] > 0
    assert out["requirements"]["amenities"] == []  # "big house" does not say pool
    assert out["requirements"]["city"] is None  # "by the beach" does not name Santa Cruz
