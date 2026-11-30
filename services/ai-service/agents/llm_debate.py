"""LLM-written debate (LLM_DEBATE=on): round-2 answers and votes, the Fairness
Auditor's objection, and the guest-facing explanation.

What stays code: the round-0 rankings and scores, the challenges, the harness checks,
the vote count and the decision rule (agents/debate.py). Those are the measured
evidence. The model only argues with that evidence: it answers the challenges put to
its agent, votes for one of the options (or abstains), and writes text.

Every reply is checked before it is used (check_reply):
- it answers exactly the challenges addressed to the agent;
- the vote is for one of the round-1 options, or abstains, and not for one that misses a
  stated requirement while another option meets them all (hard constraints stay hard);
- every number it writes appears in the facts it was given (or is the gap between two
  prices in them), and every property id it
  names is one it was shown. This is what stops a model from inventing a price, a
  rating or a stay.
A reply that fails gets one revision with the problems named (reflection: one check,
one revision, as spec 7.5.3 asks). If that fails too, or the model is down or slow,
the agent falls back to the formula vote (debate.answer_and_vote) and says so.

PROMPT_VERSION is stored with every vote and explanation, so a change to a prompt is
a new, traceable version (spec 7.5.4)."""
import json
import logging
import re
import time

from app.llm import LLMError, complete
from app.pool import PropertyPool

from .debate import answer_and_vote
from .scoring import Peers, failures, risk_level, risk_signals

log = logging.getLogger("agents")

# v1: first run on the benchmark. v2: the check also refuses a vote for a stay that misses
# a stated requirement while another option meets them all (v1 let two such votes win R16),
# and an explanation may not claim the agents agreed unless they all did (v1 did in 34 of
# the 39 debates without consensus, which would hide the dissent), and a vote's reason may
# not say its stay meets every requirement when the facts list one it misses (11 v1 votes).
PROMPT_VERSION = "debate-llm-v2"
NONE = "none"  # the vote value for "no option is acceptable": an abstention
MAX_ATTEMPTS = 2  # one answer and one revision

ROLES = {
    "matching": "You are the Property Matching agent. You judge how well a stay fits what the guest asked for: "
                "city, budget, number of guests and required amenities.",
    "risk": "You are the Review and Risk agent. You judge how safe a booking is: low ratings, few reviews and prices "
            "far from similar listings are warning signs.",
    "fairness": "You are the Fairness and Bias Auditor, the skeptic of the panel. You check that a choice is not driven "
                "by price alone or by popularity (review count), and that good new listings are not buried. Push back "
                "where the evidence is weak, but vote for the stay that is really best for this guest.",
}

SYSTEM = """You are one agent in a panel that recommends a vacation rental to a guest. {role}

Rules:
- Use only the facts given in the message. Do not invent prices, ratings, review counts, amenities or stays.
- Any number you write must appear in the facts exactly as written there.
- A stay that misses a stated requirement should not win while another option meets them all.
- Answer each challenge in one to three sentences, in plain English, as this agent.
- Then vote with a property id from the options, or "none" if no option is acceptable, and give a one or two
  sentence reason.
Reply with JSON only."""

MEETS_ALL = re.compile(r"\bmeets? (all|every)\b[^.]*requirement", re.I)
NUMBER = re.compile(r"(?<![\w.])\$?(\d+(?:[.,]\d+)?)%?")
PROPERTY_ID = re.compile(r"\bprp_\w+")


# ----------------------------------------------------------------- facts
def numbers_in(text: str) -> set[str]:
    out = set()
    for m in NUMBER.finditer(text):
        n = m.group(1).replace(",", "")
        out.add(n.rstrip("0").rstrip(".") if "." in n else n)
    return out


def option_facts(pid: str, round1: dict, req: dict, pool: PropertyPool, peers: Peers) -> dict:
    p = pool.by_id[pid]
    o = next((o for o in round1["options"] if o["property_id"] == pid), None)
    signals = risk_signals(p, peers.price_ratio(p))
    return {
        "property_id": pid, "title": p["title"], "city": p["city"], "type": p["property_type"], "sleeps": p["capacity"],
        "price_per_night": f"${p['nightly_price']:g}",
        "rating": f"{p['rating']:g} over {p['review_count']} reviews" if p["rating"] is not None else "no reviews yet",
        "amenities": p["amenities"],
        "misses": failures(p, req) or "nothing, meets every stated requirement",
        "risk": {"level": risk_level(signals), "signals": [s for _, s in signals]},
        "agent_scores": {a: round(s, 2) for a, s in (o["scores"] if o else {}).items()},
    }


def stated(req: dict) -> dict:
    return {k: v for k, v in req.items() if v not in (None, [], "")}


def vote_prompt(agent: str, round1: dict, req: dict, pool: PropertyPool) -> tuple[str, str, dict]:
    """(system, user, schema) for one agent's round-2 reply."""
    peers = Peers(pool)
    mine = [c for c in round1["challenges"] if c["to_agent"] == agent]
    options = [o["property_id"] for o in round1["options"]]
    body = {
        "guest_requirements": stated(req),
        "your_first_choice": round1["top_picks"][agent],
        "other_agents_first_choices": {a: p for a, p in round1["top_picks"].items() if a != agent},
        "options": [option_facts(pid, round1, req, pool, peers) for pid in options],
        "challenges_to_you": [{"challenge_id": c["challenge_id"], "question": c["question"]} for c in mine],
    }
    user = ("Facts for this debate (scores are 0 to 1, higher is better for that agent):\n" + json.dumps(body, separators=(",", ":")) +
            "\n\nAnswer every challenge addressed to you, then vote. Keep your first choice unless the facts show another "
            "option is better for this guest.")
    vote = {"type": "object", "properties": {"property_id": {"type": "string", "enum": options + [NONE]},
                                             "reason": {"type": "string"}}, "required": ["property_id", "reason"]}
    # One required field per challenge, answers before the vote: the model argues first,
    # and cannot skip a challenge (an open-ended list let a small model return none).
    props, required = {}, []
    if mine:
        ids = [c["challenge_id"] for c in mine]
        props["answers"] = {"type": "object", "properties": {i: {"type": "string"} for i in ids}, "required": ids}
        required.append("answers")
    props["vote"], required = vote, required + ["vote"]
    return SYSTEM.format(role=ROLES[agent]), user, {"type": "object", "properties": props, "required": required}


def responses_of(reply: dict) -> list[dict]:
    """[{challenge_id, answer}] from the reply's answers object (or a responses list)."""
    if isinstance(reply.get("answers"), dict):
        return [{"challenge_id": k, "answer": v} for k, v in reply["answers"].items()]
    return [r for r in reply.get("responses") or [] if isinstance(r, dict)] if isinstance(reply.get("responses"), list) else []


# ----------------------------------------------------------------- checks
def with_price_gaps(facts_text: str) -> set[str]:
    """The numbers in the facts, plus the gap between any two dollar amounts in them
    ("$50 cheaper" is arithmetic on the facts, not an invented number)."""
    known = numbers_in(facts_text)
    dollars = {float(m.replace(",", "")) for m in re.findall(r"\$(\d+(?:[.,]\d+)?)", facts_text)}
    known |= {f"{abs(a - b):g}" for a in dollars for b in dollars if a != b}
    return known


def ungrounded(text: str, known_numbers: set[str], known_ids: set[str]) -> list[str]:
    """Numbers and property ids in text that the facts do not contain."""
    out = [f"the number {n} is not in the facts" for n in sorted(numbers_in(text) - known_numbers)]
    out += [f"{pid} is not one of the stays you were shown" for pid in sorted(set(PROPERTY_ID.findall(text)) - known_ids)]
    return out


def check_reply(reply: dict, agent: str, round1: dict, facts_text: str) -> list[str]:
    """Problems with a model's round-2 reply; empty means it can be published."""
    problems = []
    mine = {c["challenge_id"] for c in round1["challenges"] if c["to_agent"] == agent}
    responses = responses_of(reply)
    answered = [r.get("challenge_id") for r in responses]
    if sorted(answered) != sorted(mine):
        problems.append(f"answer each of these challenges exactly once: {', '.join(sorted(mine)) or 'none'}")
    texts = []
    for r in responses:
        if not isinstance(r.get("answer"), str) or not r["answer"].strip():
            problems.append(f"the answer to {r.get('challenge_id')} is empty")
        else:
            texts.append(r["answer"])
    vote = reply.get("vote") if isinstance(reply.get("vote"), dict) else {}
    options = {o["property_id"] for o in round1["options"]}
    if vote.get("property_id") not in options | {NONE}:
        problems.append("vote.property_id must be one of the options or \"none\"")
    else:
        misses = {o["property_id"]: o.get("failures") or [] for o in round1["options"]}
        full = sorted(p for p, f in misses.items() if not f)
        if misses.get(vote["property_id"]) and full:
            problems.append(f"{vote['property_id']} misses {', '.join(misses[vote['property_id']])} (see its \"misses\" fact) "
                            f"while {', '.join(full)} meets every stated requirement")
        elif misses.get(vote["property_id"]) and isinstance(vote.get("reason"), str) and MEETS_ALL.search(vote["reason"]):
            problems.append(f"the reason says {vote['property_id']} meets every requirement, but it misses "
                            f"{', '.join(misses[vote['property_id']])} (no option meets them all)")
    if not isinstance(vote.get("reason"), str) or not vote["reason"].strip():
        problems.append("vote.reason is empty")
    else:
        texts.append(vote["reason"])
    shown = options | set(PROPERTY_ID.findall(facts_text))
    problems += ungrounded(" ".join(texts), with_price_gaps(facts_text), shown)
    return problems


def to_payload(reply: dict, agent: str, round1: dict) -> dict:
    """The debate.round.2 payload (same shape as debate.answer_and_vote)."""
    about = {c["challenge_id"]: c["about_property_id"] for c in round1["challenges"]}
    responses = [{"challenge_id": r["challenge_id"], "answer": r["answer"].strip(),
                  "evidence_refs": [f"property:{about[r['challenge_id']]}"]} for r in responses_of(reply)]
    pid, own = reply["vote"]["property_id"], round1["top_picks"][agent]
    if pid == NONE:
        vote = {"choice": "abstain", "property_id": None, "reason": reply["vote"]["reason"].strip(), "evidence_refs": []}
    else:
        vote = {"choice": "keep" if pid == own else "switch", "property_id": pid, "reason": reply["vote"]["reason"].strip(),
                "evidence_refs": [f"property:{pid}"]}
    return {"round": 2, "responses": responses, "vote": vote}


# ----------------------------------------------------------------- round 2
async def llm_answer_and_vote(provider, agent: str, round1: dict, req: dict, pool: PropertyPool,
                              weights: dict | None = None) -> dict:
    """The agent's round-2 payload written by the model, or the formula one if the
    model fails twice. payload["vote"]["source"] says which, payload["engine"] why."""
    system, user, schema = vote_prompt(agent, round1, req, pool)
    engine = {"prompt_version": PROMPT_VERSION, "model": getattr(provider, "model", None), "attempts": 0,
              "problems": [], "usage": [], "fallback": None}
    started = time.perf_counter()
    message = user
    for attempt in range(1, MAX_ATTEMPTS + 1):
        engine["attempts"] = attempt
        try:
            reply, usage = await complete(provider, system, message, schema)
        except LLMError as exc:
            engine["fallback"] = f"model error: {exc}"[:300]
            break
        engine["usage"].append(usage)
        problems = check_reply(reply, agent, round1, user)
        if not problems:
            payload = to_payload(reply, agent, round1)
            payload["vote"]["source"] = "llm"
            engine.update(mode="llm", revised=attempt > 1, latency_ms=round((time.perf_counter() - started) * 1000))
            return {**payload, "engine": engine}
        engine["problems"].append(problems)
        message = (user + "\n\nYour previous reply was:\n" + json.dumps(reply) + "\n\nIt has these problems: " +
                   "; ".join(problems) + ". Write a corrected reply.")
    else:
        engine["fallback"] = "the reply failed its check twice"
    log.info("%s fell back to the formula vote: %s", agent, engine["fallback"])
    payload = answer_and_vote(agent, round1, req, pool, weights)
    payload["vote"]["source"] = "formula"
    engine.update(mode="formula", revised=False, latency_ms=round((time.perf_counter() - started) * 1000))
    return {**payload, "engine": engine}


# ------------------------------------------------------- fairness objection
CONCERN_SYSTEM = """You are the Fairness and Bias Auditor in a panel that recommends a vacation rental. A rule has found
a possible bias in how the matching stays could be ranked. Write it as a short objection (two or three sentences)
that the other agents must answer. Use only the facts given; any number you write must appear in them. Do not name
stays that are not listed. Reply with JSON only."""
CONCERN_SCHEMA = {"type": "object", "properties": {"objection": {"type": "string"}}, "required": ["objection"]}


async def llm_concern(provider, concern: dict, req: dict, pool: PropertyPool) -> tuple[dict, dict]:
    """(concern with the objection written by the model, engine info). The signal, the
    stays and the evidence stay the rule's; only the wording changes, and only if it
    passes the grounding check. Otherwise the rule's own text is kept."""
    peers = Peers(pool)
    stays = [{"property_id": pid, "title": pool.by_id[pid]["title"], "price_per_night": f"${pool.by_id[pid]['nightly_price']:g}",
              "price_vs_similar": f"{peers.price_ratio(pool.by_id[pid]):.0%}",
              "rating": (f"{pool.by_id[pid]['rating']:g} over {pool.by_id[pid]['review_count']} reviews"
                         if pool.by_id[pid]["rating"] is not None else "no reviews yet")}
             for pid in concern.get("property_ids") or []]
    user = json.dumps({"guest_requirements": stated(req), "signal": concern["signal"], "finding": concern["detail"],
                       "stays": stays}, indent=1)
    engine = {"prompt_version": PROMPT_VERSION, "model": getattr(provider, "model", None), "source": "rule"}
    try:
        reply, usage = await complete(provider, CONCERN_SYSTEM, user, CONCERN_SCHEMA)
    except LLMError as exc:
        return concern, {**engine, "fallback": f"model error: {exc}"[:300]}
    text = (reply.get("objection") or "").strip() if isinstance(reply.get("objection"), str) else ""
    problems = ["empty objection"] if not text else ungrounded(text, with_price_gaps(user), set(concern.get("property_ids") or []))
    if problems:
        return concern, {**engine, "usage": usage, "fallback": "; ".join(problems)}
    return {**concern, "detail": text, "rule_detail": concern["detail"]}, {**engine, "usage": usage, "source": "llm"}


# ------------------------------------------------------------- explanation
EXPLAIN_SYSTEM = """You explain a vacation-rental recommendation to the guest in three or four friendly sentences.
Say which stay was picked and why, mention the closest alternative and any risk worth knowing, and say whether the
agents agreed. Use only the facts given; any number you write must appear in them. Do not promise availability
beyond what the facts say. Reply with JSON only."""
EXPLAIN_SCHEMA = {"type": "object", "properties": {"explanation": {"type": "string"}}, "required": ["explanation"]}


def explain_facts(result: dict, pool: PropertyPool) -> dict:
    p = pool.by_id[result["recommended"]["property_id"]]
    alt = result.get("rejected_alternative")
    return {
        "picked": {"title": p["title"], "city": p["city"], "facts": result["rationale"]},
        "how_decided": {"consensus": "all voting agents agreed", "majority": "most voting agents agreed",
                        "forced": "no majority, the written tie-break rules decided"}[result["decision"]["mode"]],
        "closest_alternative": {"title": pool.by_id[alt["property_id"]]["title"], "why_lower": alt["why_lower"]} if alt else None,
        "risks": result["risks"],
        "dissent": [d["reason"] for d in result.get("dissent") or [] if d.get("agent") != "chair"][:2],
        "limitations": result["limitations"][:3],
    }


AGREEMENT = re.compile(r"\b(agents? (all )?agreed|all (of )?(the )?(voting )?agents (agreed|chose|picked|voted)|unanimous\w*|"
                       r"in agreement|everyone agreed|consensus)\b", re.I)


def explanation_problems(text: str, facts_json: str, result: dict, pool: PropertyPool) -> list[str]:
    if not text:
        return ["empty explanation"]
    problems = ungrounded(text, with_price_gaps(facts_json), set())
    if pool.by_id[result["recommended"]["property_id"]]["title"].lower() not in text.lower():
        problems.append("it does not name the recommended stay")
    if result["decision"]["mode"] != "consensus" and AGREEMENT.search(text):
        problems.append(f"it says the agents agreed, but the decision was {result['decision']['mode']}")
    return problems


async def llm_explain(provider, result: dict, pool: PropertyPool) -> tuple[str, dict]:
    """(explanation, engine info). The template text (debate.explain) is kept unless the
    model's text passes the check: grounded numbers, names the stay, and does not claim an
    agreement that did not happen."""
    user = json.dumps(explain_facts(result, pool), indent=1)
    engine = {"prompt_version": PROMPT_VERSION, "model": getattr(provider, "model", None), "source": "template"}
    try:
        reply, usage = await complete(provider, EXPLAIN_SYSTEM, user, EXPLAIN_SCHEMA)
    except LLMError as exc:
        return result["explanation"], {**engine, "fallback": f"model error: {exc}"[:300]}
    text = reply.get("explanation").strip() if isinstance(reply.get("explanation"), str) else ""
    if problems := explanation_problems(text, user, result, pool):
        return result["explanation"], {**engine, "usage": usage, "fallback": "; ".join(problems), "rejected_text": text[:600]}
    return text, {**engine, "usage": usage, "source": "llm"}


__all__ = ["PROMPT_VERSION", "check_reply", "llm_answer_and_vote", "llm_concern", "llm_explain", "vote_prompt"]
