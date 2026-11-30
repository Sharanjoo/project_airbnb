"""Spec 7.5.4: from the approval study's feedback to a versioned change, and the check of
whether it helped.

    python -m bench.feedback --run eval_det_1             # report: themes, candidates, split check
    python -m bench.feedback --run eval_det_1 --no-split  # skip the split check (about 3 minutes)

1. Themes. Every edit and rejection reason in bench/approvals/*.json is coded with the
   keyword rules in THEMES (listed in the report, reason by reason, so the coding can be
   checked). A theme is enough to propose a change only when it comes back at least three
   times (the rule in bench.approvals).
2. Candidates. Each candidate is a set of Matching weights (the only thing a config version
   can change). The full debate is replayed for the 50 requests (bench.cases.replay_ranked,
   which reproduces the live run 50/50) and compared with matcher-v1, matcher-v2 and the
   filter-count baseline on: agreement with the people's decisions (the top pick is the stay
   they approved or chose; rejections left out), the labellers' favourite rank (Sharan and
   Timothy's adjudicated labels, which are independent of the feedback), precision@10,
   recall@10 and precision@3 against the answer key, and how many top picks change.
3. Split check. The agreement column is measured on the same decisions the themes came from.
   So the report also tunes the weights (every combination in steps of 0.1) on one person's
   decisions and scores the result on the other person's. If the gain does not carry over,
   a weight change is fitting noise.

Nothing here creates, promotes or rolls back a version; that is POST /ai/versions and
/promote, done by a person."""
import argparse
import itertools
import json
import re
from collections import Counter
from statistics import mean

from app.pool import load_pool

from . import metrics
from .approvals import FOLDER as APPROVALS
from .approvals import latest
from .cases import replay_ranked
from .compare import REPORTS
from .run import HERE, RESULTS
from .table731 import human_favourites, rank

THEMES = {
    "price": r"cheap|cost|\$\d|budget|price",
    "reviews": r"review|no rating|has a rating",
    "size": r"\d+ guests|guests exactly|sleeps \d|better-sized|oversized",
    "property type": r"cabin-style|actual cabin",
    "quiet": r"quiet|nois",
    "nothing fits": r"none of the requirements|no stay",
}
V1 = {"price": 0.40, "capacity": 0.25, "rating": 0.25, "extras": 0.10}
CANDIDATES = {
    "matcher-v1 (promoted)": V1,
    "matcher-v2 (Auditor objections)": {"price": 0.25, "capacity": 0.25, "rating": 0.35, "extras": 0.15},
    "matcher-v3 (feedback: price)": {"price": 0.50, "capacity": 0.25, "rating": 0.15, "extras": 0.10},
    "size variant (feedback: size, not registered)": {"price": 0.40, "capacity": 0.40, "rating": 0.15, "extras": 0.05},
}
AGENTS = ("matching", "risk", "fairness")
MIN_REPEATS = 3


def themes(reason: str | None) -> list[str]:
    text = (reason or "").lower()
    return [t for t, pattern in THEMES.items() if re.search(pattern, text)]


def decisions() -> list[dict]:
    files = sorted(f for f in APPROVALS.glob("*.json") if f.name != "summary.json")
    return latest([{**r, "person": json.loads(f.read_text())["person"]} for f in files for r in json.loads(f.read_text())["decisions"]])


def targets(rows: list[dict]) -> dict[str, str]:
    """request id -> the stay the person would book: the recommendation if approved, their
    choice if edited. Rejections have none."""
    return {r["request_id"]: r["chosen"] if r["decision"] == "edited" else r["recommended"] for r in rows if r["decision"] != "rejected"}


def tops(run: dict, pool, weights: dict | None, ids) -> dict[str, list[str]]:
    return {k: replay_ranked(run[k]["result"]["parsed_request"], pool, AGENTS, weights) for k in ids}


def evaluate(run: dict, pool, requests: dict, weights: dict | None, target: dict, favs: dict, base: dict | None = None):
    ranked = tops(run, pool, weights, run)
    p10, r10, p3, fav = [], [], [], []
    for k, top in ranked.items():
        rel = metrics.relevant(pool, requests[k]["expected"])
        if not rel:
            continue
        p10.append(metrics.precision_at(top, rel))
        r10.append(metrics.recall_at(top, rel))
        p3.append(metrics.precision_at(top, rel, 3))
        if favs.get(k):
            fav.append(rank(top, favs[k]))
    return {"agree": sum(ranked[k][0] == t for k, t in target.items()), "of": len(target),
            "favourite_rank": round(mean(fav), 2) if fav else None,"p10": round(mean(p10), 3), "r10": round(mean(r10), 3), "p3": round(mean(p3), 3),
            "changed": sum(ranked[k][0] != base[k][0] for k in ranked) if base else 0}, ranked


def grid() -> list[dict]:
    steps = [i / 10 for i in range(11)]
    out = []
    for p, c, r in itertools.product(steps, steps, steps):
        x = round(1 - p - c - r, 2)
        if x >= 0 and (p or c or r or x):
            out.append({"price": p, "capacity": c, "rating": r, "extras": x})
    return out


def split_check(run: dict, pool, target: dict) -> list[dict]:
    halves = {"farzaan": [k for k in target if k <= "R25"], "prajeet": [k for k in target if k >= "R26"]}
    combos = grid()
    picks = [{k: v[0] for k, v in tops(run, pool, w, target).items()} for w in combos]
    v1 = {k: v[0] for k, v in tops(run, pool, V1, target).items()}
    score = lambda pick, ks: sum(pick[k] == target[k] for k in ks)  # noqa: E731
    out = []
    for a, b in (("farzaan", "prajeet"), ("prajeet", "farzaan")):
        best = max(score(p, halves[a]) for p in picks)
        winners = [p for p in picks if score(p, halves[a]) == best]
        held = [score(p, halves[b]) for p in winners]
        out.append({"tuned_on": a, "n_tuned": len(halves[a]), "v1_tuned": score(v1, halves[a]), "best_tuned": best,
                    "ties": len(winners), "held_out": b, "n_held": len(halves[b]), "v1_held": score(v1, halves[b]),
                    "tuned_held_mean": round(mean(held), 1), "tuned_held_min": min(held), "tuned_held_max": max(held)})
    return out


def diagnose(run: dict, pool, rows: list[dict]) -> list[dict]:
    """For each edit: where each agent ranked the recommended stay and the chosen one."""
    from agents.scoring import RANKERS

    out = []
    for r in rows:
        if r["decision"] != "edited":
            continue
        req = run[r["request_id"]]["result"]["parsed_request"]
        lists = {a: [i["property_id"] for i in RANKERS[a](req, pool, None)["ranked"]] for a in AGENTS}
        prefers = [a for a, ids in lists.items() if r["chosen"] in ids and (r["recommended"] not in ids or ids.index(r["chosen"]) < ids.index(r["recommended"]))]
        out.append({"request_id": r["request_id"], "prefers_chosen": prefers})
    return out


def report(run_id: str, split: bool = True) -> str:
    pool = load_pool()
    run = json.loads((RESULTS / f"{run_id}.json").read_text())["entries"]
    requests = {r["id"]: r for r in metrics.load_requests(HERE / "requests.json", pool)}
    rows = decisions()
    target = targets(rows)
    favs, _ = human_favourites(run_id)
    coded = [(r, themes(r["reason"])) for r in sorted(rows, key=lambda r: r["request_id"]) if r["decision"] != "approved"]
    edits = [(r, t) for r, t in coded if r["decision"] == "edited"]
    count = Counter(t for _, ts in edits for t in ts)

    lines = [f"# Feedback to a versioned change (spec 7.5.4), run {run_id}", "",
             "Generated by `python -m bench.feedback` (method in its docstring). The decisions are the approval study's "
             f"({len(rows)} requests: {sum(r['decision'] == 'approved' for r in rows)} approved, {len(edits)} edited, "
             f"{sum(r['decision'] == 'rejected' for r in rows)} rejected).", "",
             "## 1. What the reasons say", "",
             f"Keyword rules: {'; '.join(f'**{t}** `{p}`' for t, p in THEMES.items())}.", "",
             "| Request | Person | Decision | Reason | Themes |", "|---|---|---|---|---|"]
    lines += [f"| {r['request_id']} | {r['person']} | {r['decision']} | {r['reason'] or '–'} | {', '.join(t) or '–'} |" for r, t in coded]
    lines += ["", f"Themes over the {len(edits)} edits (a theme counts once per edit; enough to propose a change at "
                  f"{MIN_REPEATS} or more):", ""]
    lines += [f"- {t}: {n} ({'enough' if n >= MIN_REPEATS else 'not enough'})" for t, n in count.most_common()]

    diag = diagnose(run, pool, rows)
    by_agent = Counter(a for d in diag for a in d["prefers_chosen"])
    lines += ["", "Which agent already preferred the stay the person chose (ranked it above the recommendation): "
                  + ", ".join(f"{a} {by_agent[a]}/{len(diag)}" for a in AGENTS) + ". "
              "No single agent consistently preferred what the people chose, and the recommendation is the debate's "
              "majority, so a change to one agent's scoring moves few top picks. A config version only changes "
              "Matching's weights.", ""]

    lines += ["## 2. Candidates on the fixed evaluation set", "",
              "| Version | Weights (price / capacity / rating / extras) | Agrees with the people's decision | "
              "Labellers' favourite, mean rank | Precision@10 | Recall@10 | Precision@3 | Top picks changed vs v1 |",
              "|---|---|---|---|---|---|---|---|"]
    base = None
    results = {}
    for name, w in CANDIDATES.items():
        res, ranked = evaluate(run, pool, requests, w, target, favs, base)
        base = base or ranked
        results[name] = res
        lines.append(f"| {name} | {w['price']:.2f} / {w['capacity']:.2f} / {w['rating']:.2f} / {w['extras']:.2f} | "
                     f"{res['agree']}/{res['of']} | {res['favourite_rank']} | {res['p10']} | {res['r10']} | {res['p3']} | {res['changed']} |")
    bl_p10, bl_r10, bl_p3, bl_fav = [], [], [], []
    for k, e in run.items():
        rel = metrics.relevant(pool, requests[k]["expected"])
        if not rel:
            continue
        ranked = metrics.filter_count_baseline(pool, e["result"]["parsed_request"])
        bl_p10.append(metrics.precision_at(ranked, rel))
        bl_r10.append(metrics.recall_at(ranked, rel))
        bl_p3.append(metrics.precision_at(ranked, rel, 3))
        if favs.get(k):
            bl_fav.append(rank(ranked, favs[k]))
    bl_agree = sum(metrics.filter_count_baseline(pool, run[k]["result"]["parsed_request"])[0] == t for k, t in target.items())
    lines.append(f"| Filter-count baseline (no model) | – | {bl_agree}/{len(target)} | {mean(bl_fav):.2f} | {mean(bl_p10):.3f} | "
                 f"{mean(bl_r10):.3f} | {mean(bl_p3):.3f} | – |")
    lines += ["", "The agreement column is in-sample: the themes came from these decisions. The labellers' favourite is the "
                  "independent check. precision@10 and recall@10 cannot move with weights (score banding).", ""]

    if split:
        lines += ["## 3. Does tuning the weights to the feedback carry over?", "",
                  f"Every weight combination in steps of 0.1 ({len(grid())}), tuned on one person's decisions, scored on the other's.", "",
                  "| Tuned on | v1 there | Best there | Versions tied | Scored on | v1 there | Tuned versions there (mean, min–max) |",
                  "|---|---|---|---|---|---|---|"]
        for s in split_check(run, pool, target):
            lines.append(f"| {s['tuned_on']} ({s['n_tuned']}) | {s['v1_tuned']} | {s['best_tuned']} | {s['ties']} | "
                         f"{s['held_out']} ({s['n_held']}) | {s['v1_held']} | {s['tuned_held_mean']} ({s['tuned_held_min']}–{s['tuned_held_max']}) |")
        lines += ["", "If the tuned versions do worse than v1 on the other person's decisions, the gain on the tuning half "
                      "is fitting noise, not a better ranking.", ""]
    path = REPORTS / f"feedback_{run_id}.md"
    REPORTS.mkdir(exist_ok=True)
    path.write_text("\n".join(lines) + "\n")
    (RESULTS / f"feedback_{run_id}.json").write_text(json.dumps({"themes": dict(count), "candidates": results,
                                                                  "weights": CANDIDATES}, indent=1))
    print("\n".join(lines))
    print(f"Saved {path}")
    return str(path)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", default="eval_det_1")
    ap.add_argument("--no-split", action="store_true")
    args = ap.parse_args(argv)
    report(args.run, split=not args.no_split)


if __name__ == "__main__":
    main()
