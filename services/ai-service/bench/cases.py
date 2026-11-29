"""Qualitative cases from a benchmark run (spec 7.3.3): where the agents were wrong,
where the Fairness and Bias Auditor changed the outcome, and a deadlock.

Rules: wrong = the answer key says the top pick misses a requirement, the parser
misread the request, precision@3 is below what was possible, or a no-match request
did not say so. Auditor changed = replaying the debate without the Auditor gives
another recommendation. Deadlock = decision mode "forced".

    python -m bench.cases --run eval_det_1

Writes bench/reports/cases_<run>.md. The cases are found by rule, not picked by hand,
and every one shows the evidence: the request, how it was read, each agent's first
opinion, the votes, the decision and the answer key's verdict. Runs made before the
runner kept challenges and votes get them from MongoDB (ai_tasks) by task_id."""
import argparse
import os
import sys

from app.pool import load_pool

from . import metrics
from .compare import REPORTS, load

PER_KIND = 3


def full_results(data: dict, mongo_url: str, mongo_db: str) -> dict[str, dict]:
    """request id -> result with challenges and vote_details."""
    out = {k: e["result"] for k, e in data["entries"].items() if e.get("result")}
    missing = [k for k, r in out.items() if r.get("vote_details") is None]
    if missing:
        try:
            from pymongo import MongoClient

            with MongoClient(mongo_url, serverSelectionTimeoutMS=3000) as mc:
                ids = {data["entries"][k]["task_id"]: k for k in missing}
                for t in mc[mongo_db].ai_tasks.find({"task_id": {"$in": list(ids)}}, {"task_id": 1, "result": 1}):
                    if t.get("result"):
                        out[ids[t["task_id"]]] = {**out[ids[t["task_id"]]], **{k: t["result"].get(k) for k in ("challenges", "vote_details")}}
                for t in mc[mongo_db].ai_tasks.find({"task_id": {"$in": [data["entries"][k]["task_id"] for k in out]}}, {"task_id": 1, "config": 1}):
                    k = next(x for x in out if data["entries"][x]["task_id"] == t["task_id"])
                    if t.get("config"):
                        out[k] = {**out[k], "config": t["config"]}
        except Exception as exc:  # noqa: BLE001
            print(f"Note: could not read challenges and votes from MongoDB ({type(exc).__name__}); "
                  "the Auditor cases use what the results file has.")
    return out


def opinion_tops(res: dict) -> dict[str, str]:
    return {o["agent"]: o["top3"][0] for o in res.get("opinions") or [] if o.get("top3")}


def wrong_cases(data, results, requests):
    found = []
    for k, res in results.items():
        m, r = data["entries"][k]["metrics"], requests[k]
        why = []
        if r["category"] == "no_match":
            if not m.get("said_no_exact_match"):
                why.append("nothing meets this request, but the result did not say so")
        elif m.get("relevant_count") and not m.get("top_pick_relevant"):
            why.append("the top pick misses a requirement although a stay meets all of them")
        if m.get("parser_diff"):
            why.append("the parser read the request wrongly: " + "; ".join(m["parser_diff"]))
        best3 = min(3, m.get("relevant_count") or 0) / 3
        if r["category"] != "no_match" and m.get("precision_at_3") is not None and m["precision_at_3"] < best3:
            why.append(f"precision@3 is {m['precision_at_3']:.2f} where {best3:.2f} was possible")
        if why:
            weight = 3 if "top pick" in why[0] or "did not say" in why[0] else 2 if why[0].startswith("the parser") else 1
            found.append((weight, k, why))
    return sorted(found, key=lambda x: (-x[0], x[1]))


def replay(req: dict, pool, agents: tuple[str, ...], weights: dict | None = None) -> dict:
    """Run the debate's pure functions (agents/debate.py) for these agents only: round 0,
    challenges, votes, decision. The live Chair also checks availability with the
    property service, which this skips, so a replay is compared only with a live run
    whose top pick it reproduces."""
    from agents.debate import answer_and_vote, build_round1, count_votes, decide, known_refs
    from agents.scoring import RANKERS

    opinions = {a: {"round": 0, **RANKERS[a](req, pool, weights)} for a in agents}
    r1 = build_round1("replay", opinions, req, pool)
    votes = {a: answer_and_vote(a, r1, req, pool, weights)["vote"] for a in r1["voters"]}
    _, ballots, _ = count_votes(votes, known_refs(opinions, r1), r1["voters"])
    return decide(ballots, r1, opinions, req, pool, weights)


def replay_ranked(req: dict, pool, agents: tuple[str, ...], weights: dict | None = None, k: int = 10) -> list[str]:
    """The top k the Chair would publish for this debate: the decision first, then the
    agents' combined ranking (agents/debate.py build_result, without the availability check)."""
    from agents.debate import combined_ranking, scores_by_property
    from agents.scoring import RANKERS

    winner = replay(req, pool, agents, weights)["property_id"]
    order = combined_ranking(scores_by_property({a: RANKERS[a](req, pool, weights) for a in agents}))
    return ([winner] + [p for p in order if p != winner])[:k]


def auditor_cases(results, pool):
    """The Auditor changed the outcome when the same debate without it recommends
    another stay. Everything else (parser output, pool, weights) is held fixed."""
    found, reproduced = [], 0
    for k, res in results.items():
        req, final = res["parsed_request"], res["recommended"]["property_id"]
        weights = (res.get("config") or {}).get("match_weights")
        with_it = replay(req, pool, ("matching", "risk", "fairness"), weights)
        if with_it["property_id"] != final:
            continue  # availability or a timeout changed the live run; not comparable
        reproduced += 1
        without = replay(req, pool, ("matching", "risk"), weights)
        if without["property_id"] != final:
            why = [f"without the Auditor the debate recommends {without['property_id']} ({without['mode']}); "
                   f"with it, {final} ({with_it['mode']})"]
            if any("Rule 3" in n for n in with_it["notes"]):
                why.append("the tie-break applied the Auditor's fairness objection (rule 3)")
            found.append((2 if len(why) > 1 else 1, k, why))
    return sorted(found, key=lambda x: (-x[0], x[1])), reproduced


def deadlocks(results):
    found = []
    for k, res in results.items():
        if res["decision"]["mode"] == "forced":
            notes = next((d["reason"] for d in res.get("dissent") or [] if d.get("agent") == "chair"), "")
            found.append((notes.count("Rule"), k, [notes]))
    return sorted(found, key=lambda x: (-x[0], x[1]))


def describe_stay(pool, pid, req):
    p = pool.by_id[pid]
    miss = metrics.failures(p, req)
    rating = f"{p['rating']:g} ({p['review_count']} reviews)" if p["rating"] is not None else "new, no reviews"
    return (f"{pid} {p['title']}: {p['city']}, sleeps {p['capacity']}, ${p['nightly_price']:g}/night, {rating}"
            + (f", misses {', '.join(miss)}" if miss else ""))


def write_case(lines, n, kind_reason, k, data, res, requests, pool):
    r, m = requests[k], data["entries"][k]["metrics"]
    req = res["parsed_request"]
    lines += [f"### {n}. {k} ({r['category']})", "", f"**Request:** {metrics.describe(r)}", "",
              f"**Why it is here:** {'; '.join(kind_reason).rstrip('.')}.", "",
              "**Read as:** " + ", ".join(f"{a}={b}" for a, b in req.items() if b not in (None, [])) or "nothing specific", ""]
    rel = metrics.relevant(pool, r["expected"])
    lines.append(f"**Answer key:** {len(rel)} stays meet every hard constraint; precision@10 {m.get('precision_at_10')}, "
                 f"first relevant rank {m.get('first_relevant_rank')}.")
    lines += ["", "| Agent | First choice (round 0) | Vote |", "|---|---|---|"]
    votes = {v["agent"]: v for v in res.get("vote_details") or []}
    for agent, top in opinion_tops(res).items():
        v = votes.get(agent)
        lines.append(f"| {agent} | {top} | {v['choice'] + ' ' + str(v.get('chosen')) if v else '–'} |")
    lines += ["", f"**Decision:** {res['decision']['mode']}, disagreement {res['disagreement_score']}. "
                  f"Recommended {describe_stay(pool, res['recommended']['property_id'], req)}.", ""]
    for d in res.get("dissent") or []:
        lines.append(f"- dissent, {d['agent']}: {d['reason']}")
    for c in (res.get("challenges") or [])[:4]:
        lines.append(f"- challenge to {c['to_agent']}: {c['question']}")
    lines.append("")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", required=True)
    ap.add_argument("--mongo", default=os.getenv("BENCH_MONGO_URL", "mongodb://localhost:27018"))
    ap.add_argument("--mongo-db", default=os.getenv("MONGO_DB", "airbnb"))
    args = ap.parse_args(argv)
    data, pool = load(args.run), load_pool()
    from .run import HERE

    requests = {r["id"]: r for r in metrics.load_requests(HERE / "requests.json", pool)}
    results = full_results(data, args.mongo, args.mongo_db)
    if not results:
        sys.exit(f"{args.run} has no results")
    audited, reproduced = auditor_cases(results, pool)
    kinds = [("Wrong or weak results", wrong_cases(data, results, requests)),
             ("Cases the Fairness and Bias Auditor changed", audited),
             ("Deadlock: no majority, decided by the rule", deadlocks(results))]
    lines = [f"# Qualitative cases, run {args.run}", "",
             "Found by rule by `python -m bench.cases` (see the docstring for the rules), up to "
             f"{PER_KIND} per kind, strongest first. How many requests matched each rule:", ""]
    lines += [f"- {title}: {len(found)}" for title, found in kinds]
    lines += ["", f"The Auditor cases come from replaying each debate with and without the Auditor "
                  f"(agents/debate.py, same parsed request and weights). {reproduced} of {len(results)} live results were "
                  "reproduced exactly by the replay and could be compared"
                  + ("." if reproduced == len(results) else "; the rest changed after the debate (availability check or a timeout)."), ""]
    for title, found in kinds:
        lines += [f"## {title}", ""]
        if not found:
            lines += ["None in this run.", ""]
        for n, (_, k, why) in enumerate(found[:PER_KIND], 1):
            write_case(lines, n, why, k, data, results[k], requests, pool)
    REPORTS.mkdir(exist_ok=True)
    path = REPORTS / f"cases_{args.run}.md"
    path.write_text("\n".join(lines))
    print("\n".join(lines[:12]))
    print(f"Saved {path}")


if __name__ == "__main__":
    main()
