"""Model routing, the semantic cache, token cost, and versioned matching weights."""
import asyncio
from datetime import date

import pytest
from fastapi.testclient import TestClient

from agents.parsing import parse_request, parse_text
from agents.routing import gaps, route
from agents.scoring import MATCH_WEIGHTS, check_weights, matching, matching_score
from agents.semantic_cache import HashEmbedder, MemoryCacheStore, SemanticCache, cosine, signature, supported
from app.llm import LLMError, cost_usd, strict_schema
from app.main import app, bus, store
from app.pool import load_pool
from app.store import FIRST_VERSION

POOL = load_pool()
TODAY = date(2026, 11, 24)


class Recorder:
    """A provider that answers from a table and counts its calls."""

    def __init__(self, name, reply, model="m"):
        self.name, self.reply, self.model, self.calls = name, reply, model, 0

    async def complete(self, system, user, schema):
        self.calls += 1
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply, {"model": self.model, "prompt_tokens": 300, "completion_tokens": 40, "cost_usd": cost_usd(self.model, 300, 40)}


def found(text):
    f, _, refused = parse_text(text, POOL, TODAY)
    return f, refused


def tier(text, frontier=True):
    f, refused = found(text)
    return route(text, f, refused, frontier_available=frontier)["tier"]


# ------------------------------------------------------------------ routing
def test_requests_the_rules_fully_read_never_reach_a_model():
    assert tier("two nights in San Jose under $250 with parking") == "rules"
    assert tier("Oakland for 4 people with wifi") == "rules"


def test_one_gap_goes_to_the_small_model():
    assert tier("somewhere in San Jose for a cheap stay") == "small"   # price word, no amount
    assert gaps("a place to cook in Oakland", *found("a place to cook in Oakland")) == ["amenity:kitchen"]


def test_hard_requests_go_to_the_frontier_model_unless_it_is_off():
    text = ("We are a big family, not sure how many yet, and we want somewhere we can cook and swim, "
            "but not too pricey unless the reviews are great. Close to the city if possible.")
    assert tier(text) == "frontier"
    assert tier(text, frontier=False) == "small"
    f, refused = found(text)
    assert "frontier tier off" in route(text, f, refused, frontier_available=False)["reason"]


def run(text, **kw):
    return asyncio.run(parse_request({"request_text": text}, POOL, today=TODAY, **kw))


def test_routed_parse_calls_only_the_chosen_tier_and_records_it():
    small = Recorder("small", {"amenities": [{"value": "kitchen", "quote": "cook"}]}, "llama3.2:3b")
    big = Recorder("big", {"amenities": []}, "claude-opus-5-5")
    out = run("a place to cook in Oakland", provider=small, frontier=big, routing=True)
    assert (small.calls, big.calls) == (1, 0) and out["route"]["tier"] == "small" and out["provider"] == "small"
    assert out["requirements"]["amenities"] == ["kitchen"] and out["usage"]["prompt_tokens"] == 300
    out = run("two nights in San Jose under $250 with parking", provider=small, frontier=big, routing=True)
    assert (small.calls, big.calls) == (1, 0) and out["route"]["tier"] == "rules" and out["provider"] == "deterministic"


def test_a_frontier_answer_is_still_grounded():
    big = Recorder("big", {"city": {"value": "Santa Cruz", "quote": "by the beach"}, "amenities": [{"value": "pool", "quote": "big house"}]})
    text = "We want a big house by the beach for the family, not too far, but not in a city either. Somewhere calm."
    out = run(text, provider=Recorder("small", {}), frontier=big, routing=True)
    assert out["route"]["tier"] == "frontier" and big.calls == 1
    assert out["requirements"]["city"] is None and out["requirements"]["amenities"] == []


def test_routing_off_keeps_the_old_behaviour():
    small = Recorder("small", {})
    out = run("two nights in San Jose under $250 with parking", provider=small)
    assert small.calls == 1 and out["route"]["reason"] == "routing off"


def test_llm_error_falls_back_to_rules():
    out = run("a place to cook in Oakland", provider=Recorder("small", LLMError("down")), routing=True)
    assert out["fallback"] == "llm_error" and out["requirements"]["city"] == "Oakland"


# -------------------------------------------------------------------- cache
def cache():
    return SemanticCache(MemoryCacheStore(), HashEmbedder(), threshold=0.6)


def test_a_reworded_request_is_a_cache_hit():
    c, small = cache(), Recorder("small", {"amenities": [{"value": "kitchen", "quote": "cook"}]})
    first = run("a place to cook in Oakland for the weekend", provider=small, cache=c)
    again = run("place to cook in Oakland this weekend", provider=small, cache=c)
    assert small.calls == 1 and first["cache"]["status"] == "miss" and again["cache"]["status"] == "hit"
    assert again["provider"] == "semantic-cache" and again["requirements"]["amenities"] == ["kitchen"] and again["usage"] is None
    assert c.store.docs[0]["hits"] == 1 and "vector" not in again["cache"]


def test_different_numbers_never_share_an_entry():
    c, small = cache(), Recorder("small", {"guests": {"value": 2, "quote": "2 of us"}})
    run("a cosy place in Oakland, 2 of us", provider=small, cache=c)
    out = run("a cosy place in Oakland, 4 of us", provider=small, cache=c)
    assert small.calls == 2 and out["cache"]["status"] == "miss"


def test_a_negation_changes_the_signature():
    a, r1 = found("Oakland with a pool")
    b, r2 = found("Oakland, no pool")
    assert signature("Oakland with a pool", a, r1) != signature("Oakland, no pool", b, r2)


def test_cached_values_must_be_backed_by_the_new_text():
    assert supported({"guests": 2, "amenities": ["kitchen"]}, "2 of us, somewhere to cook")
    assert not supported({"guests": 2}, "a few of us")
    assert not supported({"city": "Oakland"}, "somewhere near the water")
    assert not supported({"amenities": ["pool"]}, "somewhere to cook")


def test_hashed_embedding_is_stable_and_similar_for_rewordings():
    e = HashEmbedder()
    a, b, c = (asyncio.run(e.embed(t)) for t in ("quiet flat in Oakland", "a quiet flat in oakland", "loud party house"))
    assert a == asyncio.run(e.embed("quiet flat in Oakland")) and cosine(a, b) > cosine(a, c)


# --------------------------------------------------------------- llm costs
def test_cost_uses_list_prices():
    assert cost_usd("claude-opus-5-5", 1_000_000, 1_000_000) == 24.0
    assert cost_usd("claude-haiku-5-5", 1000, 100) == pytest.approx(0.00015)
    assert cost_usd("llama3.2:3b", 5000, 500) == 0 and cost_usd("unknown", 1, 1) is None


def test_strict_schema_closes_every_object():
    s = strict_schema({"type": "object", "properties": {"a": {"anyOf": [{"type": "null"}, {"type": "object", "properties": {}}]}}})
    assert s["additionalProperties"] is False and s["properties"]["a"]["anyOf"][1]["additionalProperties"] is False


# ------------------------------------------------------------ weights/versions
def test_weights_are_validated():
    assert check_weights({"price": 0.25, "capacity": 0.3, "rating": 0.3, "extras": 0.15})["price"] == 0.25
    for bad in ({"price": 1}, {**MATCH_WEIGHTS, "price": 2}, {k: 0 for k in MATCH_WEIGHTS}, {**MATCH_WEIGHTS, "price": True}):
        with pytest.raises(ValueError):
            check_weights(bad)


def test_weights_change_the_order_but_never_the_hard_constraints():
    req = {"city": "San Jose", "guests": 2, "price_max": 300}
    rating_only = {"price": 0, "capacity": 0, "rating": 1, "extras": 0}
    default, rated = matching(req, POOL), matching(req, POOL, rating_only)
    assert [i["property_id"] for i in default["ranked"]] != [i["property_id"] for i in rated["ranked"]]
    for out in (default, rated):  # banding: everything that meets the request still comes first
        assert all(i["reasons"][0] == "Meets every stated requirement" for i in out["ranked"][:min(10, out["eligible_count"])])
    p = POOL.properties[0]
    assert matching_score(p, req, POOL) == matching_score(p, req, POOL, weights=dict(MATCH_WEIGHTS))


OWNER = {"X-User-Id": "gst_0001", "X-User-Role": "guest"}
ADMIN = {"X-User-Id": "hst_admin_01", "X-User-Role": "admin"}
V2 = {"version_id": "matcher-v2", "parent_version": "matcher-v1", "description": "Less weight on price",
      "weights": {"price": 0.25, "capacity": 0.3, "rating": 0.3, "extras": 0.15}}


@pytest.fixture
def c():
    bus.sent.clear(), store.tasks.clear(), store.messages.clear(), store.feedback.clear()
    store.versions = {"matcher-v1": dict(FIRST_VERSION)}
    with TestClient(app) as client:
        yield client


def test_admin_creates_a_candidate_version_and_tasks_snapshot_its_weights(c):
    r = c.post("/ai/versions", headers=ADMIN, json=V2)
    assert r.status_code == 201 and r.json()["data"]["status"] == "candidate" and r.json()["data"]["weights"] == V2["weights"]
    assert c.post("/ai/versions", headers=ADMIN, json=V2).json()["error"]["details"][0]["issue"] == "already exists"
    t = c.post("/ai/requests", headers=OWNER, json={"request_text": "beach house", "config_version": "matcher-v2"}).json()["data"]
    assert store.tasks[t["task_id"]]["config"]["match_weights"] == V2["weights"]
    t = c.post("/ai/requests", headers=OWNER, json={"request_text": "beach house"}).json()["data"]
    assert store.tasks[t["task_id"]]["config"]["match_weights"] == MATCH_WEIGHTS  # promoted v1 has no weights: defaults
    # a candidate is not promotable before it is evaluated
    assert c.post("/ai/versions/matcher-v2/promote", headers=ADMIN, json={"reviewer_id": "hst_admin_01"}).status_code == 409


@pytest.mark.parametrize("body,status", [
    ({**V2, "weights": {"price": 1}}, 400), ({**V2, "parent_version": "nope"}, 400), ({**V2, "version_id": "Bad Id"}, 400),
    ({**V2, "extra": 1}, 400)])
def test_bad_versions_are_refused(c, body, status):
    assert c.post("/ai/versions", headers=ADMIN, json=body).status_code == status


def test_only_admins_create_versions(c):
    assert c.post("/ai/versions", headers=OWNER, json=V2).status_code == 403
    assert c.post("/ai/versions", json=V2).status_code == 401
