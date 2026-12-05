"""The LLM-written debate on the 50 benchmark requests, against the formula debate.

    python -m bench.llm_eval --run eval_det_1                # needs Ollama with llama3.2:3b
    python -m bench.llm_eval --run eval_det_1 --provider openai --model gpt-4o-mini   # needs OPENAI_API_KEY in your shell
    python -m bench.llm_eval --run eval_det_1 --report-only  # rewrite the report from saved results
    python -m bench.llm_eval --run eval_det_1 --redo R16,R17 # run these again (after a check or prompt change)

For each request of the run it replays the debate with the run's parsed request and
weights (the same pure functions the agents and the Chair use, see bench/cases.py
replay), once with the formula votes and once with a model writing:
- the Fairness Auditor's first objection (round 0; the rule still finds the concern),
- every agent's answers to its challenges and its vote (round 2),
- the explanation for the guest.
Everything else is code in both: round-0 rankings, challenges, vote count, decision rule.
The availability check is skipped in both (no stack needed); the formula replay
reproduces the live run's top 10 for 50/50 requests (bench.table731).

Raw replies are saved after every request in bench/results/llm_<run>_<model>.json, so an
interrupted run continues where it stopped. Writes bench/reports/llm_debate_<run>.md for
llama3.2:3b and llm_debate_<run>_<model>.md for any other model."""
import argparse
import asyncio
import json
import time
from collections import Counter
from statistics import mean, median

from agents.debate import answer_and_vote, build_round1, combined_ranking, count_votes, decide, explain, known_refs, scores_by_property
from agents.llm_debate import PROMPT_VERSION, explain_facts, explanation_problems, llm_answer_and_vote, llm_concern, llm_explain
from agents.scoring import RANKERS
from app.llm import OllamaProvider, OpenAIProvider, PRICES, cost_usd
from app.pool import load_pool

from . import metrics
from .compare import REPORTS, load
from .fairness import version_weights
from .run import HERE, RESULTS, now_iso, save_json
from .agree import final_labels
from .labels import LABELS
from .table731 import human_favourites, rank

K = metrics.K
AGENTS = ("matching", "risk", "fairness")


def results_path(run_id: str, model: str):
    return RESULTS / f"llm_{run_id}_{model.replace(':', '-').replace('/', '-')}.json"


def ranked_after(decision_pid: str, opinions: dict) -> list[str]:
    order = combined_ranking(scores_by_property(opinions))
    return ([decision_pid] + [p for p in order if p != decision_pid])[:K]


def debate(req: dict, opinions: dict, votes: dict, weights) -> tuple[dict, dict]:
    r1 = build_round1("bench", opinions, req, POOL)
    counts, ballots, _ = count_votes(votes, known_refs(opinions, r1), r1["voters"])
    return decide(ballots, r1, opinions, req, POOL, weights), counts


async def one(provider, req: dict, weights) -> dict:
    started = time.perf_counter()
    opinions = {a: {"round": 0, **RANKERS[a](req, POOL, weights)} for a in AGENTS}
    # Formula debate: what LLM_DEBATE=off publishes.
    r1_formula = build_round1("bench", opinions, req, POOL)
    formula_votes = {a: answer_and_vote(a, r1_formula, req, POOL, weights)["vote"] for a in r1_formula["voters"]}
    formula, formula_counts = debate(req, opinions, formula_votes, weights)
    # LLM debate: the Auditor's objection, then round 2, then the explanation.
    llm_opinions = dict(opinions)
    concern_engine = None
    if opinions["fairness"].get("concerns"):
        first, concern_engine = await llm_concern(provider, opinions["fairness"]["concerns"][0], req, POOL)
        llm_opinions["fairness"] = {**opinions["fairness"], "concerns": [first, *opinions["fairness"]["concerns"][1:]]}
    r1 = build_round1("bench", llm_opinions, req, POOL)
    payloads = {}
    for a in r1["voters"]:  # one after another, as a single local model serves them
        payloads[a] = await llm_answer_and_vote(provider, a, r1, req, POOL, weights)
    votes = {a: p["vote"] for a, p in payloads.items()}
    counts, ballots, _ = count_votes(votes, known_refs(llm_opinions, r1), r1["voters"])
    decision = decide(ballots, r1, llm_opinions, req, POOL, weights)
    ranked = ranked_after(decision["property_id"], llm_opinions)
    stub = explain_stub(decision, counts, r1, req)
    stub["explanation"] = explain(stub, POOL)
    text, explain_engine = await llm_explain(provider, stub, POOL)
    return {"top_picks": r1["top_picks"], "options": [o["property_id"] for o in r1["options"]],
            "challenges": [{"to": c["to_agent"], "question": c["question"]} for c in r1["challenges"]],
            "formula": {"decision": formula, "votes": formula_votes, "counts": formula_counts,
                        "ranked": ranked_after(formula["property_id"], opinions)},
            "llm": {"decision": decision, "counts": counts, "ranked": ranked,
                    "agents": {a: {"vote": p["vote"], "responses": p["responses"], "engine": p["engine"]} for a, p in payloads.items()},
                    "concern": {"text": (llm_opinions["fairness"]["concerns"] or [{}])[0].get("detail"), "engine": concern_engine},
                    "explanation": {"text": text, "template": stub["explanation"], "engine": explain_engine}},
            "seconds": round(time.perf_counter() - started, 1)}


def explain_stub(decision, counts, r1, req) -> dict:
    """The parts of a result the explainer reads (debate.build_result without the stack)."""
    from agents.debate import facts
    from agents.scoring import Peers, failures, risk_signals

    chosen = decision["property_id"]
    p = POOL.by_id[chosen]
    alt = next((o["property_id"] for o in r1["options"] if o["property_id"] != chosen), None)
    alternative = None
    if alt:
        q = POOL.by_id[alt]
        missed, why = failures(q, req), risk_signals(q, Peers(POOL).price_ratio(q))
        alternative = {"property_id": alt, "why_lower": f"does not meet {', '.join(missed)}" if missed else why[0][1] if why
                       else "fewer agents voted for it"}
    return {"recommended": {"property_id": chosen}, "rationale": facts(p, req), "decision": {"mode": decision["mode"], "votes": counts},
            "rejected_alternative": alternative, "risks": [r for _, r in risk_signals(p, Peers(POOL).price_ratio(p))],
            "dissent": [], "limitations": [] if any(not failures(POOL.by_id[o], req) for o in r1["top_picks"].values())
            else ["No property meets every stated requirement; this is the closest match."]}


async def collect(run_id: str, model: str, limit: int | None, redo: list[str] | None = None, provider_name: str = "ollama"):
    data = load(run_id)
    done = {k: e for k, e in data["entries"].items() if e.get("result")}
    weights = version_weights({e["result"]["config_version"] for e in done.values()})
    path = results_path(run_id, model)
    out = json.loads(path.read_text()) if path.exists() else {"run": run_id, "model": model, "prompt_version": PROMPT_VERSION,
                                                              "provider": provider_name, "started_at": now_iso(), "entries": {}}
    provider = (OpenAIProvider if provider_name == "openai" else OllamaProvider)(model, 120)
    if redo:
        for k in redo:
            out["entries"].pop(k, None)
        out.setdefault("redone", []).append({"requests": redo, "prompt_version": PROMPT_VERSION, "at": now_iso()})
        out["prompt_version"] = PROMPT_VERSION
    todo = [k for k in sorted(done) if k not in out["entries"]][:limit]
    for i, k in enumerate(todo, 1):
        out["entries"][k] = await one(provider, done[k]["result"]["parsed_request"], weights)
        out["finished_at"] = now_iso()
        save_json(path, out)
        e = out["entries"][k]
        print(f"[{i}/{len(todo)}] {k} {e['seconds']}s formula {e['formula']['decision']['property_id']} "
              f"llm {e['llm']['decision']['property_id']} ({e['llm']['decision']['mode']})", flush=True)
    return out


def pct(n, d):
    return f"{n}/{d} ({n / d:.0%})" if d else "–"


def report(run_id: str, model: str):
    data, out = load(run_id), json.loads(results_path(run_id, model).read_text())
    hosted = out.get("provider", "ollama") != "ollama"
    requests = {r["id"]: r for r in metrics.load_requests(HERE / "requests.json", POOL)}
    human = human_favourites(run_id)
    favs = human[0] if human else {}
    entries = out["entries"]
    rows = {"Full debate, formula votes": "formula", f"Full debate, votes written by {model}": "llm"}
    table = {}
    for label, side in rows.items():
        p10, r10, key, fav, top_ok = [], [], [], [], []
        for k, e in entries.items():
            req = data["entries"][k]["result"]["parsed_request"]
            rel = metrics.relevant(POOL, requests[k]["expected"])
            ranked = e[side]["ranked"]
            if rel:
                p10.append(metrics.precision_at(ranked, rel))
                r10.append(metrics.recall_at(ranked, rel))
                key.append(metrics.first_relevant(ranked, rel) or K + 1)
                top_ok.append(not metrics.failures(POOL.by_id[ranked[0]], req))
                if favs.get(k):
                    fav.append(rank(ranked, favs[k]))
        table[label] = (mean(p10), mean(r10), mean(key), mean(fav) if fav else None, sum(top_ok), len(top_ok))
    votes = [(k, a, v) for k, e in entries.items() for a, v in e["llm"]["agents"].items()]
    src = Counter(v["vote"]["source"] for _, _, v in votes)
    llm_votes = [(k, a, v) for k, a, v in votes if v["vote"]["source"] == "llm"]
    choice = Counter(v["vote"]["choice"] for _, _, v in llm_votes)
    fchoice = Counter(v["choice"] for e in entries.values() for v in e["formula"]["votes"].values())
    revised = sum(v["engine"]["revised"] for _, _, v in llm_votes)
    falls = Counter((v["engine"]["fallback"] or "").split(":")[0] for _, _, v in votes if v["vote"]["source"] != "llm")
    problems = Counter(p.split(" is not")[0].split(":")[0].replace("the number ", "number ") if "number" in p else p.split(":")[0]
                       for _, _, v in votes for ps in v["engine"]["problems"] for p in ps)
    changed = [k for k, e in entries.items() if e["llm"]["decision"]["property_id"] != e["formula"]["decision"]["property_id"]]
    modes = {s: Counter(e[s]["decision"]["mode"] for e in entries.values()) for s in ("formula", "llm")}
    concern_src = Counter((e["llm"]["concern"]["engine"] or {}).get("source", "none") for e in entries.values())
    expl_src = Counter(e["llm"]["explanation"]["engine"]["source"] for e in entries.values())
    # Explanations the model wrote in an earlier run, checked again with today's rules
    # (temperature 0 and a fixed seed: the same prompt gives the same text).
    recheck = Counter()
    for k, e in entries.items():
        x = e["llm"]["explanation"]
        if x["engine"]["source"] != "llm":
            continue
        req = data["entries"][k]["result"]["parsed_request"]
        r1 = build_round1("bench", {a: {"round": 0, **RANKERS[a](req, POOL)} for a in AGENTS}, req, POOL)
        stub = explain_stub(e["llm"]["decision"], e["llm"]["counts"], r1, req)
        for p in explanation_problems(x["text"], json.dumps(explain_facts(stub, POOL), indent=1), stub, POOL) or ["passes"]:
            recheck[p.split(", but")[0]] += 1
    usage = [u for e in entries.values() for v in e["llm"]["agents"].values() for u in v["engine"]["usage"]] + \
            [x["engine"]["usage"] for e in entries.values() for x in (e["llm"]["concern"], e["llm"]["explanation"])
             if x["engine"] and x["engine"].get("usage")]
    tin, tout = sum(u["prompt_tokens"] for u in usage), sum(u["completion_tokens"] for u in usage)
    n = len(entries)
    secs = [e["seconds"] for e in entries.values()]
    vote_ms = [v["engine"]["latency_ms"] for _, _, v in votes]
    lines = [f"# LLM-written debate, run {run_id}", "",
             f"Generated by `python -m bench.llm_eval` (method in its docstring). Model {model} "
             + ("through the OpenAI API" if hosted else "through Ollama on a laptop (8 GB)") + f", temperature 0, seed 42, prompt version {out['prompt_version']}. {n} requests; the 5 impossible ones have "
             "no relevant stay and are left out of the precision and rank columns. Rank 11 = not in the top 10."
             + "".join(f" Requests {', '.join(r['requests'])} were run again with {r['prompt_version']} ({r['at']}); the "
                       "first run is kept in bench/results/llm_v1/." for r in out.get("redone", [])), "",
             "## Accuracy against the formula debate", "",
             "| Configuration | Precision@10 | Recall@10 | Mean rank, first relevant | Mean rank, labellers' favourite | Top pick meets every requirement |",
             "|---|---|---|---|---|---|"]
    for label, (p, r, kr, fr, ok, tot) in table.items():
        lines.append(f"| {label} | {p:.3f} | {r:.3f} | {kr:.2f} | {'–' if fr is None else f'{fr:.2f}'} | {pct(ok, tot)} |")
    lines += ["", "Only the top pick can differ: places 2–10 are the agents' combined round-0 ranking in both, so "
                  "precision@10 and recall@10 barely move. The decision is where the model has a say.", "",
              f"Recommendation changed by the model in {pct(len(changed), n)} requests"
              + (f": {', '.join(changed)}." if changed else "."), "",
              "Decision mode, formula: " + ", ".join(f"{m} {c}" for m, c in sorted(modes["formula"].items())) +
              "; LLM: " + ", ".join(f"{m} {c}" for m, c in sorted(modes["llm"].items())) + ".", "",
              "## Is it a debate?", "",
              f"- Votes written by the model: {pct(src['llm'], len(votes))}; fell back to the formula: {pct(src['formula'], len(votes))}"
              + (f" ({', '.join(f'{k or 'other'} {v}' for k, v in falls.items())})" if falls else "") + ".",
              f"- Of the model's votes: keep {choice['keep']}, switch {choice['switch']}, abstain {choice['abstain']}. "
              f"Formula votes on the same debates: keep {fchoice['keep']}, switch {fchoice['switch']}.",
              f"- Replies sent back once by the grounding check and fixed on the revision: {pct(revised, len(llm_votes))}.",
              "- What the check caught: " + (", ".join(f"{k} ({v})" for k, v in problems.most_common(6)) or "nothing") + ".",
              f"- Auditor's objection in the model's words: {pct(concern_src['llm'], n)}; rule text kept: {concern_src['rule']}.",
              f"- Explanation written by the model: {pct(expl_src['llm'], n)}; template kept: {expl_src['template']}."
              + (f" Checked again with prompt version {PROMPT_VERSION}: " + ", ".join(f"{k} {v}" for k, v in recheck.most_common()) + "."
                 if recheck else ""), "",
              "## Latency and cost", "",
              f"- Whole replay per request (objection, three votes one after another, explanation): median {median(secs):.0f} s, "
              f"max {max(secs):.0f} s. One agent's round 2: median {median(vote_ms) / 1000:.1f} s.",
              f"- Tokens: {tin} in, {tout} out over {n} requests ({tin // n} and {tout // n} per request). "
              + (f"Cost at list price: ${cost_usd(model, tin, tout):.4f} in all, ${cost_usd(model, tin, tout) / n * 1000:.2f} per 1,000 requests."
                 if hosted and cost_usd(model, tin, tout) is not None else "Local model: $0."),
              ]
    for m in ("gpt-4o-mini", "claude-haiku-5-5", "claude-opus-5-5"):
        if m == model:
            continue
        if m in PRICES:
            lines.append(f"- The same tokens on {m}: ${cost_usd(m, tin, tout) / n * 1000:.2f} per 1,000 requests (list price).")
    lines += ["", "## The changed recommendations, by the labels", "",
              "The labellers judged the formula debate's top 3, so a stay the model picked may be unlabelled. Score = relevance "
              "+ suitability (0–4), per labeller.", "",
              "| Request | Formula pick | Labels | LLM pick | Labels | Mode (LLM) |", "|---|---|---|---|---|---|"]
    got = final_labels(LABELS / run_id)
    lab = {}
    if got:
        a, b, _ = got
        for lid, r in a.items():
            lab[(r["request_id"], r["property_id"])] = tuple(int(x[lid]["relevance"]) + int(x[lid]["suitability"]) for x in (a, b))
    verdicts = Counter()
    for k in changed:
        e = entries[k]
        f, m = e["formula"]["decision"]["property_id"], e["llm"]["decision"]["property_id"]
        lf, lm = lab.get((k, f)), lab.get((k, m))
        verdicts["unlabelled" if not (lf and lm) else "tie" if sum(lm) == sum(lf) else "better" if sum(lm) > sum(lf) else "worse"] += 1
        show = lambda x: "–" if x is None else f"{x[0]}, {x[1]}"  # noqa: E731
        lines.append(f"| {k} | {f} | {show(lf)} | {m} | {show(lm)} | {e['llm']['decision']['mode']} |")
    lines += ["", "By the two labellers' total: " + ", ".join(f"{k} {v}" for k, v in sorted(verdicts.items())) + ". The lower "
                  "favourite-rank mean above comes from ties: the favourite is broken by the formula debate's order.", "",
              "## Examples", ""]
    for k in (changed[:3] or list(entries)[:2]):
        e = entries[k]
        lines += [f"### {k}: {requests[k].get('request_text') or metrics.describe(requests[k])}", "",
                  f"Formula: {e['formula']['decision']['property_id']} ({e['formula']['decision']['mode']}). "
                  f"LLM: {e['llm']['decision']['property_id']} ({e['llm']['decision']['mode']}).", ""]
        for a, v in e["llm"]["agents"].items():
            lines.append(f"- **{a}** ({v['vote']['source']}) {v['vote']['choice']} {v['vote']['property_id'] or ''}: {v['vote']['reason']}")
        lines += ["", f"Explanation: {e['llm']['explanation']['text']}", ""]
    REPORTS.mkdir(exist_ok=True)
    path = REPORTS / (f"llm_debate_{run_id}.md" if model == "llama3.2:3b" else f"llm_debate_{run_id}_{model}.md")
    path.write_text("\n".join(lines) + "\n")
    print("\n".join(lines[:40]))
    print(f"Saved {path}")


POOL = load_pool()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", required=True)
    ap.add_argument("--model", default="llama3.2:3b")
    ap.add_argument("--provider", choices=("ollama", "openai"), default="ollama",
                    help="openai = OpenAI's API (OPENAI_API_KEY in your shell, never in a file you commit)")
    ap.add_argument("--limit", type=int, help="only this many more requests (to try it out)")
    ap.add_argument("--report-only", action="store_true")
    ap.add_argument("--redo", help="comma-separated request ids to run again, e.g. R16,R17")
    args = ap.parse_args(argv)
    if not args.report_only:
        asyncio.run(collect(args.run, args.model, args.limit, args.redo.split(",") if args.redo else None, args.provider))
    report(args.run, args.model)


if __name__ == "__main__":
    main()
