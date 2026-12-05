"""The spec 7.3.1 comparison table: five configurations on the same 50 requests.

    python -m bench.table731 --run eval_det_1

Rows (spec 7.3.1):
1. Filter-count baseline: every stay ranked by how many filters and required amenities it
   meets, no model (metrics.filter_count_baseline).
2. Single-agent matching only: the Matching agent's own top 10, no debate.
3. Full debate without the Bias Auditor: Matching and Risk debate (challenges, votes,
   decision rule) without the Fairness agent.
4. Full debate with the Bias Auditor: the run's live results.
5. Human label agreement ceiling: how far the two labellers agree with each other.

Rows 2 and 3 are replays of the agents' pure functions (agents/scoring.py, agents/debate.py)
with the run's parsed requests and weights; row 3 skips only the Chair's availability
check. Row 4 is replayed the same way as a check: the report says how many live results
the replay reproduces.

Ground truth (our 7.3.1 deviation, see docs/slice5-ai-agents.md): precision@10 and
recall@10 use the hand-written constraint answer key in requests.json. Mean rank of the
top pick is given two ways: the first stay that meets every requirement (answer key), and
the labellers' favourite (the best-labelled of the full debate's top 3, after
adjudication where it is done). The second one favours row 4, because the labellers only
saw row 4's top 3; the report says so. A stay outside the top 10 counts as rank 11.

If `python -m bench.llm_eval` has been run, a sixth row adds the full debate with the votes
written by the local model (bench/results/llm_<run>_<model>.json), on the requests it covers.

Writes bench/reports/table731_<run>.md."""
import json
import argparse
from statistics import mean

from agents.scoring import RANKERS
from app.pool import load_pool

from . import metrics
from .agree import final_labels
from .cases import replay_ranked
from .compare import REPORTS, load
from .fairness import version_weights
from .labels import LABELS
from .run import HERE, RESULTS

K = metrics.K
CONFIGS = ("Filter-count baseline", "Single-agent matching only", "Full debate without Bias Auditor", "Full debate with Bias Auditor")


def rank(ranked: list[str], pid: str | None) -> int | None:
    if pid is None:
        return None
    return ranked.index(pid) + 1 if pid in ranked[:K] else K + 1


def favourite(rows: list[dict], value) -> str | None:
    """The labelled stay with the highest relevance + suitability (ties: the debate's own
    order), if anyone found it relevant at all."""
    scored = [(value(r, "relevance") + value(r, "suitability"), -int(r["rank"]), r["property_id"]) for r in rows]
    best = max(scored, default=None)
    return best[2] if best and best[0] > 0 else None


def human_favourites(run_id: str) -> tuple[dict[str, str], dict] | None:
    """request id -> the labellers' favourite stay, plus the agreement-ceiling numbers."""
    got = final_labels(LABELS / run_id)
    if not got:
        return None
    a, b, final = got
    by_req: dict[str, list[str]] = {}
    for lid, row in a.items():
        by_req.setdefault(row["request_id"], []).append(lid)

    def value_final(row, f):
        lid = row["label_id"]
        if final.get(lid):
            return int(final[lid][f])
        return (int(a[lid][f]) + int(b[lid][f])) / 2  # not settled yet: the mean of the two

    fav, same, own_pairs = {}, 0, []
    for req_id, lids in by_req.items():
        fav[req_id] = favourite([a[i] for i in lids], value_final)
        fa = favourite([a[i] for i in lids], lambda r, f: int(r[f]))
        fb = favourite([b[i] for i in lids], lambda r, f: int(r[f]))
        same += fa == fb
        own_pairs.append((fa, fb))
    rel = [(int(a[i]["relevance"]) >= 1, int(b[i]["relevance"]) >= 1) for i in a]
    both, either = sum(x and y for x, y in rel), sum(x or y for x, y in rel)
    settled_rows = sum(v is not None for v in final.values())
    ceiling = {"requests": len(by_req), "same_favourite": same, "relevant_agreement": round(sum(x == y for x, y in rel) / len(rel), 3),
               "relevant_overlap": round(both / either, 3) if either else None, "rows": len(rel),
               "settled_rows": settled_rows, "adjudicated": settled_rows == len(final)}
    return fav, ceiling


def llm_runs(run_id: str) -> dict[str, dict]:
    """label -> {request id: top 10} from each saved bench.llm_eval run of this run."""
    out = {}
    for path in sorted(RESULTS.glob(f"llm_{run_id}_*.json")):
        saved = json.loads(path.read_text())
        out[f"Full debate, votes written by {saved['model']}"] = {k: e["llm"]["ranked"] for k, e in saved["entries"].items()}
    return out


def evaluate(data: dict, pool, requests: dict, weights: dict | None, favs: dict | None,
             extra: dict[str, dict] | None = None) -> tuple[dict, int, int]:
    extra = extra or {}
    per = {c: {"p10": [], "r10": [], "key_rank": [], "human_rank": []} for c in (*CONFIGS, *extra)}
    reproduced = done = 0
    for req_id, e in data["entries"].items():
        res = e.get("result")
        if not res:
            continue
        done += 1
        parsed, rel = res["parsed_request"], metrics.relevant(pool, requests[req_id]["expected"])
        live = res["ranked"]
        replay_full = replay_ranked(parsed, pool, ("matching", "risk", "fairness"), weights)
        reproduced += replay_full == live[:K]
        lists = {
            CONFIGS[0]: metrics.filter_count_baseline(pool, parsed),
            CONFIGS[1]: [i["property_id"] for i in RANKERS["matching"](parsed, pool, weights)["ranked"]][:K],
            CONFIGS[2]: replay_ranked(parsed, pool, ("matching", "risk"), weights),
            CONFIGS[3]: live[:K],
            **{label: lists[req_id] for label, lists in extra.items() if req_id in lists},
        }
        for c, ranked in lists.items():
            if not rel:
                continue  # the five impossible requests: no relevant stay, metrics not defined
            per[c]["p10"].append(metrics.precision_at(ranked, rel))
            per[c]["r10"].append(metrics.recall_at(ranked, rel))
            per[c]["key_rank"].append(metrics.first_relevant(ranked, rel) or K + 1)
            if favs and favs.get(req_id):
                per[c]["human_rank"].append(rank(ranked, favs[req_id]))
    out = {c: {"precision_at_10": round(mean(v["p10"]), 3), "recall_at_10": round(mean(v["r10"]), 3),
               "mean_rank_first_relevant": round(mean(v["key_rank"]), 2),
               "mean_rank_labellers_favourite": round(mean(v["human_rank"]), 2) if v["human_rank"] else None,
               "scored_requests": len(v["p10"]), "favourite_requests": len(v["human_rank"])} for c, v in per.items()}
    return out, reproduced, done


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", required=True)
    args = ap.parse_args(argv)
    data, pool = load(args.run), load_pool()
    requests = {r["id"]: r for r in metrics.load_requests(HERE / "requests.json", pool)}
    done = [e for e in data["entries"].values() if e.get("result")]
    weights = version_weights({e["result"]["config_version"] for e in done})
    human = human_favourites(args.run)
    favs, ceiling = human if human else (None, None)
    extra = llm_runs(args.run)
    rows, reproduced, n = evaluate(data, pool, requests, weights, favs, extra)

    def notes(c):
        return {
            CONFIGS[0]: "No model. Partial matches can enter the top 10 below full matches.",
            CONFIGS[1]: "Matching agent's round-0 ranking alone.",
            CONFIGS[2]: "Replayed debate, Matching + Risk.",
            CONFIGS[3]: f"Live run {args.run}; the replay reproduces {reproduced}/{n} of its top 10s.",
        }.get(c) or (f"Replayed debate; the model named in the row wrote the votes and answers (bench.llm_eval), "
                     f"{rows[c]['scored_requests']} scored requests.")

    lines = [f"# Spec 7.3.1 comparison, run {args.run}", "",
             "Generated by `python -m bench.table731` (method in its docstring). precision@10 and recall@10 against the "
             f"constraint answer key over the {rows[CONFIGS[0]]['scored_requests']} requests that have a relevant stay "
             "(the 5 impossible ones have none). Rank 11 = not in the top 10.", "",
             "| Configuration | Precision@10 | Recall@10 | Mean rank of top pick: first relevant (answer key) "
             "| Mean rank of top pick: labellers' favourite | Notes |", "|---|---|---|---|---|---|"]
    for c in (*CONFIGS, *extra):
        r = rows[c]
        fav = "–" if r["mean_rank_labellers_favourite"] is None else f"{r['mean_rank_labellers_favourite']} ({r['favourite_requests']} req.)"
        lines.append(f"| {c} | {r['precision_at_10']} | {r['recall_at_10']} | {r['mean_rank_first_relevant']} | {fav} | {notes(c)} |")
    if ceiling:
        state = "after adjudication" if ceiling["adjudicated"] else \
            f"before adjudication ({ceiling['settled_rows']}/{ceiling['rows']} rows settled so far)"
        lines.append(
            f"| Human label agreement ceiling | – | – | – | same favourite in {ceiling['same_favourite']}/{ceiling['requests']} "
            f"| Two labellers on the top 3 ({ceiling['rows']} rows): relevant/not agreement {ceiling['relevant_agreement']:.0%}, "
            f"overlap of the stays each called relevant {ceiling['relevant_overlap']}; {state}. P@10/R@10 need pre-run top-10 "
            "lists, which we did not make (deviation). |")
    else:
        lines.append("| Human label agreement ceiling | – | – | – | – | Labels not in yet. |")
    lines += ["", "Reading: precision@10 and recall@10 only move when a configuration lets a stay that misses a requirement "
                  "into the top 10. Hard constraints always rank first in every configuration, so rows 1–4 are within a few "
                  "thousandths there; they differ only when fewer than 10 stays meet everything and the near misses that fill "
                  "the list differ. The real difference is the order inside the eligible stays, which the labellers' favourite column shows. "
                  "That column favours row 4: the labellers only judged row 4's top 3.", ""]
    REPORTS.mkdir(exist_ok=True)
    path = REPORTS / f"table731_{args.run}.md"
    path.write_text("\n".join(lines))
    print("\n".join(lines))
    print(f"Saved {path}")


if __name__ == "__main__":
    main()
