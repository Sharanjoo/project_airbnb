"""bench.review: the review page and workbooks for the approval study and adjudication.
The tests fill the workbooks the way a person would and read them back; nothing in
bench.review fills a decision or a label itself."""
import csv
import json
import shutil

import pytest

openpyxl = pytest.importorskip("openpyxl")

from app.pool import load_pool  # noqa: E402
from bench import review  # noqa: E402
from bench.agree import read_adjudication  # noqa: E402

RUN = "eval_det_1"


@pytest.fixture(scope="module")
def made(tmp_path_factory):
    out = tmp_path_factory.mktemp("review")
    review.make(RUN, out)
    return out


def fill(path, sheet, first, values: dict):
    """values: row key (column A) -> {header: value}."""
    wb = openpyxl.load_workbook(path)
    ws = wb[sheet]
    head = next(r for r in ws.iter_rows() if r[0].value == first)
    col = {c.value: c.column for c in head}
    for row in ws.iter_rows(min_row=head[0].row + 1):
        for h, v in values.get(row[0].value, {}).items():
            ws.cell(row=row[0].row, column=col[h], value=v)
    out = path.parent / f"filled_{path.name}"
    wb.save(out)
    return out


def test_workbooks_start_empty_and_cover_the_assignment(made):
    for name, (lo, hi) in review.ASSIGN.items():
        ws = openpyxl.load_workbook(made / f"approvals_{name}.xlsx")["Decide"]
        rows = [r for r in ws.iter_rows(min_row=3, values_only=True) if r[0]]
        assert [r[0] for r in rows] == [f"R{i:02d}" for i in range(int(lo[1:]), int(hi[1:]) + 1)]
        assert all(r[6] is None and r[7] is None and r[8] is None for r in rows)  # decision, chosen, reason
    ws = openpyxl.load_workbook(made / "adjudication.xlsx")["Adjudicate"]
    head = [c.value for c in ws[2]]
    agreed = [i for i, h in enumerate(head) if h.endswith(": AGREED")]
    with (review.LABELS / RUN / "disagreements.csv").open(newline="") as fh:
        expected = list(csv.DictReader(fh))
    rows = [r for r in ws.iter_rows(min_row=3, values_only=True) if r[0]]
    assert len(rows) == len(expected)
    assert all((r[i] or "") == (e[f"{f}_agreed"] or "") for r, e in zip(rows, expected) for i, f in zip(agreed, review.LABEL_FIELDS))


def test_page_matches_the_recorded_run(made):
    page = (made / "approvals.html").read_text()
    run = review.load_run(RUN)
    pool = load_pool()
    for rid, e in run["entries"].items():
        assert f'id="{rid}"' in page
        assert pool.by_id[e["result"]["recommended"]["property_id"]]["title"] in page
    assert "expected" not in page  # the answer key is not shown


def test_explanation_is_the_apps_own(made):
    cards = review.cards(review.load_run(RUN), {}, load_pool())
    c = next(c for c in cards if c["id"] == "R01")
    assert c["explanation"].startswith(f"We picked {c['recommended']['title']}")


def test_read_approvals_round_trip(made, tmp_path):
    run = review.load_run(RUN)
    second = run["entries"]["R02"]["result"]["ranked"][1]
    path = fill(made / "approvals_farzaan.xlsx", "Decide", "Id", {
        "R01": {"Decision": "approve"},
        "R02": {"Decision": "edit", "Chosen instead (only for edit)": f"#2 {second}", "Reason": "cheaper and more reviews"},
        "R03": {"Decision": "reject", "Reason": "nothing near the beach"}})
    target = review.read_approvals("Farzaan", path, RUN, out_dir=tmp_path)
    data = json.loads(target.read_text())
    assert data["method"] == "review_sheet" and data["person"] == "farzaan"
    got = {d["request_id"]: d for d in data["decisions"]}
    assert set(got) == {"R01", "R02", "R03"}
    assert got["R01"]["decision"] == "approved" and got["R01"]["chosen"] is None
    assert got["R02"]["decision"] == "edited" and got["R02"]["chosen"] == second
    assert got["R03"]["decision"] == "rejected"
    assert got["R01"]["trace_id"] == run["entries"]["R01"]["trace_id"]


@pytest.mark.parametrize("given", ["#3", "3", 3])
def test_read_approvals_accepts_just_the_rank(made, tmp_path, given):
    third = review.load_run(RUN)["entries"]["R04"]["result"]["ranked"][2]
    path = fill(made / "approvals_farzaan.xlsx", "Decide", "Id",
                {"R04": {"Decision": "edit", "Chosen instead (only for edit)": given, "Reason": "a real cabin"}})
    data = json.loads(review.read_approvals("farzaan", path, RUN, out_dir=tmp_path).read_text())
    assert data["decisions"][0]["chosen"] == third


@pytest.mark.parametrize("row, message", [
    ({"Decision": "edit", "Chosen instead (only for edit)": "#1", "Reason": "x"}, "needs another stay"),
    ({"Decision": "edit", "Chosen instead (only for edit)": "#11", "Reason": "x"}, "needs another stay"),
    ({"Decision": "edit", "Reason": "better"}, "needs another stay"),
    ({"Decision": "edit", "Chosen instead (only for edit)": "#2 prp_gen_99999", "Reason": "x"}, "needs another stay"),
    ({"Decision": "reject"}, "needs a reason"),
    ({"Decision": "maybe"}, "use approve, edit or reject"),
])
def test_read_approvals_refuses_incomplete_decisions(made, tmp_path, row, message):
    path = fill(made / "approvals_farzaan.xlsx", "Decide", "Id", {"R05": row})
    with pytest.raises(review.ReviewError, match=message):
        review.read_approvals("farzaan", path, RUN, out_dir=tmp_path)


def test_read_approvals_refuses_an_empty_sheet(made, tmp_path):
    with pytest.raises(review.ReviewError, match="no decisions"):
        review.read_approvals("prajeet", made / "approvals_prajeet.xlsx", RUN, out_dir=tmp_path)


def labels_copy(tmp_path):
    """The real disagreements.csv with the adjudication cleared, so the tests don't depend
    on whether it has been done yet."""
    (tmp_path / RUN).mkdir()
    with (review.LABELS / RUN / "disagreements.csv").open(newline="") as fh:
        reader = csv.DictReader(fh)
        fields, rows = reader.fieldnames, list(reader)
    for r in rows:
        for c in fields:
            if c.endswith("_agreed") or c == "discussion_note":
                r[c] = ""
    with (tmp_path / RUN / "disagreements.csv").open("w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=fields)
        w.writeheader()
        w.writerows(rows)
    return rows


def blank_sheet(tmp_path):
    path = tmp_path / "adjudication.xlsx"
    review.adjudication_workbook(RUN, load_pool(), path, labels=tmp_path)
    return path


def test_read_adjudication_writes_only_disagreeing_fields(made, tmp_path):
    rows = labels_copy(tmp_path)
    r = rows[0]
    differ = next(f for f in review.LABEL_FIELDS if r[f"{f}_a"] != r[f"{f}_b"])
    value = review.LABEL_FIELDS[differ][-1]
    path = fill(blank_sheet(tmp_path), "Adjudicate", "label_id",
                {r["label_id"]: {f"{differ}: AGREED": int(value) if value.isdigit() else value, "discussion_note": "checked the price"}})
    review.read_adjudication_sheet(path, RUN, labels=tmp_path)
    adj = read_adjudication(tmp_path / RUN / "disagreements.csv")
    assert adj[r["label_id"]][f"{differ}_agreed"] == value
    assert adj[r["label_id"]]["discussion_note"] == "checked the price"
    assert sum(bool(v) for a in adj.values() for k, v in a.items() if k.endswith("_agreed")) == 1


def test_read_adjudication_refuses_a_value_where_labellers_agree(made, tmp_path):
    rows = labels_copy(tmp_path)
    r = next(r for r in rows if any(r[f"{f}_a"] == r[f"{f}_b"] for f in review.LABEL_FIELDS))
    same = next(f for f in review.LABEL_FIELDS if r[f"{f}_a"] == r[f"{f}_b"])
    before = (tmp_path / RUN / "disagreements.csv").read_text()
    path = fill(blank_sheet(tmp_path), "Adjudicate", "label_id", {r["label_id"]: {f"{same}: AGREED": r[f"{same}_a"]}})
    with pytest.raises(review.ReviewError, match="already agree"):
        review.read_adjudication_sheet(path, RUN, labels=tmp_path)
    assert (tmp_path / RUN / "disagreements.csv").read_text() == before
