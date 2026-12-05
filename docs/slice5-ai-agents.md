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
| 5 | Round 2 | Each agent answers and votes keep/switch, citing evidence (`property:prp_…`) or the vote is an abstention. With `LLM_DEBATE=on` a local model writes the answers and the vote (section 4) |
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
change is small and in the right direction by the answer key, but the people disagree: against
the approval study's decisions and the adjudicated labels it is slightly worse than matcher-v1
(33/46 against 34/46 agreement, labellers' favourite 1.20 against 1.11; table below). It stays
a candidate and is not promoted.

**Feedback examples (7.5.4)** (`python -m bench.feedback`, `bench/reports/feedback_eval_det_1.md`).
The 16 edit and rejection reasons from the approval study are coded into themes by keyword rules
that are listed in the report reason by reason, so anyone can check the coding. A theme can
propose a change only if it comes back at least three times.

*Feedback that caused a change.* 10 of the 12 edits chose a cheaper stay that also met the
request ("substantially cheaper", "costs less", "much cheaper than the $340 home"). That became a
versioned candidate, **matcher-v3** (parent matcher-v1): price weight 0.40 to 0.50, rating 0.25 to
0.15, created through `POST /ai/versions`, not by editing matcher-v1. Same 50 requests:

| Version | Agrees with the people's decision | Labellers' favourite, mean rank | Precision@10 / Recall@10 | Precision@3 | Top picks changed |
|---|---|---|---|---|---|
| matcher-v1 (promoted) | 34/46 | 1.11 | 0.411 / 0.966 | 0.815 | – |
| matcher-v2 (Auditor objections) | 33/46 | 1.20 | 0.411 / 0.966 | 0.822 | 2 |
| matcher-v3 (feedback: price) | 33/46 | 1.24 | 0.411 / 0.966 | 0.830 | 1 |
| Filter-count baseline | 28/46 | 1.64 | 0.409 / 0.963 | 0.815 | – |

matcher-v3 changes one top pick and agrees with the people less, not more; only precision@3
against the answer key moves up a little. We also checked whether *any* weights would help: every
combination in steps of 0.1 (286), tuned on Farzaan's decisions and scored on Prajeet's, and the
other way round. Tuning gains 1–4 decisions on the half it was tuned on and loses 1–4 on the other
half (Prajeet's: 14 with matcher-v1, 11.8 on average tuned; Farzaan's: 20 against 18.8). So the
gain is noise and the price theme is not something the Matching weights can fix: no single agent
consistently preferred the stays people chose (Matching 5 of 12, Risk 6, Fairness 3), and the
recommendation is the majority. Decision: matcher-v3 stays a candidate and is not promoted;
matcher-v1 stays live, so there is nothing to roll back. The evaluation did its job here: it
stopped a change that looked reasonable from the feedback.

*Feedback rejected.* Two kinds:

- *Insufficient:* R30, "Request asked for quiet; near transit may be noisy", came up once, and the
  pool has no noise or location data to act on. R04's "cabin-style" (the parser ignores property
  type) also came up once. Both are kept as feedback and change nothing.
- *Unreliable for a change:* 6 edits mention few or no reviews ("only 14 reviews", "no rating
  yet"). That passes the three-times rule, but acting on it means ranking listings with few
  reviews lower, which is the new-listing bias the Fairness agent exists to stop (section 6), so
  we rejected it rather than trade fairness for agreement.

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
  the frontier model: `gpt-4o-mini` through OpenAI (`LLM_FRONTIER_PROVIDER=openai` with
  `OPENAI_API_KEY` set, `app/llm.py` `OpenAIProvider`), or `claude-opus-5-5` through the
  Anthropic SDK (`LLM_FRONTIER_PROVIDER=anthropic` with `ANTHROPIC_API_KEY`). Without a key that
  tier is off and those requests go to the small model, and the parse record says so. The key
  is only read from the environment (`.env`, which git ignores).

On AWS, `deploy/aws/llm.sh` turns all of this on: llama3.2:3b on Ollama on the instance for the
small tier and the cache embeddings, gpt-4o-mini for the frontier tier and the debate
(`docs/deploy-aws.md` section 7).

**Semantic cache** (`SEMANTIC_CACHE=on`, `agents/semantic_cache.py`). What the LLM added is
stored with an embedding (`nomic-embed-text` on Ollama). A new request reuses it if the cosine
similarity is at least 0.9 **and** the numbers, city, amenities and negation match exactly
**and** every cached value is still backed by the new text. That last part matters: "for 2
under $200" and "for 4 under $200" embed almost the same.

Results (`bench/reports/llm-routing-cache.md`, `bench/reports/demo_cache.json`):

| | rules only (eval_det_1) | llama3.2:3b on every request (eval_llm_2) | gpt-4o-mini on every request (eval_gpt_1) | routed, cache cold (eval_route_1) | routed, cache warm (eval_route_2) |
|---|---|---|---|---|---|
| precision@10 / recall@10 | 0.411 / 0.966 | 0.411 / 0.966 | 0.411 / 0.966 | 0.411 / 0.966 | 0.411 / 0.966 |
| parser exact | 0.96 | 0.96 | 0.96 | 0.96 | 0.96 |
| requests sent to a model | 0 | 46 | 46 | 4 | 4 (3 cache hits) |
| parse p50 / p95 (ms) | 32 / 88 | 7,447 / 15,169 | 1,408 / 2,114 | 26 / 10,561 | 20 / 2,280 |
| fallbacks to rules (model error or timeout) | – | 3 | 0 | 1 | 1 |
| model cost, measured | $0 | $0 (local) | $0.0038 (13,665 tokens in, 2,892 out) | $0 | $0 |

- Routing sent 42 of the 46 text requests to rules only, 4 to the small model, 0 to the
  frontier model (the benchmark requests are short and plain, so this is the easy case).
- The frontier model itself, measured (eval_gpt_1, 2026-12-05): gpt-4o-mini through the OpenAI
  API on every one of the 46 text requests. Same accuracy as rules and as llama (it adds
  nothing the rules missed on these requests), 5x faster than llama on the laptop at the median
  and 7x at p95, no fallbacks, $0.0038 for the run ($0.08 per 1,000 requests). A hard request
  outside the benchmark ("We are a family of four and we need somewhere to cook, but not a tiny
  studio ... unless that pushes it over 300 dollars a night") is routed to it, answers in 3.6 s
  for $0.0001, and reads the kitchen that llama missed on the same text.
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
  tier gets used and the ratio drops. The Claude prices are list-price estimates; the
  gpt-4o-mini cost above is measured.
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

### LLM-written debate (`LLM_DEBATE=on`)

With the defaults, round 2 is a formula: half the agent's own score, half the others', minus a
risk penalty, and the "answer" to a challenge is the agent's reasons pasted back. That is
reproducible, but it is not much of a debate. With `LLM_DEBATE=on` (`agents/llm_debate.py`)
a local model (`llama3.2:3b` on Ollama, free, no key) writes three things:

- each agent's **answers to its challenges and its vote** (keep, switch or abstain), in that
  agent's role: Matching argues fit, Risk argues safety, the Auditor is the skeptic;
- the **Auditor's first objection**, in its own words (the rule still finds the concern and its
  evidence; only the wording changes);
- the **explanation** for the guest.

What stays code, so measured evidence and generated text are kept apart (13.6): the round-0
rankings and scores, the challenges, the vote count, the decision rule and the availability
check. The model sees only the facts of the options (price, rating, reviews, what each misses,
risk level, every agent's score) and must reply in a fixed JSON shape with one answer per
challenge and a vote for one of the options. Every reply is checked before it is published:

- every number must appear in the facts (or be the gap between two prices), and it can only
  name stays it was shown;
- it may not vote for a stay that misses a requirement while another option meets them all,
  and its reason may not say a stay "meets every requirement" when the facts list a miss;
- the explanation may not say the agents agreed unless the decision was a consensus.

A failed reply gets one revision with the problems named (the same one-check, one-revision
limit as reflection); if that fails, or the model is down or slow, the agent falls back to the
formula vote and the vote says so (`vote.source`, shown on the AI page as "written by the
model" or "rule-based"). A failed explanation keeps the template. Rounds get longer deadlines
(round 2: 300 s, 120 s per model call) because one local model answers the three agents one after
another; on an 8 GB laptop with the stack running a live LLM debate takes 2–4 minutes. The
prompt version (`debate-llm-v2`) is stored with every vote and explanation.

Results (`python -m bench.llm_eval --run eval_det_1`, `bench/reports/llm_debate_eval_det_1.md`).
The same 50 debates replayed with the run's parsed requests, once with formula votes and once
with the model; the stack is not needed, so Docker can be stopped on an 8 GB laptop.

| | Formula votes | Votes written by llama3.2:3b (local) | Votes written by gpt-4o-mini (OpenAI) |
|---|---|---|---|
| precision@10 / recall@10 | 0.411 / 0.966 | 0.411 / 0.966 | 0.411 / 0.966 |
| top pick meets every requirement (45 requests) | 45/45 | 45/45 | 45/45 |
| labellers' favourite, mean rank | 1.11 | 1.24 | 1.13 |
| decision: consensus / majority / forced | 24 / 21 / 5 | 12 / 27 / 11 | 14 / 19 / 17 |
| votes keep / switch / abstain | 135 / 15 / 0 | 120 / 9 / 3 (model) + 18 formula fallbacks | 137 / 0 / 13, no fallbacks |
| recommendations changed | – | 4 of 50 (3 ties, 1 worse) | 3 of 50 (1 tie, 1 worse, 1 unlabelled) |
| explanations written by the model (passed the check) | – | 17 of 50 | 14 of 50 |
| time for round 2, one agent (median) | under 1 ms | 14 s | 1.8 s |
| whole replay per request (median) | – | 58 s | 8 s |
| cost per 1,000 requests | $0 | $0 (local) | $0.71 (measured: $0.036 for the 50) |

gpt-4o-mini (`bench/reports/llm_debate_eval_det_1_gpt-4o-mini.md`, 2026-12-05) wrote every
vote and every objection, and the grounding check never had to send a reply back, against 18
fallbacks and 7 revisions for llama. But it never switched: every vote is keep or abstain, so
fewer debates reach consensus or a majority and more go to the Chair's tie-break rules (17
forced decisions against 5). It changed 3 recommendations (R33 a tie by the labels; R41 and R42
are impossible requests, one slightly worse and one unlabelled). It argues more reliably than
llama, but like llama it does not pick better stays than the formula, so the default stays the
formula; on AWS, gpt-4o-mini writes the debate when the LLM features are on (`deploy/aws/llm.sh`).

The llama results:

- The model wrote 132 of 150 votes (88%); 18 fell back (13 failed the check twice, 5 model
  errors or timeouts). 7 were fixed on the revision.
- It changed 4 of 50 recommendations (R27, R32, R33, R41). By the labels, 3 are ties (both
  labellers scored the two stays the same) and 1 is slightly worse (R41, an impossible request,
  labels 1,0 against 0,0). So it argues more (twice as many debates end without consensus), but
  it does not pick better stays. The labellers' favourite column drops from 1.11 to 1.24 only
  because ties are broken by the formula debate's order.
- Live, through the whole stack (`bench/results/eval_llm_debate_live_1.json`, R16, R27, R43,
  `LLM_DEBATE=on`): all three finished and waited for approval, in 79–139 s. Only 3 of 9 votes
  were written by the model; 5 fell back after a model timeout (the three agents ask the one
  local model at the same time and queue) and 1 after failing the check twice. In R16 the
  capacity check fired live and sent two votes back. A second live try failed: with the stack
  and the model on one 8 GB laptop, MongoDB and Kafka started timing out. For the demo, pause
  the services the AI page does not need, or use a machine with 16 GB.
- Cost: 2,487 tokens in and 527 out per request. $0 locally; the same tokens would cost about
  $0.51 per 1,000 requests on Haiku 5.5 and $20 on Opus 5.5 at list prices.

What the first run (`debate-llm-v1`, kept in `bench/results/llm_v1/`) got wrong, and what we
changed. These are the failure cases for 7.3.3:

- **R16:** Risk and Fairness switched to a stay that sleeps 2 for a 4-guest request, writing that
  it "meets the guest's capacity requirement". The majority made it the recommendation. The
  check now refuses a vote for a stay that misses a requirement while another meets them all;
  on the rerun both agents were sent back and revised, and R16 is right again.
- **R41–R45 (impossible requests):** 11 votes said the stay "meets all the guest requirements"
  when none does. Now refused. On the rerun the model kept making the claim for most of them:
  8 of the 15 votes in those requests fell back to the formula, and the Auditor abstained after
  its revision in 3 (it could not find an acceptable stay, which is the right answer).
- **Explanations:** 34 of the 39 explanations for debates without consensus said "the agents
  agreed", which hides the dissent the brief says must not be hidden. Some also compared
  ratings wrongly ("a lower rating of 3.65" for the pick's rival when the pick had 3.55). The
  agreement check now rejects those (only 17 of 50 of the saved explanations pass it); the
  template is used instead. The wrong comparisons are not caught by any check.
- Answers to challenges are sometimes generic or describe the agent's method in ways that are
  not true ("I use a weighted score to account for the price weight"). Nothing checks that.

Conclusion: the model makes the debate readable and shows real disagreement, and with the
checks it never broke a hard constraint, but on this benchmark it does not improve the
recommendation, it is about 14 s slower per agent, and its explanations are worse than the
template. So the default stays `LLM_DEBATE=off`, and we demo it on as the "agents arguing"
part. A bigger model would probably write better text; we have not measured that.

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
| Filter-count baseline | 0.409 | 0.963 | 1.02 | 1.64 | Ranks every stay by how many filters and amenities it meets, no model |
| Single-agent matching only | 0.407 | 0.960 | 1.04 | 2.02 | Matching agent's round-0 list alone |
| Full debate without Bias Auditor | 0.411 | 0.966 | 1.00 | 1.42 | Replayed: Matching + Risk debate |
| Full debate with Bias Auditor | 0.411 | 0.966 | 1.00 | 1.11 | The live run (replay reproduces 50/50) |
| Full debate, votes written by llama3.2:3b | 0.411 | 0.966 | 1.00 | 1.24 | Replayed; a local model writes the round-2 answers and votes (section 4) |
| Human label agreement ceiling | – | – | – | same favourite in 41/50 | Relevant/not agreement 89%, kappa 0.73 (agreement before adjudication; the rank columns use the adjudicated labels) |

How to read it. Rows 2–4 are exact replays of the agents' own functions with the run's parsed
requests and weights (`bench/cases.py`), so the only difference between them is which agents
take part. precision@10 and recall@10 hardly move: every configuration puts the stays that
meet all requirements first (score banding), so those two depend on the parser, and the small
differences come from which near misses fill a list when fewer than 10 stays qualify
(precision@10 is capped by that: 4.2 qualifying stays per request on average). What the agents
change is the **order** among the qualifying stays. The labellers' favourite column shows it:
the full debate puts the stay the labellers liked best at 1.11 on average, the debate without
the Auditor at 1.42, Matching alone at 2.02. That column is biased towards row 4, because the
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
the numbers after adjudication. **Done:** Kavan settled all 57 rows (87 fields) in the
adjudication workbook, since Farzaan and Prajeet had no time left. Kavan did not label, but built
the agents, so this is not fully independent (see limitations). After adjudication the top pick is
acceptable (suitability 1 or 2) in 0.88 of requests and 0.747 of rows are relevant; the rank
columns of the 7.3.1 table use the adjudicated labels. No label in this repo is generated.

**Human-in-the-loop approval study (7.3.2).** In the app, on the AI match page, a person approves
the recommendation as it is, edits it to another stay from the debate, or rejects it, with a
reason; the decision is stored on the task and as feedback with the trace_id. Farzaan enters
R01–R25 and Prajeet R26–R50, who did not label and have not seen the answer key (`bench/approvals/assignments.md`), 50 decisions in all, then
`python -m bench.approvals export --name <person>`; `python -m bench.approvals report` writes
`bench/reports/approvals.md` (approved as-is / edited / rejected, reasons). Because entering 50
requests in the app is slow, the same decisions can instead be made on a review page of the recorded
run (`python -m bench.review make`: each request as the verdict screen shows it, with the agents'
votes and the other ranked stays) and entered in a workbook; `bench.review read-approvals` turns it
into the same export, marked `method: review_sheet`. Those decisions are still real people's, but
they do not go through the API, so they are not stored as feedback or on `ai.approvals`; the
report says which way was used. The adjudication has a workbook too (`adjudication.xlsx`, the stay's
facts next to both labels). **Result:** 50 decisions, approval rate (approved as-is) **0.68**
(34), edited 12, rejected 4; approved or edited to another stay from the same debate 0.92. Prajeet
decided R26–R50 in the app; Farzaan decided R01–R25 on the review page. All four rejections are
requests where no stay meets every requirement (R41–R44), which matches the limitation the result
already states. Most edits move to a cheaper stay that also meets the request (10 of 12 reasons
mention price); the reasons are worded differently, so `bench.approvals report` counts each one
once and proposes no change on its own. Details in `bench/reports/approvals.md`.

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
| 7 | `python -m bench.table731 --run eval_det_1` | the spec 7.3.1 table: baseline, Matching alone, debate without and with the Auditor, the LLM debate, human ceiling | 5 s |
| 8 | `LLM_DEBATE=on docker compose up -d ai-matching ai-risk ai-fairness ai-chair`, then one request on the AI page | the agents arguing in their own words, each vote marked "written by the model" or "rule-based"; about 1–2 min per request on an 8 GB laptop | 3 min |

For a fresh benchmark number on demo day: `python -m bench.run --run eval_demo` (about a minute).

## 8. Limitations

- The pool has no calendar, host, complaint or review-text data, so no agent claims to use them;
  dates are checked once, by the Chair, against the property service.
- precision@10 is capped by how few stays meet each request (mean 4.2), so 0.41 is close to
  the ceiling; recall@10 and precision@3 are the more telling numbers.
- The labellers rated the full debate's top 3 only, so the "labellers' favourite" rank in the
  7.3.1 table favours the full debate. The labellers never flagged the same fairness concern.
- The parser does not read property type from text ("cabin-style"), see R04.
- The label adjudication was done by Kavan, who did not label but built the agents, so it is
  not fully independent of the system being judged.
- Farzaan's half of the approval study (R01–R25) was decided on the review page of the recorded
  run, not in the app, so those 25 decisions are not stored as feedback or on `ai.approvals`.
- The frontier tier was measured with gpt-4o-mini, which is OpenAI's small, cheap model, not a
  frontier model in the usual sense; the brief's "10x" cost ratio is an assumption either way.
  None of the 50 benchmark requests is hard enough to be routed to it, so its routed share is 0.
- LLM latency numbers come from one 8 GB laptop.
- The LLM debate's checks catch invented numbers and stays, broken hard constraints and false
  agreement, but not every false sentence (a wrong comparison, a made-up description of how an
  agent works). Its text is shown as generated, next to the facts it was given.
- The LLM debate was benchmarked as a replay without the availability check, the same way as
  rows 2–3 of the 7.3.1 table; live it only ran on a few requests.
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
| Labelling sheets and agreement (kappa, adjudication) | `bench/labels/eval_det_1/` (`agreement.md`, `disagreements.csv`, `adjudicated.csv`) |
| Spec 7.3.1 five-configuration table | `bench/reports/table731_eval_det_1.md`, `table731_eval_det_2.md` |
| Reflection measurement (7.5.3) | `bench/reports/reflection_eval_det_1.md` |
| LLM-written debate (votes, objections, explanations; v1 and v2) | `bench/reports/llm_debate_eval_det_1.md`, `bench/results/llm_eval_det_1_llama3.2-3b.json`, `bench/results/llm_v1/` |
| Approval study (7.3.2) | `bench/approvals/` (assignments, exports), `bench/reports/approvals.md` |
| Feedback to a versioned change (7.5.4) | `bench/reports/feedback_eval_det_1.md`, `bench/results/feedback_eval_det_1.json`; matcher-v3 in `agent_versions` (candidate) |
| Tests | `services/ai-service/tests/` (467 with MongoDB: `TEST_MONGO_URL=mongodb://localhost:27018 pytest -q`) |
