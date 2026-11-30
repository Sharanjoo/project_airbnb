"""Human-in-the-loop study (spec 7.3.2): at least 30 recommendations, each approved as-is,
edited or rejected by a person in the app, with the reason. Also the feedback evidence
for spec 7.5.4.

    python -m bench.approvals assign                 # who enters which benchmark request
    python -m bench.approvals export --name farzaan  # after deciding them in the app
    python -m bench.approvals report                 # everyone's exports together

The decisions are made on the AI match page (approve / edit / reject, with a reason) and
are stored by the AI service on the task (ai_tasks.approval) and as feedback, with the
trace_id. `export` copies the decided tasks of the benchmark requests from your local
MongoDB into bench/approvals/<name>.json so they can be committed; tasks that are not one
of the 50 benchmark requests (your own tests) are left out. Nothing here makes a decision."""
import argparse
import json
import os
import re
import sys
from collections import Counter
from pathlib import Path

from app.pool import load_pool

from . import metrics
from .compare import REPORTS
from .run import HERE, now_iso

FOLDER = HERE / "approvals"
# Not the two labellers: the people deciding have not seen the labels or the answer key.
ASSIGN = {"farzaan": ("R01", "R25"), "prajeet": ("R26", "R50")}
MIN_DECISIONS = 30


def norm(text: str | None) -> str:
    return re.sub(r"\s+", " ", (text or "").strip().lower()).rstrip(".!")


def match_request(request: dict, requests: list[dict]) -> str | None:
    """The benchmark request id a task was made from: same text (case and spacing aside),
    or for a filters-only request, the same filters."""
    text = norm(request.get("request_text"))
    if text:
        hits = [r["id"] for r in requests if norm(r.get("request_text")) == text]
        return hits[0] if len(hits) == 1 else None
    given = {k: v for k, v in (request.get("structured") or {}).items() if v not in (None, [], "")}
    hits = [r["id"] for r in requests if not r.get("request_text") and
            {k: v for k, v in (r.get("structured") or {}).items() if v not in (None, [], "")} == given]
    return hits[0] if len(hits) == 1 else None


def what_to_enter(r: dict) -> str:
    parts = []
    if r.get("request_text"):
        parts.append(f"text: \"{r['request_text']}\"")
    for k, v in (r.get("structured") or {}).items():
        if v not in (None, []):
            parts.append(f"{k.replace('_', ' ')}: {', '.join(v) if isinstance(v, list) else v}")
    if r.get("check_in"):
        parts.append(f"check in {r['check_in']}, check out {r['check_out']}")
    return "; ".join(parts)


def assign(requests: list[dict]):
    lines = ["# Approval study (spec 7.3.2): who enters what", "",
             "Log in as a guest, open AI match, enter the request exactly as below (copy the text; set the fields "
             "listed), wait for the verdict, then decide as a real guest would:", "",
             "- **Approve** if you would book the recommended stay as it is.",
             "- **Edit** if another stay from the debate is better: pick it, and say why in the reason box.",
             "- **Reject** if none of it is acceptable: say why.", "",
             "Always write a short reason for an edit or a rejection; for an approval it is optional. Judge the "
             "recommendation, not the speed. Then run `python -m bench.approvals export --name <you>` and commit the file.", ""]
    for name, (lo, hi) in ASSIGN.items():
        mine = [r for r in requests if lo <= r["id"] <= hi]
        lines += [f"## {name.title()}: {lo}–{hi} ({len(mine)} requests)", "", "| Id | Enter |", "|---|---|"]
        lines += [f"| {r['id']} | {what_to_enter(r)} |" for r in mine]
        lines.append("")
    FOLDER.mkdir(exist_ok=True)
    path = FOLDER / "assignments.md"
    path.write_text("\n".join(lines))
    print(f"Saved {path}")


def export(name: str, since: str | None, mongo_url: str, mongo_db: str, requests: list[dict]):
    from pymongo import MongoClient

    query = {"approval.decision": {"$in": ["approved", "edited", "rejected"]}}
    if since:
        query["created_at"] = {"$gte": since}
    rows, skipped = [], 0
    with MongoClient(mongo_url, serverSelectionTimeoutMS=5000) as mc:
        for t in mc[mongo_db].ai_tasks.find(query, {"_id": 0}).sort("created_at", 1):
            req_id = match_request(t.get("request") or {}, requests)
            if not req_id:
                skipped += 1
                continue
            a, res = t["approval"], t.get("result") or {}
            rows.append({"request_id": req_id, "task_id": t["task_id"], "trace_id": t["trace_id"], "user_id": t["user_id"],
                         "config_version": t.get("config_version"), "decision": a["decision"], "recommended": a["recommended"],
                         "chosen": a.get("chosen"), "reason": a.get("reason"), "decided_at": a.get("decided_at"),
                         "decision_mode": (res.get("decision") or {}).get("mode"), "created_at": str(t.get("created_at"))})
    if not rows:
        sys.exit("No decided benchmark requests found in this MongoDB. Decide them on the AI match page first.")
    FOLDER.mkdir(exist_ok=True)
    path = FOLDER / f"{name.lower()}.json"
    path.write_text(json.dumps({"person": name, "exported_at": now_iso(), "decisions": rows}, indent=1))
    print(f"Saved {len(rows)} decisions to {path}" + (f" ({skipped} other decided tasks left out)" if skipped else ""))


def latest(rows: list[dict]) -> list[dict]:
    """One decision per request and person: the last one, if someone repeated a request."""
    keep = {}
    for r in sorted(rows, key=lambda r: r["decided_at"] or ""):
        keep[(r["person"], r["request_id"])] = r
    return list(keep.values())


def summarize(rows: list[dict]) -> dict:
    n = len(rows)
    count = Counter(r["decision"] for r in rows)
    return {"decisions": n, "approved": count["approved"], "edited": count["edited"], "rejected": count["rejected"],
            "approval_rate": round(count["approved"] / n, 3) if n else None,
            "accepted_incl_edits": round((count["approved"] + count["edited"]) / n, 3) if n else None,
            "by_mode": {m: dict(Counter(r["decision"] for r in rows if r["decision_mode"] == m))
                        for m in sorted({r["decision_mode"] for r in rows if r["decision_mode"]})}}


def report(pool):
    files = sorted(f for f in FOLDER.glob("*.json") if f.name != "summary.json")
    if not files:
        sys.exit(f"No exports in {FOLDER}; run export first")
    rows = latest([{**r, "person": json.loads(f.read_text())["person"]} for f in files for r in json.loads(f.read_text())["decisions"]])
    s = summarize(rows)
    title = lambda pid: pool.by_id[pid]["title"] if pid and pid in pool.by_id else "–"  # noqa: E731
    methods = {f.stem: json.loads(f.read_text()).get("method", "app") for f in files}
    how = ("Each row is a real decision made in the app on a benchmark request" if set(methods.values()) == {"app"} else
           "Each row is a real decision by a person on a benchmark request: "
           + "; ".join(f"{n} {'in the app' if m == 'app' else 'on the review page of the recorded run (bench/review), entered in a workbook'}"
                       for n, m in methods.items()))
    lines = ["# Approval study (spec 7.3.2)", "",
             f"Generated by `python -m bench.approvals report` from bench/approvals/*.json ({', '.join(f.stem for f in files)}). "
             f"{how}; the task and trace ids are in the files.", ""]
    if s["decisions"] < MIN_DECISIONS:
        lines += [f"**Only {s['decisions']} decisions so far; the spec asks for at least {MIN_DECISIONS}.**", ""]
    lines += ["| | Count | Share |", "|---|---|---|"]
    for k in ("approved", "edited", "rejected"):
        lines.append(f"| {k} {'as-is' if k == 'approved' else ''} | {s[k]} | {s[k] / s['decisions']:.0%} |")
    lines += ["", f"**Approval rate (approved as-is): {s['approval_rate']}** over {s['decisions']} recommendations. "
                  f"Approved or edited to another stay from the same debate: {s['accepted_incl_edits']}.", "",
              "By how the Chair decided: " + "; ".join(f"{m}: {dict(c)}" for m, c in s["by_mode"].items()), "",
              "## Edits and rejections, with reasons", "", "| Request | Person | Decision | Recommended | Chosen instead | Reason |",
              "|---|---|---|---|---|---|"]
    for r in sorted(rows, key=lambda r: r["request_id"]):
        if r["decision"] != "approved":
            lines.append(f"| {r['request_id']} | {r['person']} | {r['decision']} | {title(r['recommended'])} | "
                         f"{title(r['chosen']) if r['chosen'] else '–'} | {r['reason'] or '(no reason given)'} |")
    reasons = Counter(norm(r["reason"]) for r in rows if r["decision"] != "approved" and r["reason"])
    lines += ["", "## Feedback for spec 7.5.4", "",
              "A change is proposed only when the same reason comes back at least three times; a one-off reason, or an "
              "edit with no reason, is kept as feedback but is not enough to change a weight or rule.", ""]
    lines += [f"- \"{k}\": {v}x" + (" (enough to propose a change)" if v >= 3 else " (insufficient alone)") for k, v in reasons.most_common()] \
        or ["- No reasons recorded yet."]
    REPORTS.mkdir(exist_ok=True)
    path = REPORTS / "approvals.md"
    path.write_text("\n".join(lines) + "\n")
    (FOLDER / "summary.json").write_text(json.dumps({**s, "computed_at": now_iso()}, indent=1))
    print("\n".join(lines[:16]))
    print(f"Saved {path}")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("assign")
    ex = sub.add_parser("export")
    ex.add_argument("--name", required=True)
    ex.add_argument("--since", help="only tasks created at or after this UTC time, e.g. 2026-11-29T00:00")
    ex.add_argument("--mongo", default=os.getenv("BENCH_MONGO_URL", "mongodb://localhost:27018"))
    ex.add_argument("--mongo-db", default=os.getenv("MONGO_DB", "airbnb"))
    sub.add_parser("report")
    args = ap.parse_args(argv)
    pool = load_pool()
    requests = metrics.load_requests(HERE / "requests.json", pool)
    if args.cmd == "assign":
        assign(requests)
    elif args.cmd == "export":
        export(args.name, args.since, args.mongo, args.mongo_db, requests)
    else:
        report(pool)


if __name__ == "__main__":
    main()
