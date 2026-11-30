"""Review sheets: the approval study (spec 7.3.2) and the adjudication done from a page and
a spreadsheet, instead of re-entering 50 requests in the app one by one.

    python -m bench.review make                       # bench/review/: page + three workbooks
    python -m bench.review read-approvals --name farzaan --file approvals_farzaan.xlsx
    python -m bench.review read-adjudication --file adjudication.xlsx

`make` takes the recorded benchmark run (default eval_det_1: the live stack, rule-based
debate, real task and trace ids) and shows each request the way the app's verdict screen
does: what the guest asked, what the AI understood, the recommended stay with its facts, the
explanation (rebuilt with the app's own explain()), how the agents voted, dissent, risks and
the other nine stays. The votes come from the replay in bench/results/llm_<run>_*.json and are
only shown when the replay's decision and ranking match the recorded run.

Nothing here makes a decision or a label. The workbooks start empty; the people fill them in.
`read-approvals` turns a filled workbook into bench/approvals/<name>.json (the same rows as
`bench.approvals export`, marked method=review_sheet), and `read-adjudication` writes the
agreed values into bench/labels/<run>/disagreements.csv, so `bench.approvals report` and
`bench.agree` work as before. Needs openpyxl (pip install openpyxl)."""
import argparse
import csv
import html
import json
import re
import sys
from pathlib import Path

from agents.debate import explain, facts
from agents.scoring import failures
from app.pool import load_pool

from . import metrics
from .agree import AGREED, read_adjudication
from .approvals import ASSIGN
from .approvals import FOLDER as APPROVALS
from .labels import LABEL_FIELDS
from .run import HERE, RESULTS, now_iso

OUT = HERE / "review"
LABELS = HERE / "labels"
DECISIONS = {"approve": "approved", "approved": "approved", "edit": "edited", "edited": "edited",
             "reject": "rejected", "rejected": "rejected"}
SCALES = {"relevance": "0 = no, 1 = partly (misses something minor), 2 = yes",
          "suitability": "0 = no, 1 = acceptable, 2 = a good choice",
          "filters_correct": "yes / no: meets every hard requirement stated in the request",
          "fairness_concern": "yes / no: looks ranked for a bad reason, or something seems unfair"}


class ReviewError(Exception):
    pass


# ---------------------------------------------------------------- data

def load_run(run_id: str) -> dict:
    path = RESULTS / f"{run_id}.json"
    if not path.exists():
        raise ReviewError(f"{path} not found")
    return json.loads(path.read_text())


def load_votes(run_id: str, run: dict) -> dict:
    """request id -> formula votes from the replay, only where it reproduces the recorded run."""
    out = {}
    for path in sorted(RESULTS.glob(f"llm_{run_id}_*.json")):
        for rid, e in json.loads(path.read_text())["entries"].items():
            rec = (run["entries"].get(rid) or {}).get("result") or {}
            f = e.get("formula") or {}
            if f and rec and f["decision"]["property_id"] == rec["recommended"]["property_id"] and f["ranked"] == rec["ranked"]:
                out[rid] = f["votes"]
        break
    return out


def asked(request: dict) -> str:
    if request.get("request_text"):
        return request["request_text"]
    s = request.get("structured") or {}
    parts = [f"{k.replace('_', ' ')}: {', '.join(v) if isinstance(v, list) else v}" for k, v in s.items() if v not in (None, [], "")]
    return "Filters only (no text): " + "; ".join(parts)


def understood(req: dict) -> str:
    parts = [req.get("city") or "any city", f"{req['guests']} guests" if req.get("guests") else "guests not given",
             f"up to ${req['price_max']:g}/night" if req.get("price_max") is not None else "no budget given"]
    if req.get("amenities"):
        parts.append("needs " + ", ".join(req["amenities"]))
    if req.get("min_rating"):
        parts.append(f"rating at least {req['min_rating']:g}")
    parts.append(f"{req['check_in']} to {req['check_out']}" if req.get("check_in") else "no dates")
    return " · ".join(parts)


def stay_line(p: dict) -> str:
    rating = f"{p['rating']:g} ({p['review_count']} reviews)" if p["rating"] is not None else "no reviews yet"
    return f"{p['property_type']}, sleeps {p['capacity']}, ${p['nightly_price']:g}/night, rating {rating}"


def rating(p: dict) -> str:
    return f"{p['rating']:g}" if p["rating"] is not None else "–"


def meets(p: dict, req: dict) -> str:
    missed = failures(p, req)
    return "Does not meet: " + ", ".join(m.replace("amenity:", "") for m in missed) if missed else "Meets every stated requirement"


def cards(run: dict, votes: dict, pool) -> list[dict]:
    """One reviewable item per request, from the recorded result only."""
    out = []
    for rid in sorted(run["entries"]):
        e = run["entries"][rid]
        r = e.get("result")
        if not r:
            continue
        req, rec = r["parsed_request"], pool.by_id[r["recommended"]["property_id"]]
        text = explain({"recommended": r["recommended"], "rationale": facts(rec, req), "decision": r["decision"],
                        "rejected_alternative": r.get("rejected_alternative"), "risks": r.get("risks") or []}, pool)
        out.append({"id": rid, "task_id": e["task_id"], "trace_id": e["trace_id"], "config_version": r.get("config_version"),
                    "asked": asked(e["request"]), "understood": understood(req), "req": req, "result": r,
                    "recommended": rec, "explanation": text, "votes": votes.get(rid),
                    "others": [pool.by_id[p] for p in r["ranked"] if p != rec["property_id"]]})
    return out


def person_of(rid: str) -> str | None:
    return next((n for n, (lo, hi) in ASSIGN.items() if lo <= rid <= hi), None)


# ---------------------------------------------------------------- the page

CSS = """
:root{--bg:#f7f3ec;--ink:#2b2a27;--muted:#6b665d;--line:#d8d0c2;--sage:#7d9b84;--sage-soft:#dde5dc;
--blue-soft:#dfe5ea;--terra:#c47b5e;--terra-soft:#f1dfd5;--card:#fffdf9}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,"Segoe UI",Arial,sans-serif}
main{max-width:1060px;margin:0 auto;padding:32px 24px 80px}
h1{font:400 34px/1.15 Georgia,serif;margin:4px 0 8px}h2{font:400 24px Georgia,serif;margin:40px 0 4px}
.kicker{letter-spacing:.2em;text-transform:uppercase;color:var(--sage);font-weight:700;font-size:12px}
.muted{color:var(--muted)}.small{font-size:13px}
.how{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 20px;margin:20px 0}
.how ol{margin:6px 0 0;padding-left:20px}
nav{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
nav a{font-size:13px;text-decoration:none;color:var(--ink);background:var(--sage-soft);border-radius:999px;padding:3px 10px}
nav.prajeet a{background:var(--blue-soft)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px 22px;margin:18px 0;scroll-margin-top:12px}
.card h3{margin:0;font:400 22px Georgia,serif}.card h3 .who{font:13px Arial,sans-serif;color:var(--muted);margin-left:8px}
.ask{font-size:17px;margin:8px 0 2px}.grid{display:grid;grid-template-columns:150px 1fr;gap:6px 16px;margin-top:14px}
.grid>div:nth-child(odd){color:var(--muted);font-size:13px;padding-top:2px}
.pick{background:var(--sage-soft);border-radius:8px;padding:10px 14px}.pick b{font-size:16px}
.bad{color:#a4492a;font-weight:600}.ok{color:#3f6b4b;font-weight:600}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600}td.n{text-align:right;white-space:nowrap}
.pill{display:inline-block;border-radius:999px;padding:0 8px;font-size:12px;background:var(--blue-soft)}
.pill.switch{background:var(--terra-soft)}
details{margin-top:12px}summary{cursor:pointer;color:var(--muted);font-size:13px}
"""


def e(s) -> str:
    return html.escape(str(s))


def card_html(c: dict) -> str:
    r, rec, req = c["result"], c["recommended"], c["req"]
    m = meets(rec, req)
    votes = ""
    if c["votes"]:
        rows = "".join(f"<tr><td>{e(a)}</td><td><span class='pill {e(v['choice'])}'>{e(v['choice'])}</span></td>"
                       f"<td>{e(v.get('property_id') or '–')}</td><td>{e(v['reason'])}</td></tr>" for a, v in c["votes"].items())
        votes = f"<div>Agents' votes</div><div><table><tr><th>Agent</th><th>Vote</th><th>For</th><th>Reason</th></tr>{rows}</table></div>"
    dissent = "".join(f"<li><b>{e(d['agent'])}</b> preferred {e(d['position'])}: {e(d['reason'])}</li>" for d in r.get("dissent") or [])
    notes = [*(r.get("limitations") or []), *(f"Risk: {x}" for x in r.get("risks") or [])]
    others = "".join(
        f"<tr><td class='n'>#{i}</td><td>{e(p['property_id'])}</td><td>{e(p['title'])}</td><td>{e(p['city'])}</td>"
        f"<td class='n'>{p['capacity']}</td><td class='n'>${p['nightly_price']:g}</td>"
        f"<td class='n'>{rating(p)}</td><td class='n'>{p['review_count']}</td>"
        f"<td>{e(', '.join(p['amenities']))}</td><td class='{'ok' if not failures(p, req) else 'bad'}'>{e(meets(p, req).replace('Meets every stated requirement', 'meets all'))}</td></tr>"
        for i, p in enumerate(c["others"], start=2))
    d = r["decision"]
    return f"""<section class="card" id="{e(c['id'])}">
<h3>{e(c['id'])}<span class="who">{e((person_of(c['id']) or '').title())}</span></h3>
<p class="ask">“{e(c['asked'])}”</p>
<div class="grid">
<div>The AI understood</div><div>{e(c['understood'])}</div>
<div>Recommended</div><div class="pick"><b>{e(rec['title'])}</b> <span class="muted">{e(rec['property_id'])} · {e(rec['city'])}</span><br>
{e(stay_line(rec))}<br>Amenities: {e(', '.join(rec['amenities']) or 'none listed')}<br>
<span class="{'ok' if not failures(rec, req) else 'bad'}">{e(m)}</span></div>
<div>Explanation</div><div>{e(c['explanation'])}</div>
<div>Decision</div><div>{e(d['mode'])} · keep {d['votes'].get('keep', 0)}, switch {d['votes'].get('switch', 0)}, abstain {d['votes'].get('abstain', 0)} · confidence {r.get('confidence')}</div>
{votes}
{f"<div>Dissent</div><div><ul style='margin:0;padding-left:18px'>{dissent}</ul></div>" if dissent else ''}
{f"<div>Worth knowing</div><div>{'<br>'.join(e(x) for x in notes)}</div>" if notes else ''}
<div>Other stays ranked</div><div><table><tr><th>Rank</th><th>Id</th><th>Title</th><th>City</th><th>Sleeps</th><th>Price</th><th>Rating</th><th>Reviews</th><th>Amenities</th><th>Against what the AI understood</th></tr>{others}</table></div>
</div>
<details><summary>task and trace ids</summary><p class="small muted">{e(c['task_id'])} · trace {e(c['trace_id'])}</p></details>
</section>"""


def page(cs: list[dict], run_id: str) -> str:
    navs, body = "", ""
    for name, (lo, hi) in ASSIGN.items():
        mine = [c for c in cs if lo <= c["id"] <= hi]
        navs += f"<p><b>{e(name.title())}</b>: {lo}–{hi}, workbook <code>approvals_{e(name)}.xlsx</code></p><nav class='{e(name)}'>" + \
                "".join(f"<a href='#{c['id']}'>{c['id']}</a>" for c in mine) + "</nav>"
        body += f"<h2>{e(name.title())} · {lo}–{hi}</h2>" + "".join(card_html(c) for c in mine)
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Staybook approval study</title><style>{CSS}</style></head><body><main>
<div class="kicker">Spec 7.3.2 · approval study</div>
<h1>Would you book what the agents recommended?</h1>
<p class="muted">Recorded benchmark run <b>{e(run_id)}</b> (live stack, rule-based debate). Each card shows what the app's verdict screen shows for that request.</p>
<div class="how"><b>How to do it</b> (about 1 minute per request)
<ol><li>Open your workbook and go through your requests on this page, top to bottom.</li>
<li>Decide as a real guest would. <b>Approve</b> if you would book the recommended stay as it is. <b>Edit</b> if one of the other ranked stays is better: pick it in “Chosen instead” and say why. <b>Reject</b> if none of it is acceptable: say why.</li>
<li>A reason is required for edit and reject, optional for approve. Judge the recommendation, not the speed.</li>
<li>Do this <b>before</b> the adjudication sheet: that one shows the labels, and these decisions should not be influenced by them.</li>
<li>Send the filled workbook back (or commit it to bench/review/).</li></ol></div>
{navs}{body}</main></body></html>"""


# ---------------------------------------------------------------- workbooks

def _xl():
    try:
        import openpyxl  # noqa: F401
    except ImportError:
        raise ReviewError("openpyxl is needed: pip install openpyxl")
    from openpyxl import Workbook, load_workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.worksheet.datavalidation import DataValidation
    return Workbook, load_workbook, Alignment, Font, PatternFill, DataValidation


HEAD = "2B2A27"
SAGE, TERRA, GREY = "DDE5DC", "F1DFD5", "EEEAE3"


def _style(ws, widths: list[int], header_row: int):
    _, _, Alignment, Font, PatternFill, _ = _xl()
    for i, w in enumerate(widths, start=1):
        ws.column_dimensions[ws.cell(row=1, column=i).column_letter].width = w
    for cell in ws[header_row]:
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor=HEAD)
        cell.alignment = Alignment(wrap_text=True, vertical="center")
    for row in ws.iter_rows(min_row=header_row + 1):
        for cell in row:
            cell.alignment = Alignment(wrap_text=True, vertical="top")
    ws.freeze_panes = ws.cell(row=header_row + 1, column=2)


def _instructions(wb, title: str, lines: list[str]):
    _, _, Alignment, Font, _, _ = _xl()
    ws = wb.create_sheet("How to fill this in", 0)
    ws["A1"] = title
    ws["A1"].font = Font(bold=True, size=14)
    for i, s in enumerate(lines, start=3):
        ws.cell(row=i, column=1, value=s).alignment = Alignment(wrap_text=True, vertical="top")
    ws.column_dimensions["A"].width = 120


APPROVAL_COLS = ["Id", "Guest asked", "Recommended stay", "Price / night", "Rating (reviews)", "Meets the request?",
                 "Decision", "Chosen instead (only for edit)", "Reason"]


def approval_workbook(name: str, cs: list[dict], run_id: str, path: Path):
    Workbook, _, _, _, PatternFill, DataValidation = _xl()
    lo, hi = ASSIGN[name]
    mine = [c for c in cs if lo <= c["id"] <= hi]
    wb = Workbook()
    ws = wb.active
    ws.title = "Decide"
    ws.append([f"Approval study · {name.title()} · {lo}–{hi} · run {run_id} · fill in the three coloured columns"])
    ws.append(APPROVAL_COLS)
    dv = DataValidation(type="list", formula1='"approve,edit,reject"', allow_blank=True)
    ws.add_data_validation(dv)
    for c in mine:
        rec = c["recommended"]
        rating = f"{rec['rating']:g} ({rec['review_count']})" if rec["rating"] is not None else "no reviews"
        ws.append([c["id"], c["asked"], f"{rec['title']} ({rec['property_id']}, {rec['city']}, sleeps {rec['capacity']})",
                   rec["nightly_price"], rating, meets(rec, c["req"]), None, None, None])
        row = ws.max_row
        dv.add(f"G{row}")
        options = ",".join(f"#{i} {p['property_id']}" for i, p in enumerate(c["others"], start=2))
        chosen = DataValidation(type="list", formula1=f'"{options}"', allow_blank=True)
        ws.add_data_validation(chosen)
        chosen.add(f"H{row}")
        for col, fill in (("G", SAGE), ("H", TERRA), ("I", TERRA)):
            ws[f"{col}{row}"].fill = PatternFill("solid", fgColor=fill)
    _style(ws, [7, 46, 40, 10, 14, 26, 12, 22, 50], header_row=2)
    _instructions(wb, f"Approval study (spec 7.3.2): {name.title()}, {lo}–{hi}", [
        "1. Open the review page (approvals.html) next to this sheet. Each request there shows what the app's verdict screen shows.",
        "2. For each row on the Decide tab, choose a Decision: approve (you would book it as is), edit (another ranked stay is better), "
        "or reject (none of it is acceptable).",
        "3. For edit, pick the better stay in 'Chosen instead' (the #number is its rank on the page) and write why in Reason.",
        "4. For reject, write why in Reason. For approve, a reason is optional.",
        "5. Judge as a real guest would. Don't look at the labelling sheets or the adjudication sheet before you finish this one.",
        "6. Don't change the Id column or add rows. Save and send the file back as it is.",
    ])
    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(path)


def adjudication_workbook(run_id: str, pool, path: Path, labels: Path = LABELS):
    Workbook, _, _, _, PatternFill, DataValidation = _xl()
    src = labels / run_id / "disagreements.csv"
    if not src.exists():
        raise ReviewError(f"{src} not found; run python -m bench.agree --run {run_id} first")
    with src.open(newline="") as fh:
        rows = list(csv.DictReader(fh))
    names = [c[len("notes_"):] for c in rows[0] if c.startswith("notes_")]
    wb = Workbook()
    ws = wb.active
    ws.title = "Adjudicate"
    ws.append([f"Adjudication · run {run_id} · {len(rows)} rows where {names[0]} and {names[1]} differ · "
               "fill the AGREED column only where the two values differ (shaded)"])
    head = ["label_id", "Request", "Rank", "Stay", "City", "Type", "Sleeps", "Price", "Rating", "Reviews", "Amenities"]
    for f in LABEL_FIELDS:
        head += [f"{f}: {names[0]}", f"{f}: {names[1]}", f"{f}: AGREED"]
    head += [f"notes: {names[0]}", f"notes: {names[1]}", "discussion_note"]
    ws.append(head)
    validations = {f: DataValidation(type="list", formula1='"' + ",".join(a) + '"', allow_blank=True) for f, a in LABEL_FIELDS.items()}
    for dv in validations.values():
        ws.add_data_validation(dv)
    for r in rows:
        p = pool.by_id.get(r["property_id"]) or {}
        line = [r["label_id"], r["request"], int(r["label_id"].rsplit("-", 1)[1]), f"{r['title']} ({r['property_id']})", p.get("city"),
                p.get("property_type"), p.get("capacity"),
                p.get("nightly_price"), p.get("rating"), p.get("review_count"), ", ".join(p.get("amenities") or [])]
        for f in LABEL_FIELDS:
            line += [r[f"{f}_a"], r[f"{f}_b"], r.get(f"{f}_agreed") or None]
        line += [r[f"notes_{names[0]}"], r[f"notes_{names[1]}"], r.get("discussion_note") or None]
        ws.append(line)
        row = ws.max_row
        for k, f in enumerate(LABEL_FIELDS):
            col = len(head) - len(LABEL_FIELDS) * 3 - 3 + 1 + 3 * k
            a_cell, b_cell, agreed = (ws.cell(row=row, column=col + j) for j in range(3))
            if r[f"{f}_a"] != r[f"{f}_b"]:
                for cell in (a_cell, b_cell):
                    cell.fill = PatternFill("solid", fgColor=TERRA)
                agreed.fill = PatternFill("solid", fgColor=SAGE)
                validations[f].add(agreed.coordinate)
            else:
                agreed.fill = PatternFill("solid", fgColor=GREY)
                agreed.value = agreed.value or None
    _style(ws, [9, 40, 6, 30, 12, 12, 7, 8, 7, 8, 30] + [9, 9, 10] * 4 + [30, 30, 30], header_row=2)
    _instructions(wb, f"Adjudication, run {run_id}", [
        f"These are the {len(rows)} rows where the two labellers ({names[0]} and {names[1]}) gave different values. "
        "Farzaan and Prajeet settle them together.",
        "Do the approval study first: this sheet shows the labels.",
        "For each row, look at the request and the stay's facts, read both labellers' values and notes, then agree on one value. "
        "Put it in the shaded green AGREED cell of each field where the two differ (red). Leave the grey AGREED cells empty: "
        "the labellers already agree there.",
        *[f"{f}: {s}" for f, s in SCALES.items()],
        "Add a short discussion_note when the reason is not obvious. Don't change the labellers' columns.",
    ])
    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(path)


def make(run_id: str, out: Path = OUT):
    pool = load_pool()
    run = load_run(run_id)
    votes = load_votes(run_id, run)
    cs = cards(run, votes, pool)
    out.mkdir(parents=True, exist_ok=True)
    (out / "approvals.html").write_text(page(cs, run_id))
    for name in ASSIGN:
        approval_workbook(name, cs, run_id, out / f"approvals_{name}.xlsx")
    adjudication_workbook(run_id, pool, out / "adjudication.xlsx")
    print(f"Saved {out}/approvals.html ({len(cs)} requests, votes shown for {len(votes)}), "
          f"{', '.join(f'approvals_{n}.xlsx' for n in ASSIGN)} and adjudication.xlsx")


# ---------------------------------------------------------------- reading them back

def _rows(path: Path, sheet: str, first: str) -> tuple[list[str], list[list]]:
    _, load_workbook, *_ = _xl()
    ws = load_workbook(path, data_only=True)[sheet]
    rows = [list(r) for r in ws.iter_rows(values_only=True)]
    for i, r in enumerate(rows):
        if r and r[0] == first:
            return [str(c) if c is not None else "" for c in r], rows[i + 1:]
    raise ReviewError(f"{path.name}: no header row starting with {first!r} on the {sheet} tab")


def text(v) -> str:
    return re.sub(r"\s+", " ", str(v)).strip() if v is not None else ""


def read_approvals(name: str, path: Path, run_id: str, out_dir: Path = APPROVALS) -> Path:
    name = name.lower()
    if name not in ASSIGN:
        raise ReviewError(f"unknown name {name!r}; the study is assigned to {', '.join(ASSIGN)}")
    lo, hi = ASSIGN[name]
    run = load_run(run_id)
    head, body = _rows(path, "Decide", "Id")
    col = {h: i for i, h in enumerate(head)}
    problems, decided, blank = [], [], []
    for r in body:
        rid = text(r[col["Id"]])
        if not rid:
            continue
        if not lo <= rid <= hi:
            problems.append(f"{rid}: not one of {name}'s requests ({lo}–{hi})")
            continue
        raw = text(r[col["Decision"]]).lower()
        if not raw:
            blank.append(rid)
            continue
        decision = DECISIONS.get(raw)
        reason = text(r[col["Reason"]]) or None
        entry = run["entries"][rid]
        res = entry["result"]
        recommended = res["recommended"]["property_id"]
        chosen = None
        if decision is None:
            problems.append(f"{rid}: decision {raw!r}, use approve, edit or reject")
            continue
        if decision == "edited":
            given = text(r[col["Chosen instead (only for edit)"]])
            m = re.search(r"prp_[a-z]+_\d+", given)
            rank = re.fullmatch(r"#?\s*(\d+)(\.0)?", given)  # just the rank from the page, e.g. "#2"
            chosen = m[0] if m else res["ranked"][int(rank[1]) - 1] if rank and 2 <= int(rank[1]) <= len(res["ranked"]) else None
            if not chosen or chosen == recommended or chosen not in res["ranked"]:
                problems.append(f"{rid}: an edit needs another stay from the ranked list in 'Chosen instead'")
            if not reason:
                problems.append(f"{rid}: an edit needs a reason")
        if decision == "rejected" and not reason:
            problems.append(f"{rid}: a rejection needs a reason")
        decided.append({"request_id": rid, "task_id": entry["task_id"], "trace_id": entry["trace_id"], "user_id": None,
                        "config_version": res.get("config_version"), "decision": decision, "recommended": recommended,
                        "chosen": chosen, "reason": reason, "decided_at": None,
                        "decision_mode": res["decision"]["mode"], "created_at": entry.get("started_at")})
    if problems:
        raise ReviewError(f"{path.name}:\n  " + "\n  ".join(problems))
    if not decided:
        raise ReviewError(f"{path.name}: no decisions filled in yet")
    stamp = now_iso()
    for d in decided:
        d["decided_at"] = stamp  # when the sheet was read in; the sheet itself has no per-row time
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"{name}.json"
    target.write_text(json.dumps({"person": name, "exported_at": stamp, "method": "review_sheet", "run_id": run_id,
                                  "note": f"Decided on bench/review/approvals.html from the recorded run {run_id}, entered in "
                                          f"approvals_{name}.xlsx; not through the app, so not stored as feedback or on ai.approvals.",
                                  "decisions": decided}, indent=1))
    print(f"Saved {len(decided)} decisions to {target}" + (f"; still blank: {', '.join(blank)}" if blank else ""))
    return target


def read_adjudication_sheet(path: Path, run_id: str, labels: Path = LABELS) -> int:
    target = labels / run_id / "disagreements.csv"
    with target.open(newline="") as fh:
        reader = csv.DictReader(fh)
        fields, rows = reader.fieldnames, list(reader)
    by_id = {r["label_id"]: r for r in rows}
    head, body = _rows(path, "Adjudicate", "label_id")
    col = {h: i for i, h in enumerate(head)}
    agreed_cols = {f: next(h for h in head if h == f"{f}: AGREED") for f in LABEL_FIELDS}
    problems, filled = [], 0
    for r in body:
        lid = text(r[col["label_id"]])
        if not lid:
            continue
        if lid not in by_id:
            problems.append(f"{lid}: not in disagreements.csv")
            continue
        row = by_id[lid]
        for f, allowed in LABEL_FIELDS.items():
            v = text(r[col[agreed_cols[f]]]).lower()
            if v.endswith(".0"):
                v = v[:-2]  # a number typed into the sheet comes back as 2.0
            if not v:
                continue
            if v not in allowed:
                problems.append(f"{lid}: {f} AGREED is {v!r}, use one of {'/'.join(allowed)}")
            elif row[f"{f}_a"] == row[f"{f}_b"]:
                problems.append(f"{lid}: {f} AGREED is filled but the labellers already agree; leave it empty")
            else:
                row[f"{f}_agreed"] = v
                filled += 1
        note = text(r[col["discussion_note"]])
        if note:
            row["discussion_note"] = note
    if problems:
        raise ReviewError(f"{path.name}:\n  " + "\n  ".join(problems))
    with target.open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=fields)
        w.writeheader()
        w.writerows(rows)
    read_adjudication(target)  # the same check bench.agree does
    open_fields = sum(1 for r in rows for f in LABEL_FIELDS if r[f"{f}_a"] != r[f"{f}_b"] and not r.get(f"{f}_agreed"))
    print(f"Wrote {filled} agreed values into {target}; {open_fields} disagreeing fields still open")
    return open_fields


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--run", default="eval_det_1")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("make")
    ra = sub.add_parser("read-approvals")
    ra.add_argument("--name", required=True)
    ra.add_argument("--file", required=True, type=Path)
    rj = sub.add_parser("read-adjudication")
    rj.add_argument("--file", required=True, type=Path)
    args = ap.parse_args(argv)
    try:
        if args.cmd == "make":
            make(args.run)
        elif args.cmd == "read-approvals":
            read_approvals(args.name, args.file, args.run)
        else:
            read_adjudication_sheet(args.file, args.run)
    except (ReviewError, metrics.BenchError) as err:
        sys.exit(str(err))


if __name__ == "__main__":
    main()
