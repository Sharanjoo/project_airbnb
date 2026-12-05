"""Side-by-side table of two or more benchmark runs: the before-and-after for a config
version change, the LLM parser against the rules, or routing and the cache.

    python -m bench.compare eval_det_1 eval_det_2
    python -m bench.compare eval_llm_2 eval_route_1 eval_route_2 --out llm-routing

Writes bench/reports/<out or a_vs_b>.md and prints it. Everything comes from the stored
results; nothing is re-run. Cost figures are estimates and say how they were made."""
import argparse
import json
import sys
from collections import Counter
from pathlib import Path
from statistics import mean, median

from app.llm import PRICES
from app.pool import load_pool

from . import metrics
from .run import RESULTS

HERE = Path(__file__).resolve().parent
REPORTS = HERE / "reports"
FRONTIER, HOSTED_SMALL = "claude-opus-5-5", "claude-haiku-5-5"
BRIEF_RATIO = 10  # slide 6: "assume the frontier model costs 10 times more than the small model"
BRIEF_PRICES = {HOSTED_SMALL: PRICES[HOSTED_SMALL], FRONTIER: tuple(BRIEF_RATIO * x for x in PRICES[HOSTED_SMALL])}


def load(run_id: str) -> dict:
    path = RESULTS / f"{run_id}.json"
    if not path.exists():
        sys.exit(f"No results at {path}")
    return json.loads(path.read_text())


def done(data: dict) -> list[dict]:
    return [e for e in data["entries"].values() if e.get("result")]


def character(data: dict, pool) -> dict:
    """What kind of stay the agents put first, using the parsed requirements."""
    rows = done(data)
    out = {"top_price": [], "top_rating": [], "cheapest_first": 0, "new_in_top3": 0, "with_choice": 0}
    for e in rows:
        res = e["result"]
        top = pool.by_id[res["ranked"][0]]
        out["top_price"].append(top["nightly_price"])
        if top["rating"] is not None:
            out["top_rating"].append(top["rating"])
        eligible = [p for p in pool.properties if not metrics.failures(p, res["parsed_request"])]
        if len(eligible) >= 2:
            out["with_choice"] += 1
            out["cheapest_first"] += top["property_id"] == min(eligible, key=lambda p: (p["nightly_price"], p["property_id"]))["property_id"]
        out["new_in_top3"] += any(pool.by_id[p]["rating"] is None for p in res["ranked"][:3])
    n = len(rows) or 1
    return {"top_pick_mean_price": round(mean(out["top_price"]), 1) if out["top_price"] else None,
            "top_pick_mean_rating": round(mean(out["top_rating"]), 2) if out["top_rating"] else None,
            "cheapest_eligible_first": f"{out['cheapest_first']}/{out['with_choice']}",
            "new_listing_in_top3": f"{out['new_in_top3']}/{n}"}


def changes(a: dict, b: dict) -> dict:
    """How many requests got another top pick / top 3 in run b than in run a."""
    both = [k for k in a["entries"] if (a["entries"][k].get("result") and (b["entries"].get(k) or {}).get("result"))]
    ra = {k: a["entries"][k]["result"]["ranked"] for k in both}
    rb = {k: b["entries"][k]["result"]["ranked"] for k in both}
    return {"requests": len(both), "top_pick_changed": sum(ra[k][0] != rb[k][0] for k in both),
            "top3_changed": sum(set(ra[k][:3]) != set(rb[k][:3]) for k in both),
            "examples": [k for k in both if ra[k][0] != rb[k][0]][:8]}


def cost(data: dict, measured_from: list[dict] | None = None, prices: dict | None = None) -> dict | None:
    """Estimated parser LLM cost for the run's text requests under four set-ups.

    Token counts: measured where the small model ran (Ollama's own counts). For the
    other requests: the measured mean prompt size, adjusted by the request's length at
    ~4 characters per token, and the measured mean answer size. Claude's tokenizer
    counts differently, so treat the dollar figures as estimates; the ratios matter."""
    entries = [e for e in data["entries"].values() if (e.get("request") or {}).get("request_text")]
    pool = [e for d in (measured_from or [data]) for e in d["entries"].values()
            if (e.get("request") or {}).get("request_text") and (e.get("usage") or {}).get("prompt_tokens")]
    measured = pool
    if not measured:
        return None
    text_tokens = lambda e: len(e["request"]["request_text"]) / 4  # noqa: E731
    base_in = mean(e["usage"]["prompt_tokens"] - text_tokens(e) for e in measured)
    out_tok = mean(e["usage"]["completion_tokens"] for e in measured)

    def tokens(e):
        u = e.get("usage") or {}
        return (u["prompt_tokens"], u["completion_tokens"]) if u.get("prompt_tokens") else (base_in + text_tokens(e), out_tok)

    def price(model, e):
        pin, pout = (prices or PRICES)[model]
        t_in, t_out = tokens(e)
        return (t_in * pin + t_out * pout) / 1_000_000

    tier = lambda e: (e.get("route") or {}).get("tier") or "small"  # noqa: E731
    hit = lambda e: (e.get("cache") or {}).get("status") == "hit"  # noqa: E731
    scenarios = {
        f"Every request to the frontier model ({FRONTIER})": sum(price(FRONTIER, e) for e in entries),
        f"Every request to a hosted small model ({HOSTED_SMALL})": sum(price(HOSTED_SMALL, e) for e in entries),
        f"Routed: rules free, small tier on {HOSTED_SMALL}, frontier tier on {FRONTIER}":
            sum(price(FRONTIER if tier(e) == "frontier" else HOSTED_SMALL, e) for e in entries if tier(e) != "rules"),
        "Routed + semantic cache (hits cost nothing)":
            sum(price(FRONTIER if tier(e) == "frontier" else HOSTED_SMALL, e) for e in entries if tier(e) != "rules" and not hit(e)),
        "Routed + cache, small tier on local Ollama ($0 per token)":
            sum(price(FRONTIER, e) for e in entries if tier(e) == "frontier" and not hit(e)),
    }
    top = next(iter(scenarios.values()))
    return {"text_requests": len(entries), "measured_calls": len(measured), "mean_prompt_tokens": round(base_in),
            "mean_answer_tokens": round(out_tok),
            "scenarios": {k: {"usd": round(v, 6), "per_1000_requests": round(v / len(entries) * 1000, 4),
                              "vs_all_frontier": "baseline" if v == top else f"{top / v:.0f}x cheaper" if v else "no model cost"}
                          for k, v in scenarios.items()}}


def row(name, values):
    return f"| {name} | " + " | ".join("–" if v is None else str(v) for v in values) + " |"


def report(runs: list[dict], pool) -> str:
    ids = [d["run_id"] for d in runs]
    s = [d["summary"] for d in runs]
    lines = [f"# Benchmark comparison: {' vs '.join(ids)}", "",
             "Generated by `python -m bench.compare` from bench/results/. Notes per run:", ""]
    lines += [f"- **{d['run_id']}**: {d.get('note') or 'no note'}; config "
              f"{sorted({e['result']['config_version'] for e in done(d)})}" for d in runs]
    head = ["", "| | " + " | ".join(ids) + " |", "|---|" + "---|" * len(ids)]
    lines += ["", "## Answer-key metrics (requests with a relevant stay)"] + head
    for label, key in [("precision@10", "precision_at_10"), ("recall@10", "recall_at_10"), ("precision@3", "precision_at_3"),
                       ("mean rank of first relevant", "mean_rank"), ("top pick relevant", "top_pick_relevant")]:
        lines.append(row(f"agents {label}", [x["agents"].get(key) for x in s]))
    for label, key in [("precision@10", "precision_at_10"), ("recall@10", "recall_at_10"), ("precision@3", "precision_at_3"),
                       ("mean rank", "mean_rank")]:
        lines.append(row(f"baseline {label}", [x["baseline"].get(key) for x in s]))
    lines.append(row("parser exact", [x["parser"]["exact"] for x in s]))
    lines.append(row("no-match requests that said so", [f"{x['no_match']['said_so']}/{x['no_match']['requests']}" for x in s]))

    lines += ["", "## Debate"] + head
    lines.append(row("completed", [f"{x['completed']}/{x['requests']}" for x in s]))
    for mode in ("consensus", "majority", "forced"):
        lines.append(row(f"decision {mode}", [x["decision_modes"].get(mode, 0) for x in s]))
    lines.append(row("mean disagreement score", [x["disagreement"]["mean"] for x in s]))
    lines.append(row("agent timeouts", [x["agent_timeouts"] for x in s]))

    lines += ["", "## What the agents put first"] + head
    ch = [character(d, pool) for d in runs]
    for k in ch[0]:
        lines.append(row(k.replace("_", " "), [c[k] for c in ch]))
    for d in runs[1:]:
        c = changes(runs[0], d)
        lines.append("")
        lines.append(f"{d['run_id']} against {ids[0]}: top pick changed in {c['top_pick_changed']}/{c['requests']} requests, "
                     f"top 3 changed in {c['top3_changed']}/{c['requests']}" + (f" (e.g. {', '.join(c['examples'])})" if c["examples"] else "") + ".")

    lines += ["", "## Latency (ms)"] + head
    for phase in ("parse", "total"):
        for q in ("p50", "p95"):
            lines.append(row(f"{phase} {q}", [x["latency_ms"][phase][q] for x in s]))

    llm = [metrics.llm_summary(list(d["entries"].values())) for d in runs]  # recomputed, so old runs follow today's rules
    if any(m["tiers"] or m["llm_calls"] for m in llm):
        lines += ["", "## Parser LLM: routing, cache, tokens"] + head
        for t in ("rules", "small", "frontier"):
            lines.append(row(f"routed to {t}", [m["tiers"].get(t, 0) if m["tiers"] else "routing off" for m in llm]))
        lines.append(row("cache hits / misses", [f"{m['cache'].get('hit', 0)}/{m['cache'].get('miss', 0)}" if m["cache"] else "cache off" for m in llm]))
        lines.append(row("cache hit rate", [m["cache_hit_rate"] for m in llm]))
        lines.append(row("LLM calls", [m["llm_calls"] for m in llm]))
        lines.append(row("tokens in / out", [f"{m['prompt_tokens']}/{m['completion_tokens']}" for m in llm]))
        lines.append(row("LLM fallbacks to rules", [x["llm_fallbacks"] for x in s]))
        for d in runs:
            if not any(e.get("route") or e.get("usage") for e in d["entries"].values()):
                continue
            c = cost(d, runs)
            if not c:
                continue
            lines += ["", f"### Estimated parser cost, {d['run_id']} ({c['text_requests']} text requests)", "",
                      f"Token sizes from {c['measured_calls']} measured small-model calls in these runs: about {c['mean_prompt_tokens']} prompt tokens "
                      f"plus the request, and {c['mean_answer_tokens']} answer tokens. List prices: "
                      + ", ".join(f"{m} ${PRICES[m][0]:g}/${PRICES[m][1]:g} per million in/out" for m in (FRONTIER, HOSTED_SMALL))
                      + ". Estimates: Claude counts tokens differently and its structured output adds the schema to the prompt; "
                      "the ratios depend on this run's traffic mix (how many requests the rules could read alone).", "",
                      "| Set-up | This run (USD) | Per 1,000 requests | Against all-frontier |", "|---|---|---|---|"]
            for name, v in c["scenarios"].items():
                lines.append(f"| {name} | {v['usd']:.6f} | {v['per_1000_requests']:.4f} | {v['vs_all_frontier']} |")
            b = cost(d, runs, BRIEF_PRICES)
            lines += ["", f"Same traffic under the brief's assumption (slide 6): the frontier model costs {BRIEF_RATIO}x the small "
                      f"model (small at {HOSTED_SMALL} list price, frontier at {BRIEF_RATIO}x that).", "",
                      "| Set-up | This run (USD) | Per 1,000 requests | Against all-frontier |", "|---|---|---|---|"]
            for name, v in b["scenarios"].items():
                lines.append(f"| {name.replace(f'frontier model ({FRONTIER})', 'frontier model (10x the small one)').replace(FRONTIER, '10x frontier')} | {v['usd']:.6f} | {v['per_1000_requests']:.4f} | {v['vs_all_frontier']} |")
    return "\n".join(lines) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("runs", nargs="+")
    ap.add_argument("--out", help="report name (default: the run ids joined with _vs_)")
    args = ap.parse_args(argv)
    runs = [load(r) for r in args.runs]
    for d in runs:
        if "summary" not in d:
            sys.exit(f"{d['run_id']} has no summary yet; run python -m bench.run --run {d['run_id']} once")
    text = report(runs, load_pool())
    REPORTS.mkdir(exist_ok=True)
    path = REPORTS / f"{args.out or '_vs_'.join(args.runs)}.md"
    path.write_text(text)
    print(text)
    print(f"Saved {path}")


if __name__ == "__main__":
    main()
