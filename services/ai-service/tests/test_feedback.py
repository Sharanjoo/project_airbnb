"""bench.feedback: coding the approval reasons, the people's targets and the candidate
evaluation. The weight sweep itself is slow and is only run by the report."""
import json

import pytest

from app.pool import load_pool
from bench import feedback, metrics
from bench.run import HERE, RESULTS


@pytest.mark.parametrize("reason, expected", [
    ("The #2 stay is substantially cheaper; only 14 reviews", {"price", "reviews"}),
    ("Request asked for quiet; near transit may be noisy", {"quiet"}),
    ("The request specifically asks for cabin-style", {"property type"}),
    ("fits two guests exactly, much cheaper", {"size", "price"}),
    ("No stay sleeps 8 for under $60", {"nothing fits", "size", "price"}),
    (None, set()),
])
def test_themes(reason, expected):
    assert set(feedback.themes(reason)) == expected


def test_targets_follow_the_decision():
    rows = [{"request_id": "R01", "decision": "approved", "recommended": "a", "chosen": None},
            {"request_id": "R02", "decision": "edited", "recommended": "a", "chosen": "b"},
            {"request_id": "R03", "decision": "rejected", "recommended": "a", "chosen": None}]
    assert feedback.targets(rows) == {"R01": "a", "R02": "b"}


def test_v1_reproduces_the_recorded_run_and_its_agreement():
    pool = load_pool()
    run = json.loads((RESULTS / "eval_det_1.json").read_text())["entries"]
    requests = {r["id"]: r for r in metrics.load_requests(HERE / "requests.json", pool)}
    target = {k: e["result"]["recommended"]["property_id"] for k, e in list(run.items())[:5]}
    res, ranked = feedback.evaluate(run, pool, requests, feedback.V1, target, {})
    assert res["agree"] == 5  # with v1 the replay picks what the live run recommended
    assert all(ranked[k] == run[k]["result"]["ranked"] for k in run)


def test_grid_covers_the_simplex():
    g = feedback.grid()
    assert len(g) == 286
    assert all(abs(sum(w.values()) - 1) < 1e-9 for w in g)
