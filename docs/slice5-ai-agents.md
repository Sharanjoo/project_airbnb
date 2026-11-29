# Slice 5: AI agent service

Owner: Kavan. This is the design note for the AI part of Staybook: how a request becomes a
recommendation, what the agents argue about, what stops them from doing damage, and what
the benchmark says. The API itself is in `Group8_API_Documentation.pdf` §9 and §11; this
note explains the choices and gives the commands and numbers for the report and the demo.

## 1. What it does

A guest types what they want ("two nights in San Jose under $250 with parking") or fills in
filters. Five agents work it out over Kafka and the guest watches the debate live:

```mermaid
flowchart LR
  C[Client AI page] -- POST /api/v1/ai/ai/requests --> G[Gateway :8080]
  G --> API[ai-service FastAPI :8007]
  API -- ai.requests --> K[(Kafka)]
  K --> P[Parser]
  P -- ai.requests parsed --> K
  K --> M[Matching] & R[Review and Risk] & F[Fairness and Bias Auditor]
  M & R & F -- debate.round.0 --> K
  K --> CH[Chair]
  CH -- debate.round.1 challenges --> K
  M & R & F -- debate.round.2 answers and votes --> K
  CH -- verdict --> DB[(MongoDB ai_tasks, debate_messages)]
  API -- WebSocket /ai/tasks/id/stream --> C
  C -- POST /ai/tasks/id/approve --> API
  API -- ai.approvals --> K
  CH -. availability check .-> PS[Property service]
```

| Step | Who | What happens |
|---|---|---|
| 1 | API | Creates task_id, trace_id, plan_id, stores the task, publishes `ai.requests`, returns 202 |
| 2 | Parser | Text and filters to requirements. Rules first; an LLM only fills gaps and must quote the guest's words |
| 3 | Round 0 | Matching, Risk and Fairness each rank the 200-stay pool **alone** (none of them reads `debate.round.0`) |
| 4 | Round 1 | Chair measures disagreement (1 − Jaccard of top 3s) and sends challenges; the Auditor always gets one |
| 5 | Round 2 | Each agent answers and votes keep/switch, citing evidence (`property:prp_…`) or the vote is an abstention |
| 6 | Decide | Majority, else the tie-break rules (hard constraint, High risk vs price under 15%, fairness objection, matching score) |
| 7 | Check | Chair asks the property service if the winner is free for the dates; if not, the next best free stay |
| 8 | Human | The result waits in AWAITING_APPROVAL. Approve, edit or reject; nothing is booked by the AI |

**After approval** (asked in the group chat): nothing is booked. The decision is stored on the
task, a feedback record is written, and `ai.approvals` is published (analytics counts it). The
page then shows a separate "Request to book" form that calls `POST /bookings/request` with
its own Idempotency-Key, which goes through Slice 3's normal booking flow. Agents have no
producer access to `booking.*`, `availability.*` or `message.*` (harness topic allowlist).

## 2. Harness: what keeps the agents in line

- **Validation.** Every agent message is checked (envelope fields, the task's trace_id,
  property ids that exist in the pool, scores 0–1, non-empty reasons). A bad one goes to
  `debate.round.N.dlq`, is streamed as `harness.rejected`, and the agent gets one retry.
- **Reflection.** Before publishing, an agent runs its own five checks (constraint, evidence,
  risk, conflict, action) and may revise once; the result is in the message's `reflection`.
  Measured (7.5.3, `python -m bench.reflection --run eval_det_1`, `bench/reports/reflection_eval_det_1.md`):
  on the 150 real opinions it keeps all of them, so it changes neither accuracy nor approval, and
  costs about 0.2 ms. With a fault injected into each draft (an invented stay put first) it
  revises all 150 and every one passes the harness with precision@10 unchanged (0.409); without
  reflection all 150 are rejected and the agent drops out of the debate. Its limit: it removes
  bad rows, it does not repair them; when the top row is a real stay with broken evidence it is
  dropped and the agent's precision@10 falls to 0.31.
- **Deadlines.** Round 0 has 20 s, round 2 has 15 s. A missing agent is written into
  `limitations`; the Chair continues with at least 2 agents, else TIMED_OUT (13.10).
- **Trace isolation (13.11).** Kafka key = trace_id, every consumer drops a message whose
  trace_id does not match the task it names (`cross_trace_dropped` in the logs), and debate
  messages are stored under (trace_id, round, agent).
- **Human in the loop.** Confirming a booking, changing availability, messaging, and
  promoting a config version all need a person.

## 3. Config versions and the self-improvement loop (13.6, spec 7.5.5)

A config version (`agent_versions`) now carries the Matching agent's **weights** (price,
capacity, rating, amenities). A task stores the weights of its version when it is created,
so a running debate never changes config halfway.

New endpoint (admin, not in the original API doc, nothing else depends on it):

```bash
# through the gateway with an admin token, or straight to the service on :8007 locally
curl -X POST localhost:8007/ai/versions -H 'Content-Type: application/json' \
  -H 'X-User-Id: usr_admin_demo' -H 'X-User-Role: admin' \
  -d '{"version_id":"matcher-v2","parent_version":"matcher-v1","description":"Less weight on price",
       "weights":{"price":0.25,"capacity":0.25,"rating":0.35,"extras":0.15}}'
```

The loop is: create a candidate, run the benchmark on it (`--version matcher-v2`), record the
metrics (`--record`), compare, and only then promote (`POST /ai/versions/matcher-v2/promote`
refuses a version whose evaluation is older than its last change). The old version stays for
rollback.

**What we changed and why.** The Auditor's most common objection was "price alone should not
put it first". matcher-v2 lowers the price weight from 0.40 to 0.25 and gives the difference to
rating (0.25 to 0.35) and amenities (0.10 to 0.15). Before and after, same 50 requests
(`bench/reports/matcher-v1_vs_v2.md`):

| | matcher-v1 (eval_det_1) | matcher-v2 (eval_det_2) |
|---|---|---|
| precision@10 / recall@10 | 0.411 / 0.966 | 0.411 / 0.966 |
| precision@3 | 0.815 | 0.822 |
| forced (deadlock) decisions | 5 | 3 |
| mean disagreement score | 0.494 | 0.470 |
| final top pick is just the cheapest stay | 3/27 | 2/27 |
| Matching agent: rank gap between popularity twins | 2.6 | 1.6 |
| top pick changed / top 3 changed | | 2/50 / 9/50 |

precision@10 and recall@10 cannot move with weights, by design: a stay that misses a hard
requirement can never outrank one that meets all of them (score banding in
`agents/scoring.py`), so those two depend only on the parser. The weights decide the order
inside the eligible set, which is what precision@3, agreement and the fairness checks see. The
change is small and in the right direction; matcher-v2 is recorded as a candidate and not
promoted yet: the human labels judged matcher-v1 only, and the approval study (section 5) is
still to come.

**Feedback examples (7.5.4).** matcher-v2 came from the Auditor's recorded objections, not from
guest feedback. The examples the spec asks for, one piece of feedback that caused a change and
one that was rejected as insufficient, will come from the approval study: `bench.approvals
report` lists every edit and rejection with its reason and marks a reason as enough to propose a
change only when it comes back at least three times. R04 above already points to one candidate
(the parser ignores "cabin-style").

## 4. LLM use: rules first, small model, frontier model, semantic cache

The default is `LLM_PROVIDER=none`: fully deterministic, and on our 50 requests the rules read
96% of requests exactly. An LLM can be switched on for the parser only, and every value it
adds must quote the guest's words (the benchmark caught llama3.2 turning "a big house" into a
pool; that is now refused).

**Model routing** (`LLM_ROUTING=on`, `agents/routing.py`). The rules run first and are free.
The router then looks at what the text asks for that the rules could not read:

- no gaps: no model call at all;
- one or two gaps in a short request: the small model (`llama3.2:3b` on Ollama);
- three or more gaps, or a long or twisted request (negations, "unless", several sentences):
  the frontier model (`claude-opus-5-5` through the Anthropic SDK, `LLM_FRONTIER_PROVIDER=anthropic`
  with `ANTHROPIC_API_KEY` set). Without a key that tier is off and those requests go to the
  small model, and the parse record says so.

**Semantic cache** (`SEMANTIC_CACHE=on`, `agents/semantic_cache.py`). What the LLM added is
stored with an embedding (`nomic-embed-text` on Ollama). A new request reuses it if the cosine
similarity is at least 0.9 **and** the numbers, city, amenities and negation match exactly
**and** every cached value is still backed by the new text. That last part matters: "for 2
under $200" and "for 4 under $200" embed almost the same.

Results (`bench/reports/llm-routing-cache.md`, `bench/reports/demo_cache.json`):

| | rules only (eval_det_1) | LLM on every request (eval_llm_2) | routed, cache cold (eval_route_1) | routed, cache warm (eval_route_2) |
|---|---|---|---|---|
| precision@10 / recall@10 | 0.411 / 0.966 | 0.411 / 0.966 | 0.411 / 0.966 | 0.411 / 0.966 |
| parser exact | 0.96 | 0.96 | 0.96 | 0.96 |
| requests sent to a model | 0 | 46 | 4 | 4 (3 cache hits) |
| parse p50 / p95 (ms) | 32 / 88 | 7,447 / 15,169 | 26 / 10,561 | 20 / 2,280 |

- Routing sent 42 of the 46 text requests to rules only, 4 to the small model, 0 to the
  frontier model (the benchmark requests are short and plain, so this is the easy case).
- Cache, benchmark repeated: 3 of 4 LLM-routed requests were hits (the 4th had no cached answer
  because its first LLM call timed out).
- Cache, reworded requests (`python -m bench.demo cache`): 6 of 10 rewordings were hits (6 of 8
  where the original's answer had been cached; the other two scored 0.84 and 0.88, below 0.9).
  Neither control hit: the same sentence with another number, and the opposite meaning (0.78).
  Median time to a parsed request: 2.6 s on a hit, 12.3 s on a miss.
- Estimated parser cost per 1,000 requests at list prices (Opus 5.5 $4/$20, Haiku 5.5
  $0.10/$0.50 per million tokens), from measured token counts: every request to the frontier
  model $1.72; every request to a hosted small model $0.043 (40x cheaper); routed $0.0037
  (464x); routed with the warm cache $0.0009 (about 1,900x). These are estimates (Claude counts
  tokens differently) and they depend on the traffic mix: with more hard requests the frontier
  tier gets used and the ratio drops. We did not call the frontier model in these runs; no API
  key was used.
- Slide 6 asks us to assume the frontier model costs **10x** the small one. Same traffic under
  that assumption (small at Haiku list price, frontier at 10x): all-frontier $0.43 per 1,000
  requests, all-small $0.043 (10x cheaper), routed $0.0037 (116x), routed with the warm cache
  $0.0009 (464x). Both tables are in `bench/reports/llm-routing-cache.md`.

Conclusion for the report: on this request set the LLM adds about 7 s and no accuracy, so the
default stays deterministic. Routing removes the LLM cost for most requests, and the cache
removes repeated ones.

Machine note: these LLM runs were on an 8 GB laptop with the non-AI containers stopped; model
calls were slow (9–30 s) and a few timed out and fell back to rules. A bigger machine will show
lower LLM latency; the hit and routing numbers do not depend on it.

## 5. Benchmark (spec 7.3)

50 fixed requests (`services/ai-service/bench/requests.json`): text, dates, structured,
paraphrases, five that nothing can satisfy, and vague ones. Each has a hand-written answer key
of hard constraints. Definitions and commands are in `services/ai-service/bench/README.md`.

eval_det_1 (matcher-v1, deterministic): 50/50 completed, 0 timeouts, 5/5 impossible requests said
so, median end-to-end 165 ms, precision@3 0.815, parser exact on 96%.

**The spec 7.3.1 table** (`python -m bench.table731 --run eval_det_1`, `bench/reports/table731_eval_det_1.md`),
45 requests that have a relevant stay. Rank 11 = not in the top 10.

| Configuration | Precision@10 | Recall@10 | Mean rank of top pick: first relevant (answer key) | Mean rank of top pick: labellers' favourite | Notes |
|---|---|---|---|---|---|
| Filter-count baseline | 0.409 | 0.963 | 1.02 | 1.67 | Ranks every stay by how many filters and amenities it meets, no model |
| Single-agent matching only | 0.407 | 0.960 | 1.04 | 1.98 | Matching agent's round-0 list alone |
| Full debate without Bias Auditor | 0.411 | 0.966 | 1.00 | 1.40 | Replayed: Matching + Risk debate |
| Full debate with Bias Auditor | 0.411 | 0.966 | 1.00 | 1.13 | The live run (replay reproduces 50/50) |
| Human label agreement ceiling | – | – | – | same favourite in 41/50 | Relevant/not agreement 89%, kappa 0.73; before adjudication |

How to read it. Rows 2–4 are exact replays of the agents' own functions with the run's parsed
requests and weights (`bench/cases.py`), so the only difference between them is which agents
take part. precision@10 and recall@10 hardly move: every configuration puts the stays that
meet all requirements first (score banding), so those two depend on the parser, and the small
differences come from which near misses fill a list when fewer than 10 stays qualify
(precision@10 is capped by that: 4.2 qualifying stays per request on average). What the agents
change is the **order** among the qualifying stays. The labellers' favourite column shows it:
the full debate puts the stay the labellers liked best at 1.13 on average, the debate without
the Auditor at 1.40, Matching alone at 1.98. That column is biased towards row 4, because the
labellers only judged row 4's top 3, so read it as a direction, not a final score. The human
ceiling has no precision@10 or recall@10: that needs top-10 lists made before the run, which we
did not make (deviation below). With matcher-v2 (eval_det_2) the same table gives 0.411 / 0.966
/ 1.0 for the full debate (`table731_eval_det_2.md`).

**Where the debate does not beat the baseline (7.3.1 step 5).** On precision@10 and recall@10 it
never does worse; it does better on one request (R50, the Bay Area). On the labellers' favourite
it does worse on one: **R04**, "cabin-style stay in South Lake Tahoe for 6 people with heating,
budget $350". The debate recommends a condo (Matching and the Auditor rank it first; decided by majority);
both labellers preferred the cabin at rank 2 ("not cabin"), which the baseline puts first only
because its rating is 0.1 higher. Diagnosis: (1) "cabin-style" is a property type, and the parser
does not read property types from text, so no agent knows the guest asked for a cabin; (2) the
Matching score prefers a stay that sleeps exactly 6 over one that sleeps 8, which outweighed the
cabin's lower price. The fix would be property type in the parser (a 13.12-style change), not
another weight. The third stay in that top 3 sleeps 1: only two stays meet the request, and the
list is filled with near misses, which is correct but looks odd.

**Deviation from spec 7.3.1 (ground truth).** The spec asks the two labellers to hand-pick
the right stays (up to a top 10) for each request *before* the system runs, and to use those
lists as ground truth for precision@10 and recall@10. We did not do that. Our ground truth is
a hand-written set of hard constraints per request (`expected` in `requests.json`, written by
one person, Kavan): a stay is relevant when it meets all of them. The two labellers instead
rate the system's top 3 *after* the run (next paragraph), which gives the approval rate
(7.3.2) and their agreement, but is not a pre-run ground truth. What this means for the
numbers: precision@10 and recall@10 measure whether the stays meet what the guest asked for,
not which stays people would prefer; and the after-the-run labels cannot show good stays the
system left out (recall@10 against the constraint key partly covers that). We found this too
late to redo with the labellers' time, so it is reported here as a deviation.

**Human labels.** Timothy and Sharan each labelled the 150 top-3 rows (`bench/labels/eval_det_1/`)
independently: relevance and suitability 0–2, filters_correct and fairness_concern yes/no.
`python -m bench.agree --run eval_det_1` gives the agreement (the human ceiling above): relevance
89% (kappa 0.73, weighted 0.83), suitability 71% (kappa 0.49, weighted 0.71), filters_correct
94% (kappa 0.85). fairness_concern agrees on 88% of rows but its kappa is about 0 (-0.04): Sharan
flagged 14 rows and Timothy 4, never the same row, so it is not a shared judgement and we do not
use it as a result. Both would accept the top pick in 42 of 50 requests (0.84, recorded on
matcher-v1); that is a labelling result, not the 7.3.2 approval rate below. **Adjudication:** 57
rows differ in at least one field. Two teammates who did not label (Farzaan and Prajeet) settle them together in
`disagreements.csv` (the `*_agreed` columns); `bench.agree` then writes `adjudicated.csv` and
the numbers after adjudication. Status: not done yet. No label in this repo is generated.

**Human-in-the-loop approval study (7.3.2).** In the app, on the AI match page, a person approves
the recommendation as it is, edits it to another stay from the debate, or rejects it, with a
reason; the decision is stored on the task and as feedback with the trace_id. Farzaan enters
R01–R25 and Prajeet R26–R50, who did not label and have not seen the answer key (`bench/approvals/assignments.md`), 50 decisions in all, then
`python -m bench.approvals export --name <person>`; `python -m bench.approvals report` writes
`bench/reports/approvals.md` (approved as-is / edited / rejected, reasons). Status: not done yet.

**Qualitative cases** (`python -m bench.cases --run eval_det_1`, `bench/reports/cases_eval_det_1.md`).
Found by rule, not picked by hand:

- *Wrong:* 3. R36 "Me and my dog in Santa Cruz" (parser did not count "me" as one guest), R38
  "$600 total for 3 nights" (rules missed a total without "under"), R50 "anywhere in the Bay
  Area" (one irrelevant stay in the top 3).
- *Auditor changed the outcome:* 10 of 50. The cases script replays each debate with the same
  pure functions, with and without the Auditor; all 50 live results were reproduced exactly, and
  in 10 the recommendation is different without the Auditor.
- *Deadlock:* 5 forced decisions; the report shows the votes and the rule that decided.

## 6. Fairness test (13.7)

`python -m bench.fairness --run eval_det_1` (`bench/reports/fairness_eval_det_1.md`), over the
27 requests with at least three eligible stays:

| | Matching | Risk | Auditor | Final |
|---|---|---|---|---|
| New listings: share of top 3 vs share of eligible (1 = fair) | 0.37 | 0.37 | 1.28 | 0.55 |
| Rank gap between popularity twins (0 = alike) | 2.6 | 2.2 | 1.0 | 2.0 |
| Top pick is just the cheapest eligible stay | 8/27 | 3/27 | 0/27 | 3/27 |

The Auditor does what it is for: new listings get at least their share, near-identical
listings are kept together whatever their review count, and it never ranks by price alone. The
final ranking sits between the agents, which is the point of the debate. New listings are still
under-shown in the final top 3 (0.55); that is a known limitation, and the next version to try
would raise the Auditor's influence on that signal. Unit tests for the same properties are in
`tests/test_scoring.py` (`test_fairness_*`).

## 7. Demo run sheet

Stack up (`docker compose up -d --build`, `npm run gen:properties` once). From
`services/ai-service` with the requirements installed (or the Docker command in the bench README):

| # | Command | What to show | Takes |
|---|---|---|---|
| 1 | `npm run dev:client`, open http://localhost:5173, AI page, type a request | live debate, verdict, approve, then "Request to book" | 1 min |
| 2 | `python -m bench.demo concurrent` | three debates interleaved; all checks true; `cross_trace_dropped` line (13.11) | 10 s |
| 3 | `python -m bench.demo faults` | `harness.rejected` for the forged Risk reply, Risk retries, Fairness `agent.timeout` at 20 s, result with 2 agents and the limitation (7.5.5, 13.10) | 30 s |
| 4 | `python -m bench.compare eval_det_1 eval_det_2` | before and after for matcher-v2 (13.6) | 5 s |
| 5 | `python -m bench.cases --run eval_det_1` and `python -m bench.fairness --run eval_det_1` | wrong, Auditor and deadlock cases; fairness table | 5 s |
| 6 | Kafka UI http://localhost:8090, topic `debate.round.0.dlq` | the rejected message from step 3 with its failure_reason header | 1 min |
| 7 | `python -m bench.table731 --run eval_det_1` | the spec 7.3.1 table: baseline, Matching alone, debate without and with the Auditor, human ceiling | 5 s |

For a fresh benchmark number on demo day: `python -m bench.run --run eval_demo` (about a minute).

## 8. Limitations

- The pool has no calendar, host, complaint or review-text data, so no agent claims to use them;
  dates are checked once, by the Chair, against the property service.
- precision@10 is capped by how few stays meet each request (mean 4.2), so 0.41 is close to
  the ceiling; recall@10 and precision@3 are the more telling numbers.
- The labellers rated the full debate's top 3 only, so the "labellers' favourite" rank in the
  7.3.1 table favours the full debate. The labellers never flagged the same fairness concern.
- The parser does not read property type from text ("cabin-style"), see R04.
- Still open: adjudication of the 57 disagreeing label rows, and the 7.3.2 approval study.
- The frontier model tier is built but was not called (no API key); its cost is estimated.
- LLM latency numbers come from one 8 GB laptop.
- Ground truth deviates from spec 7.3.1: precision@10 and recall@10 use a constraint answer key
  written by one person (Kavan), not top-10 lists hand-picked by the labellers before the run.
  The labellers rate the system's top 3 afterwards (approval rate, agreement), see section 5.

## 9. Evidence files

| What | Where |
|---|---|
| Benchmark runs (JSON and CSV per request) | `services/ai-service/bench/results/` |
| v1 vs v2, LLM vs routing vs cache | `services/ai-service/bench/reports/*.md` |
| Cases, fairness test | `bench/reports/cases_eval_det_1.md`, `bench/reports/fairness_eval_det_*.md` |
| Demo transcripts | `bench/reports/demo_concurrent.json`, `demo_faults.json`, `demo_cache.json` |
| Labelling sheets and agreement (kappa, adjudication) | `bench/labels/eval_det_1/` (`agreement.md`, `disagreements.csv`) |
| Spec 7.3.1 five-configuration table | `bench/reports/table731_eval_det_1.md`, `table731_eval_det_2.md` |
| Reflection measurement (7.5.3) | `bench/reports/reflection_eval_det_1.md` |
| Approval study (7.3.2) | `bench/approvals/` (assignments, exports), `bench/reports/approvals.md` |
| Tests | `services/ai-service/tests/` (437 with MongoDB: `TEST_MONGO_URL=mongodb://localhost:27018 pytest -q`) |
