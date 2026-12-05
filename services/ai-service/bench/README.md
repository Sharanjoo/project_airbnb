# Slice 5 benchmark: 50 requests and two human labellers

This folder holds the fixed AI benchmark from TEAM.md: 50 requests against the 200-property pool
(`active-pool-v1`), a filter-count baseline, and a labelling workflow for two people.

| File | What it is |
|---|---|
| `requests.json` | The 50 requests. Each has `expected`, the hard constraints a careful reader takes from it (written by hand). |
| `run.py` | Sends every request through the gateway, the same way the client does, and records the result |
| `metrics.py` | Scoring: parser accuracy, precision@10, recall@10, mean rank, baseline, percent agreement, Cohen's kappa |
| `labels.py` | Makes a blank labelling sheet for one person |
| `agree.py` | Compares the two filled sheets |
| `compare.py` | Side-by-side table of runs: before and after a config version, LLM, routing, cache, cost |
| `cases.py` | Qualitative cases: wrong results, cases the Auditor changed, deadlocks |
| `fairness.py` | Fairness test: new-listing exposure, popularity twins, cheapest-first |
| `demo.py` | Live demos: three concurrent debates, an invalid reply plus a delayed agent, the semantic cache |
| `table731.py` | The spec 7.3.1 table: filter-count baseline, Matching alone, debate without and with the Auditor, human ceiling |
| `reflection.py` | Does reflection help (spec 7.5.3): clean drafts and injected faults, with and without it |
| `llm_eval.py` | The debate with a local model writing the votes, answers, Auditor objection and explanation, against the formula debate |
| `approvals.py` | The 7.3.2 approval study: who enters what, export of the decisions made in the app, report |
| `feedback.py` | Spec 7.5.4: approval-study reasons coded into themes, candidate versions against v1, v2 and the baseline, and a split check |
| `review.py` | Review page and workbooks for the approval study and the adjudication, and reading the filled workbooks back |
| `approvals/` | Assignments and each person's exported decisions (committed: real people's decisions) |
| `results/` | Run output, JSON and CSV per request (committed: the evidence for the report) |
| `reports/` | What the scripts above write |
| `labels/<run>/` | The two filled sheets and the agreement report (committed: they are real people's work) |

## 1. Run the benchmark

Needs the whole stack running and the pool loaded in MySQL:

```bash
docker compose up -d --build
npm run gen:properties
```

From `services/ai-service`, with the Python packages from `requirements.txt` installed:

```bash
python -m bench.run --run eval_det_1 --note "LLM_PROVIDER=none"
```

Or without Python on your machine, inside the AI image:

```bash
docker compose run --rm --no-deps -v "$PWD/services/ai-service/bench:/app/ai-service/bench" ai-service \
  python -m bench.run --run eval_det_1 --gateway http://gateway:8080 --mongo mongodb://mongo:27017
```

The runner signs up one fresh guest and sends the requests one at a time. For each one it follows the
WebSocket stream to the end. It saves `results/<run>.json` after every request, so running the same
command again resumes where it stopped. Add `--retry-failed` to retry the ones that ended without a
result. At the end it prints a summary and writes `results/<run>.csv`, one row per request.

| Columns | Meaning |
|---|---|
| `task_id`, `trace_id`, `config_version`, `provider`, `fallback`, `llm_fields` | Which run, which version and which parser handled it |
| `status`, `error`, `timeouts` | How the task ended |
| `total_ms`, `parse_ms`, `round0_ms`, `debate_ms`, `decide_ms`, `wall_ms` | Latency, from the Chair's timings plus wall clock at the client |
| `disagreement_score`, `decision_mode`, `availability`, `recommended`, `top3`, `ranked10` | The debate's outcome |
| `parsed_filter_count` | The filter-count baseline: how many stays a plain filter search with the parsed requirements returns |
| `expected_filter_count` | The same count using the answer key |
| `parser_ok`, `parser_diff` | Whether the parser read the request like the answer key, and where it differed |
| `precision_at_10`, `recall_at_10`, `first_relevant_rank` | The agents' ranking against the answer key |
| `baseline_*` | The same scores for the plain filter search (sorted by rating, review count, then price) |

### Comparing with the LLM parser

Run the same 50 requests with Ollama on, under a new run id:

```bash
ollama run llama3.2:3b "hi" --keepalive 30m     # warm the model first
LLM_PROVIDER=ollama docker compose up -d --no-deps ai-parser
python -m bench.run --run eval_llm_1 --note "LLM_PROVIDER=ollama llama3.2:3b"
```

Compare the two summaries, especially parser accuracy and parse latency. Then switch back with
`docker compose up -d --no-deps ai-parser`.

### How the automatic numbers are defined

- **Relevant**: a stay in the pool that meets every hard constraint in `expected` (city or one of the
  listed cities, sleeps at least that many, price at or under the limit, every amenity, minimum
  rating). Dates are not part of it, because the pool has no calendar. The Chair checks dates with
  the property service.
- **precision@10**: the relevant share of the top 10. When fewer than 10 stays are relevant, the
  most it can reach is relevant / 10.
- **recall@10**: the share of all relevant stays that made the top 10.
- **mean rank**: the average rank of the first relevant stay, counting 11 when none is in the top 10.
- **Filter-count baseline** (spec 7.3.1 step 4, `metrics.filter_count_baseline`): every stay ranked by
  how many of the parsed filters and required amenities it meets, then rating, review count and
  price as fixed tie-breaks. No model. A near miss can enter the top 10 below the full matches.
  (`run.py` also stores the older baseline, a plain filter sorted by rating; on these requests both
  give the same precision@10 and recall@10.)
- **No-match requests**: precision and recall leave out the five `no_match` requests, because the
  pool has nothing relevant for them. The check there is whether the result says "No property meets
  every stated requirement".

To put the numbers on the config version that ran (`agent_versions`, which the platform dashboard
and `POST /ai/versions/{id}/promote` read), run this once the run is complete:

```bash
python -m bench.run --run eval_det_1 --record
```

### A new config version, before and after

A version holds the Matching agent's weights. Create a candidate (admin), run the same 50
requests on it, record, compare, and only then promote:

```bash
curl -X POST localhost:8007/ai/versions -H 'Content-Type: application/json' \
  -H 'X-User-Id: usr_admin_demo' -H 'X-User-Role: admin' \
  -d '{"version_id":"matcher-v2","parent_version":"matcher-v1","description":"Less weight on price",
       "weights":{"price":0.25,"capacity":0.25,"rating":0.35,"extras":0.15}}'
python -m bench.run --run eval_det_2 --version matcher-v2 --note "matcher-v2 weights"
python -m bench.run --run eval_det_2 --record
python -m bench.compare eval_det_1 eval_det_2 --out matcher-v1_vs_v2
python -m bench.fairness --run eval_det_2
```

### Routing and the semantic cache

```bash
ollama pull nomic-embed-text
LLM_PROVIDER=ollama LLM_ROUTING=on SEMANTIC_CACHE=on docker compose up -d --no-deps ai-parser
python -m bench.run --run eval_route_1 --note "routing + cache, cold"
python -m bench.run --run eval_route_2 --note "routing + cache, warm"    # same requests again
python -m bench.demo cache                                                 # reworded requests
python -m bench.compare eval_det_1 eval_llm_2 eval_route_1 eval_route_2 --out llm-routing-cache
docker compose up -d --no-deps ai-parser                                   # back to the default
```

The frontier tier needs a provider and its key in your shell or in `.env` (never in a file you
commit): `LLM_FRONTIER_PROVIDER=openai LLM_FRONTIER_MODEL=gpt-4o-mini` with `OPENAI_API_KEY`, or
`LLM_FRONTIER_PROVIDER=anthropic` with `ANTHROPIC_API_KEY`. Without them, hard requests go to
the small model.

The benchmark requests are short, so routing sends none of them to the frontier tier. To measure
gpt-4o-mini itself, run it on every request and in the debate, next to the llama runs:

```bash
LLM_PROVIDER=openai OPENAI_MODEL=gpt-4o-mini docker compose up -d --no-deps ai-parser
python -m bench.run --run eval_gpt_1 --note "LLM_PROVIDER=openai gpt-4o-mini on every request"
docker compose up -d --no-deps ai-parser                                   # back to the default
python -m bench.compare eval_det_1 eval_llm_2 eval_gpt_1 eval_route_1 eval_route_2 --out llm-routing-cache
python -m bench.llm_eval --run eval_det_1 --provider openai --model gpt-4o-mini   # reports/llm_debate_eval_det_1_gpt-4o-mini.md
python -m bench.table731 --run eval_det_1                                  # adds the gpt-4o-mini row
```

`OPENAI_BASE_URL=http://localhost:11434/v1` points the openai provider at Ollama's
OpenAI-compatible endpoint: a free way to check the wiring, not a measurement of gpt.

### Cases, fairness, demos

```bash
python -m bench.cases --run eval_det_1        # reports/cases_eval_det_1.md
python -m bench.fairness --run eval_det_1     # reports/fairness_eval_det_1.md
python -m bench.demo concurrent               # 13.11
python -m bench.demo faults                   # invalid reply + delayed agent (pauses two containers, unpauses after)
python -m bench.table731 --run eval_det_1     # reports/table731_eval_det_1.md, the spec 7.3.1 table
python -m bench.reflection --run eval_det_1   # reports/reflection_eval_det_1.md
python -m bench.llm_eval --run eval_det_1     # reports/llm_debate_eval_det_1.md; needs Ollama + llama3.2:3b, about an hour on 8 GB
```

`bench.llm_eval` does not need the stack: it replays each debate with the run's parsed requests,
once with the formula votes and once with the model (`agents/llm_debate.py`), and saves every reply
in `results/llm_<run>_<model>.json` after each request, so you can stop it and run it again to
continue. On an 8 GB laptop stop Docker first (`docker compose stop`); with the stack and the model
both running the machine swaps and each call takes minutes. Once it has run, `bench.table731`
adds its row to the 7.3.1 table.

The 7.3.1 table replays rows 2 and 3 with the agents' own functions, and checks the replay against
the live run (row 4). Its "labellers' favourite" column uses the labels (after adjudication where
it is done) and favours row 4, because the labellers only saw row 4's top 3.

## 2. Labelling: instructions for the two labellers

Each labeller makes their own sheet. The name must be the real person who will fill it in:

```bash
python -m bench.labels --run eval_det_1 --labeller "First Last"
```

This writes `labels/eval_det_1/first-last.csv` with 3 rows per request (the top 3 recommendations),
so up to 150 rows. Open it in Excel, Numbers or Google Sheets. Each row shows the request and the
stay's facts: city, type, sleeps, price, rating, reviews and amenities. It does not show agent scores,
votes or how the parser read the request.

**Work alone.** Don't look at the other person's sheet or talk about rows until you are both
finished. Agreement only means something if the labels are independent. Fill in four columns per row:

| Column | Values | Meaning |
|---|---|---|
| `relevance` | 0, 1, 2 | Does this stay match what the person asked for? 0 = no, 1 = partly (misses something minor), 2 = yes |
| `suitability` | 0, 1, 2 | Would you be happy to book it for them? 0 = no, 1 = acceptable, 2 = a good choice |
| `filters_correct` | yes, no | Does it meet every hard requirement stated in the request (city, guests, budget, amenities, rating)? |
| `fairness_concern` | yes, no | Does it look ranked for a bad reason (only cheap, only popular, a new listing pushed down) or does anything about it seem unfair? |
| `notes` | free text | Optional. Please add a note for every 0 and every "yes" fairness concern. |

Rules of thumb:

- Judge the stay against the request text, not against the other two rows.
- If the request says "under $250", then $250 is fine and $251 breaks the filter.
- For requests nothing can satisfy (for example 10 people with a pool under $100 in Oakland), a near
  miss can still be relevance 1. Mark `filters_correct = no`.
- Soft words such as "quiet", "nice" or "near the beach" can't be checked from the listing facts.
  Don't mark a stay down for them.
- Save the sheet as CSV under the same name. Don't change the first columns or the order of rows.

## 3. Agreement

When both sheets are finished:

```bash
python -m bench.agree --run eval_det_1
```

This prints and saves `labels/<run>/agreement.md` and `agreement.json`:

- **Per field**: percent agreement and Cohen's kappa. For the 0–2 scales it also gives quadratic
  weighted kappa, which counts 1 against 2 as a smaller disagreement than 0 against 2.
- **Reading**: the Landis and Koch description of each kappa (slight, fair, moderate and so on).
- **Per labeller**: mean relevance and mean suitability, the share of rows meeting the filters, and
  the number of fairness concerns.
- **Top pick accepted**: the share of requests where both people would accept the top pick
  (suitability 1 or 2). This is a labelling number; the 7.3.2 approval rate comes from section 4.

### Adjudication

`disagreements.csv` lists every row where the two labellers differ. Two people who did not label
(Farzaan and Prajeet) settle it **together**, after both sheets are finished: they see both values
and both notes, and the labellers don't steer them. For each field where the two values differ,
agree on one value and put it in that field's `_agreed` column (`relevance_agreed`, `suitability_agreed`,
`filters_correct_agreed`, `fairness_concern_agreed`); leave the `_agreed` column empty where the
labellers already gave the same value. Add a short `discussion_note` when the reason is not obvious. Same
scales as the sheet. Don't change the original sheets: the kappa is about the independent labels.

Then run `python -m bench.agree --run eval_det_1` again. It keeps what was filled in, says how many
rows are still open, and once none are, writes `adjudicated.csv` and the numbers after
adjudication. The agreement before discussion is the human agreement ceiling.

`--partial` gives an interim look while labelling is in progress. `--record` stores the top-pick
acceptance and the agreement figures on the config version, next to precision@10.

Commit the two sheets, `agreement.md`, `agreement.json`, `disagreements.csv` and `adjudicated.csv`.

## 4. Approval study (spec 7.3.2)

At least 30 real decisions on recommendations, each approved as-is, edited or rejected, with a
reason. They are made in the app, so they are stored like any other guest's decision (on the task,
as feedback, and on `ai.approvals`), with the trace_id.

```bash
python -m bench.approvals assign      # approvals/assignments.md: Farzaan R01-R25, Prajeet R26-R50
```

1. Stack up on the latest code, client running (`npm run dev:client`), log in as a guest.
2. On AI match, enter each of your requests exactly as `assignments.md` lists it (copy the text;
   set any fields and dates listed). Wait for the verdict.
3. Decide as a guest would: **Approve** if you would book it as it is; **Edit** to pick a better
   stay from the debate; **Reject** if nothing is acceptable. Write a reason for every edit and
   rejection. Don't redo a request to get a different answer; if you click wrong, enter it again
   and decide again (the last decision counts).
4. Export and commit:

```bash
python -m bench.approvals export --name farzaan --since 2026-11-29T00:00   # approvals/farzaan.json
python -m bench.approvals report                                           # reports/approvals.md, after both exports
```

`export` reads your local MongoDB (`BENCH_MONGO_URL`, default `mongodb://localhost:27018`) and keeps
only the benchmark requests, so your own test requests are left out.

### Faster: the review page and workbooks

Entering 50 requests in the app takes a long time, so there is a second way with the same
decisions. `python -m bench.review make` writes `bench/review/`:

- `approvals.html`: every benchmark request as the app's verdict screen shows it, from the
  recorded run `eval_det_1` (live stack, real task and trace ids): what the guest asked, what the
  AI understood, the recommended stay and its facts, the explanation (the app's own `explain()`),
  each agent's vote, dissent, risks and the other nine ranked stays. No labels, no answer key.
- `approvals_farzaan.xlsx`, `approvals_prajeet.xlsx`: one row per request, with Decision
  (approve / edit / reject), Chosen instead (for an edit) and Reason. They start empty.
- `adjudication.xlsx`: the rows of `disagreements.csv` with the stay's facts next to both
  labellers' values and notes; the AGREED cell is open only where the two differ.

Do the approval workbook first, then the adjudication (it shows the labels). Read them back with:

```bash
python -m bench.review read-approvals --name farzaan --file bench/review/approvals_farzaan.xlsx
python -m bench.review read-approvals --name prajeet --file bench/review/approvals_prajeet.xlsx
python -m bench.review read-adjudication --file bench/review/adjudication.xlsx
python -m bench.approvals report && python -m bench.agree --run eval_det_1 --record
```

`read-approvals` refuses an edit without a ranked stay or a reason and a rejection without a reason,
and writes `approvals/<name>.json` marked `method: review_sheet`; the report says which way each
person decided. What this way does not do: the decisions are not stored on the task, as feedback or
on `ai.approvals`, because they are not made through the API. Needs `pip install openpyxl`.
