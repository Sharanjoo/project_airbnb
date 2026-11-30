"""Does reflection help? (spec 7.5.3: measure its effect on accuracy, latency or approval.)

    python -m bench.reflection --run eval_det_1

Each analysis agent drafts its round-0 opinion, then reflects once before publishing
(agents/roles.py AnalysisAgent.reflect): it runs the harness's own check on the draft,
drops ranked rows that point at a stay or evidence that does not exist, and refuses to
publish when nothing valid is left. This script replays that for every request in a run,
three ways, with the run's parsed requests:

1. Clean drafts, as the agents produce them today.
2. A draft with one invented stay put first (what a model that makes up a listing does).
3. A draft whose top row cites evidence that does not exist.

For each it records the verdict, whether the published opinion would pass the harness,
precision@10 of the agent's list against the answer key, and how long reflection takes.
"Without reflection" means the draft is published as it is; the harness then rejects it
(debate.round.0.dlq), the agent is retried with the same draft and is finally counted
as missing for that debate (13.10).

Writes bench/reports/reflection_<run>.md."""
import argparse
import copy
import time
from statistics import mean

from agents.harness import check_opinion
from agents.roles import FairnessAgent, MatchingAgent, RiskAgent
from app.pool import load_pool

from . import metrics
from .compare import REPORTS, load
from .fairness import version_weights
from .run import HERE

AGENTS = (MatchingAgent, RiskAgent, FairnessAgent)


def invented_stay(draft: dict) -> dict:
    d = copy.deepcopy(draft)
    top = d["ranked"][0]
    d["ranked"].insert(0, {**top, "property_id": "prp_invented_0001", "score": top["score"],
                           "evidence_refs": ["property:prp_invented_0001"], "reasons": ["Looks perfect"]})
    return d


def missing_evidence(draft: dict) -> dict:
    d = copy.deepcopy(draft)
    d["ranked"][0]["evidence_refs"] = ["review:rev_does_not_exist"]
    return d


SCENARIOS = {"clean draft": lambda d: d, "invented stay put first": invented_stay, "top row cites missing evidence": missing_evidence}


def harness_ok(agent, env: dict, payload: dict) -> bool:
    msg = {"trace_id": env["trace_id"], "entity": env["entity"], "actor_type": "agent", "actor_id": f"agent:{agent.name}",
           "payload": {**payload, "agent": agent.name}}
    return not check_opinion(msg, expected_trace_id=env["trace_id"], expected_task_id=env["entity"]["entity_id"],
                             known_property_ids=agent.pool.ids)


def unreflected(agent, payload: dict) -> dict:
    """The draft as it would go out with no reflection step (the checks still attached,
    so the only problems the harness sees are the draft's own)."""
    from agents.scoring import checks
    return {**payload, "reflection": {"checks": checks(agent.name, payload), "verdict": "keep"}}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", required=True)
    args = ap.parse_args(argv)
    data, pool = load(args.run), load_pool()
    requests = {r["id"]: r for r in metrics.load_requests(HERE / "requests.json", pool)}
    done = {k: e for k, e in data["entries"].items() if e.get("result")}
    weights = version_weights({e["result"]["config_version"] for e in done.values()})
    task = {"config": {"match_weights": weights}} if weights else None
    agents = [cls(pool=pool) for cls in AGENTS]
    stats = {s: {"opinions": 0, "verdicts": {}, "with_ok": 0, "without_ok": 0, "p10_with": [], "p10_without": [], "p10_clean": [],
                 "ms": []} for s in SCENARIOS}
    for req_id, e in done.items():
        req = e["result"]["parsed_request"]
        rel = metrics.relevant(pool, requests[req_id]["expected"])
        env = {"trace_id": f"reflect-{req_id}", "entity": {"entity_type": "ai_task", "entity_id": f"tsk_reflect_{req_id}"}}
        for agent in agents:
            clean = agent.opinion(req, task)
            for name, make in SCENARIOS.items():
                s, draft = stats[name], make(clean)
                s["opinions"] += 1
                t0 = time.perf_counter()
                try:
                    final = agent.reflect(env, draft)
                    verdict = final["reflection"]["verdict"]
                except Exception:  # noqa: BLE001  refused to publish
                    final, verdict = None, "reject"
                s["ms"].append((time.perf_counter() - t0) * 1000)
                s["verdicts"][verdict] = s["verdicts"].get(verdict, 0) + 1
                ok_with = final is not None and harness_ok(agent, env, final)
                ok_without = harness_ok(agent, env, unreflected(agent, draft))
                s["with_ok"] += ok_with
                s["without_ok"] += ok_without
                if rel:
                    ids = lambda p: [i["property_id"] for i in p["ranked"]]  # noqa: E731
                    s["p10_clean"].append(metrics.precision_at(ids(clean), rel))
                    s["p10_with"].append(metrics.precision_at(ids(final), rel) if ok_with else 0.0)
                    s["p10_without"].append(metrics.precision_at(ids(draft), rel) if ok_without else 0.0)
    lines = [f"# Reflection, run {args.run}", "",
             f"Generated by `python -m bench.reflection` (method in its docstring). {len(done)} requests x 3 analysis agents = "
             f"{len(done) * 3} opinions per scenario. precision@10 is the agent's own list against the answer key; an opinion the "
             "harness rejects counts as 0 (the agent is missing from that debate).", "",
             "| Scenario | Verdicts | Pass the harness: with reflection | without | Agent precision@10: with | without | Reflection time (mean ms) |",
             "|---|---|---|---|---|---|---|"]
    for name, s in stats.items():
        n = s["opinions"]
        verdicts = ", ".join(f"{k} {v}" for k, v in sorted(s["verdicts"].items()))
        lines.append(f"| {name} | {verdicts} | {s['with_ok']}/{n} | {s['without_ok']}/{n} | {mean(s['p10_with']):.3f} | "
                     f"{mean(s['p10_without']):.3f} | {mean(s['ms']):.2f} |")
    clean = stats["clean draft"]
    lines += ["", f"Clean drafts: precision@10 {mean(clean['p10_clean']):.3f} before and after reflection. "
                  "Reading: our agents are deterministic and never invent a stay, so on clean drafts reflection keeps every "
                  "opinion and changes neither accuracy nor the approval rate; its cost is the time above. Its value shows "
                  "when a draft is wrong: it drops the invalid row and publishes the rest (verdict revise), where the "
                  "unreflected draft is rejected by the harness and the agent drops out of the debate. That matters most "
                  "if a model writes the opinions. Its limit: it removes, it does not repair. When the broken row is a real, good "
                  "stay with bad evidence, dropping it lowers the agent's precision@10 (third row). Approval rate cannot "
                  "change on clean drafts, so it is not compared.", ""]
    REPORTS.mkdir(exist_ok=True)
    path = REPORTS / f"reflection_{args.run}.md"
    path.write_text("\n".join(lines))
    print("\n".join(lines))
    print(f"Saved {path}")


if __name__ == "__main__":
    main()
