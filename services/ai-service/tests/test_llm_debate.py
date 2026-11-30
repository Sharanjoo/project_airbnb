"""The LLM-written debate (agents/llm_debate.py) with a fake model: what is accepted,
what is sent back for one revision, and when an agent falls back to the formula."""
import asyncio
import json

import pytest

from agents.debate import answer_and_vote, build_result, build_round1, count_votes, decide, known_refs
from agents.harness import check_vote
from agents.llm_debate import (NONE, PROMPT_VERSION, check_reply, llm_answer_and_vote, llm_concern, llm_explain, numbers_in,
                               vote_prompt)
from agents.scoring import RANKERS
from app.llm import LLMError
from app.pool import load_pool

from test_chair import Bus, fast, run  # noqa: F401  (fixtures)

POOL = load_pool()
REQ = {"city": "San Jose", "guests": 2, "price_max": 250, "amenities": ["parking"]}


class Fake:
    """A model that answers with reply(system, user, schema) and records every call."""
    name, model = "fake", "fake-1"

    def __init__(self, reply):
        self.reply, self.calls = reply, []

    async def complete(self, system, user, schema):
        self.calls.append(user)
        out = self.reply(system, user, schema)
        if isinstance(out, Exception):
            raise out
        return out, {"model": self.model, "prompt_tokens": 100, "completion_tokens": 20, "cost_usd": 0.0}


def round1(req=REQ):
    ops = {a: {"round": 0, **RANKERS[a](req, POOL)} for a in ("matching", "risk", "fairness")}
    return ops, build_round1("tsk_1", ops, req, POOL)


def honest(agent, r1, pick=None, words="It meets every stated requirement."):
    """A reply that answers every challenge and votes for pick (default: own first choice)."""
    mine = [c for c in r1["challenges"] if c["to_agent"] == agent]
    return {"answers": {c["challenge_id"]: words for c in mine},
            "vote": {"property_id": pick or r1["top_picks"][agent], "reason": words}}


def harness_ok(agent, r1, payload):
    msg = {"trace_id": "t", "entity": {"entity_id": "tsk_1"}, "actor_type": "agent", "actor_id": f"agent:{agent}",
           "payload": {**payload, "agent": agent}}
    return check_vote(msg, expected_trace_id="t", expected_task_id="tsk_1", round1=r1)


def vote(provider, agent, r1, req=REQ):
    return asyncio.run(llm_answer_and_vote(provider, agent, r1, req, POOL))


def test_prompt_has_only_the_options_and_my_challenges():
    _, r1 = round1()
    system, user, schema = vote_prompt("risk", r1, REQ, POOL)
    body = json.loads(user.split("\n", 1)[1].split("\n\n")[0])
    assert [o["property_id"] for o in body["options"]] == [o["property_id"] for o in r1["options"]]
    assert {c["challenge_id"] for c in body["challenges_to_you"]} == {c["challenge_id"] for c in r1["challenges"] if c["to_agent"] == "risk"}
    assert schema["properties"]["vote"]["properties"]["property_id"]["enum"] == [o["property_id"] for o in r1["options"]] + [NONE]
    assert "Review and Risk" in system and "Do not invent" in system


@pytest.mark.parametrize("agent", ["matching", "risk", "fairness"])
def test_a_good_reply_becomes_a_valid_vote(agent):
    ops, r1 = round1()
    p = vote(Fake(lambda *_: honest(agent, r1)), agent, r1)
    assert harness_ok(agent, r1, p) == []
    assert p["vote"]["choice"] == "keep" and p["vote"]["source"] == "llm"
    assert p["engine"]["mode"] == "llm" and p["engine"]["prompt_version"] == PROMPT_VERSION and not p["engine"]["revised"]
    assert set(p["vote"]["evidence_refs"]) <= known_refs(ops, r1)


def test_voting_for_another_option_is_a_switch_and_none_is_an_abstention():
    _, r1 = round1()
    other = next(o["property_id"] for o in r1["options"] if o["property_id"] != r1["top_picks"]["matching"])
    p = vote(Fake(lambda *_: honest("matching", r1, other)), "matching", r1)
    assert (p["vote"]["choice"], p["vote"]["property_id"]) == ("switch", other) and harness_ok("matching", r1, p) == []
    p = vote(Fake(lambda *_: honest("matching", r1, NONE, "None of these is acceptable.")), "matching", r1)
    assert p["vote"]["choice"] == "abstain" and harness_ok("matching", r1, p) == []
    assert count_votes({"matching": p["vote"]}, set(), ["matching"])[0]["abstain"] == 1


@pytest.mark.parametrize("bad", ["It is only $12 a night.", "prp_invented_0001 is better.", "Rated 9.7 by guests."])
def test_an_invented_fact_is_sent_back_once_then_accepted_when_fixed(bad):
    _, r1 = round1()
    replies = iter([honest("risk", r1, words=bad), honest("risk", r1)])
    fake = Fake(lambda *_: next(replies))
    p = vote(fake, "risk", r1)
    assert p["engine"]["mode"] == "llm" and p["engine"]["revised"] and p["engine"]["attempts"] == 2
    assert len(fake.calls) == 2 and "It has these problems" in fake.calls[1]
    assert p["engine"]["problems"] and bad not in json.dumps(p["responses"])


def test_two_bad_replies_or_a_model_error_fall_back_to_the_formula():
    _, r1 = round1()
    formula = answer_and_vote("fairness", r1, REQ, POOL)
    for fake in (Fake(lambda *_: honest("fairness", r1, words="Only $7.77 per night.")), Fake(lambda *_: LLMError("timeout"))):
        p = vote(fake, "fairness", r1)
        assert p["vote"]["source"] == "formula" and p["engine"]["mode"] == "formula" and p["engine"]["fallback"]
        assert p["vote"]["property_id"] == formula["vote"]["property_id"] and harness_ok("fairness", r1, p) == []
    assert len(fake.calls) == 1  # a model error is not retried: the agent falls back at once


def test_check_reply_rules():
    _, r1 = round1()
    _, user, _ = vote_prompt("matching", r1, REQ, POOL)
    good = honest("matching", r1)
    assert check_reply(good, "matching", r1, user) == []
    assert check_reply({**good, "answers": {}}, "matching", r1, user)  # a challenge left unanswered
    assert list(vote_prompt("matching", r1, REQ, POOL)[2]["properties"]) == ["answers", "vote"]  # argue, then vote
    assert check_reply({**good, "vote": {"property_id": "prp_gen_99999", "reason": "x"}}, "matching", r1, user)
    assert check_reply({**good, "vote": {"property_id": r1["top_picks"]["matching"], "reason": " "}}, "matching", r1, user)
    price = f"{POOL.by_id[r1['top_picks']['matching']]['nightly_price']:g}"
    ok = honest("matching", r1, words=f"It costs ${price} a night and fits the $250 budget.")
    assert check_reply(ok, "matching", r1, user) == []


def test_a_vote_for_a_stay_that_misses_a_requirement_is_sent_back():
    req = {"city": "San Jose", "guests": 4}
    _, r1 = round1(req)
    small = next((p for p in POOL.properties if p["city"] == "San Jose" and p["capacity"] < 4), None)
    r1 = {**r1, "options": r1["options"] + [{"property_id": small["property_id"], "scores": {}, "failures": ["capacity"],
                                            "risk_level": "low", "evidence_refs": [f"property:{small['property_id']}"]}]}
    _, user, _ = vote_prompt("matching", r1, req, POOL)
    problems = check_reply(honest("matching", r1, small["property_id"]), "matching", r1, user)
    assert any("misses capacity" in p for p in problems)
    assert check_reply(honest("matching", r1), "matching", r1, user) == []


def test_a_reason_may_not_say_a_stay_meets_everything_when_it_does_not():
    req = {"city": "San Francisco", "guests": 2, "price_max": 30}  # nothing meets this
    _, r1 = round1(req)
    assert all(o["failures"] for o in r1["options"])
    _, user, _ = vote_prompt("risk", r1, req, POOL)
    assert any("meets every requirement, but it misses" in p
               for p in check_reply(honest("risk", r1, words="It meets all the guest requirements."), "risk", r1, user))
    assert check_reply(honest("risk", r1, words="It is the closest match."), "risk", r1, user) == []


def test_numbers_are_compared_as_written():
    assert numbers_in("$250.00 a night, 4.80 stars, 15% less, 1,200 reviews") == {"250", "4.8", "15", "1200"}


def test_the_gap_between_two_prices_counts_as_grounded():
    _, r1 = round1()
    _, user, _ = vote_prompt("matching", r1, REQ, POOL)
    a, b = (POOL.by_id[o["property_id"]]["nightly_price"] for o in r1["options"][:2])
    ok = honest("matching", r1, words=f"It is ${abs(a - b):g} different in price from the other option.")
    assert check_reply(ok, "matching", r1, user) == []


def explain_result():
    ops, r1 = round1()
    votes = {a: answer_and_vote(a, r1, REQ, POOL)["vote"] for a in r1["voters"]}
    counts, ballots, _ = count_votes(votes, known_refs(ops, r1), r1["voters"])
    d = decide(ballots, r1, ops, REQ, POOL)
    task = {"task_id": "tsk_1", "trace_id": "t", "plan_id": "p", "user_id": "u", "config_version": "matcher-v1", "round1": r1,
            "parsed_request": {"requirements": REQ}, "timings": {}, "created_at": "2026-11-29T00:00:00Z"}
    return build_result(task, ops, votes, d, counts, ballots, [], d["property_id"], [], "no_dates", POOL, "2026-11-29T00:00:01Z")


def test_explanation_is_used_only_when_it_is_grounded_and_names_the_stay():
    res = explain_result()
    title = POOL.by_id[res["recommended"]["property_id"]]["title"]
    price = f"{POOL.by_id[res['recommended']['property_id']]['nightly_price']:g}"
    text, eng = asyncio.run(llm_explain(Fake(lambda *_: {"explanation": f"We picked {title} at ${price} per night."}), res, POOL))
    assert text.startswith("We picked") and eng["source"] == "llm"
    for bad in (f"We picked {title} for $7.77 a night.", "We picked a lovely place.", LLMError("down")):
        text, eng = asyncio.run(llm_explain(Fake(lambda *_: bad if isinstance(bad, Exception) else {"explanation": bad}), res, POOL))
        assert text == res["explanation"] and eng["source"] == "template" and eng["fallback"]


def test_explanation_may_not_claim_an_agreement_that_did_not_happen():
    res = explain_result()
    title = POOL.by_id[res["recommended"]["property_id"]]["title"]
    for mode, ok in (("majority", False), ("forced", False), ("consensus", True)):
        r = {**res, "decision": {**res["decision"], "mode": mode}}
        text, eng = asyncio.run(llm_explain(Fake(lambda *_: {"explanation": f"We picked {title}. The agents agreed on it."}), r, POOL))
        assert (eng["source"] == "llm") == ok, mode


def test_fairness_objection_keeps_the_rules_signal_and_evidence():
    ops, _ = round1()
    concern = ops["fairness"]["concerns"][0]
    new, eng = asyncio.run(llm_concern(Fake(lambda *_: {"objection": "Price alone should not decide this."}), concern, REQ, POOL))
    assert eng["source"] == "llm" and new["detail"] == "Price alone should not decide this." and new["rule_detail"] == concern["detail"]
    assert {k: new[k] for k in ("signal", "property_ids", "evidence_refs")} == {k: concern[k] for k in ("signal", "property_ids", "evidence_refs")}
    same, eng = asyncio.run(llm_concern(Fake(lambda *_: {"objection": "It has 9999 reviews."}), concern, REQ, POOL))
    assert same == concern and eng["source"] == "rule" and eng["fallback"]


def test_full_debate_with_a_model_writing_it(run):  # noqa: F811
    async def t(store):
        bus = Bus(store)

        def reply(system, user, schema):
            if "objection" in schema["properties"]:
                return {"objection": "A rule found a possible bias; the top pick should not rest on price alone."}
            if "explanation" in schema["properties"]:
                return {"explanation": "Not grounded: it costs $7.77."}  # rejected, the template stays
            body = json.loads(user.split("\n", 1)[1].split("\n\n")[0])
            agent = next(a for a in ("matching", "risk", "fairness") if a not in body["other_agents_first_choices"])
            return {"answers": {c["challenge_id"]: "The facts support my ranking." for c in body["challenges_to_you"]},
                    "vote": {"property_id": body["your_first_choice"], "reason": f"The {agent} view still holds."}}
        fake = Fake(reply)
        for name in ("matching", "risk", "fairness"):
            bus.agents[name].debater = fake
        bus.agents["chair"].explainer = fake
        tid = await bus.request()
        await bus.drain()
        task = await store.get(tid)
        r = task["result"]
        assert task["status"] == "AWAITING_APPROVAL" and r["debate_engine"] == "llm"
        assert {v["source"] for v in r["vote_details"]} == {"llm"}
        assert r["explanation_engine"]["source"] == "template" and r["explanation"].startswith("We picked")
        assert any("should not rest on price alone" in c["question"] for c in r["challenges"])
        assert all(not m["rejected"] for m in await store.list_messages(task["trace_id"]))
    run(t)


def test_formula_debate_is_unchanged_when_off(run):  # noqa: F811
    async def t(store):
        bus = Bus(store)
        assert all(bus.agents[a].debater is None for a in ("matching", "risk", "fairness")) and bus.agents["chair"].explainer is None
        tid = await bus.request()
        await bus.drain()
        r = (await store.get(tid))["result"]
        assert r["debate_engine"] == "formula" and "explanation_engine" not in r
    run(t)
