# Cheat sheet: rows 2–5 (search) and 13–17 (AI agents)

For Farzaan, presenting on AWS. Every command runs over SSH on the instance:

```bash
ssh -i staybook-key.pem ubuntu@54.167.173.36
cd ~/project_airbnb && set -a; . ./.env; set +a
```

Browser rows use https://54-167-173-36.sslip.io. The Python commands use `~/ai-venv/bin/python`.
All outputs below were measured on AWS on 5 Dec (LLM off), except the 13.8 table in row 4.

---

## Row 2: Search and the listing page

**Do:** Search page → city San Jose, 2 guests, a max price → open a listing.
**Point at:** the badge under the results, `mysql · MISS · N ms` (strategy, cache, time). Search
again with the same filters: it says `HIT` and is faster. On the listing, the unavailable dates
are greyed out in the calendar.
**If asked:** results come from MySQL with indexes on status, city and price. Redis keeps a search
for 60 s (cache-aside); any change to a listing bumps a version number, so old cached searches
are never served.

## Row 3: 13.9 cache invalidation

**Run:** `npm run demo:cache`
**You see (AWS, 5 Dec):**

```
1. search                          cache=MISS      80.0 ms   first: prp_gen_03002 $25
2. same search again               cache=HIT       10.5 ms   first: prp_gen_03002 $25
3. host sets prp_gen_03002 to $18   HTTP 200     17.1 ms   (update + cache invalidation)
4. same search after the update    cache=MISS      11.3 ms   first: prp_gen_03002 $18
   OK: new price $18 served, stale $25 not returned.
   price put back to $25 (HTTP 200), so the demo can be run again.
```

**Point at:** MISS → HIT (faster) → the host changes the price → MISS with the new price. The
stale price is never returned. It resets the price at the end, so it can be run again.
**Optional:** `docker compose stop redis`, run it again: every search says `BYPASS` and still
works. Then `docker compose start redis`.
**If asked:** AWS measured the cache at 3.3× throughput end to end (104 → 345 req/s at 100 users).

## Row 4: 13.8 search strategies

**Show:** the 13.8 table in docs/slice2-properties-search.md. MySQL 79 req/s against MongoDB
47 req/s (p95 566 against 1,035 ms), cache 147 req/s. **These were measured on a laptop: say so.**
**Live:**

```bash
for s in mysql mongo; do curl -s -X POST localhost:8080/api/v1/property/properties/search \
  -H 'Content-Type: application/json' -H "X-Search-Strategy: $s" -H 'X-Cache-Mode: bypass' \
  -d '{"location":{"city":"San Jose"},"guests":2}' | jq '.data | {strategy, cache, took_ms, total}'; done
```

**You see (AWS):** both say `"total":775`. Warm, MySQL takes about 9–10 ms and MongoDB 11–17 ms.
The very first call after a quiet spell is slower for whichever runs first (132 ms once), so run
the loop once before showing it.
**Point at:** the same search, the same results (`total`), answered by each strategy. `took_ms`
shows the time. One request is not a benchmark: the table above is the measured comparison under load. MongoDB needs two round trips (the read model, then availability), which is why
MySQL stays the default.

## Row 5: 13.3 availability conflicts

**Run once as a warm-up before the demo, then again live:**
`npm run test:db -w services/property-service`
**You see:** `tests 15  pass 15  fail 0` (about 1 s on AWS; it prints `ℹ` or `#` in front depending
on the terminal), and the line
`✔ 13.3: concurrent blocks on the same version -> exactly one wins, the rest get VERSION_CONFLICT`.
**Point at:** that line. Several requests to block dates on the same listing arrive at once with
the same version number: exactly one wins, and the rest get `VERSION_CONFLICT` (optimistic locking). A booking and a block can never both take the same night.

---

## Row 13: AI match and the debate

**Do:** log in as a guest → **AI match** → type
*"A stay in San Jose for two people under $250 a night with parking"* → watch it fill in.
**Point at, top to bottom:**
1. **Understood as** – the parser's checklist (city, guests, max price, amenities).
2. **The three agents' cards** – Matching (fit), Risk (warning signs), Fairness (the Bias Auditor:
   new listings are not buried, price alone does not win). Each ranks all 200 stays on its own.
3. **Challenges** – the Chair measures how much they disagree and makes each defend its pick.
4. **Votes** – keep or switch, each citing evidence.
5. **Verdict** – the pick, the vote count, dissent, risks, and "availability verified" (the Chair
   asked the property service).
6. **Approve** → **Request to book**. The AI never books anything itself.

**If the LLM features are on** (`bash deploy/aws/llm.sh`, see below):
- The parser line names the tier: *"routed to rules only / the small model / the frontier model:
  \<reason\>"*.
- Each vote says *"written by the model"* or *"rule-based"*. The explanation says *"written by the
  model, checked against the facts above"* or *"template"*.
- For the frontier tier (gpt-4o-mini), type: *"We are a family of four and we need somewhere to
  cook, but not a tiny studio and not too pricey. Somewhere in San Jose, ideally with a pool,
  unless that pushes it over 300 dollars a night."* → routed to the frontier model (38 words,
  negations). *"a place to cook in Oakland"* → the small model (llama3.2:3b on the instance).
- **Before the demo, empty the semantic cache** so the first run is a live model call (it only
  clears the AI parser's cache, not bookings or listings; rehearsals fill it again):

  ```bash
  cd ~/project_airbnb && docker compose exec -T mongo mongosh airbnb --quiet --eval 'db.ai_semantic_cache.deleteMany({})'
  ```

- **Where to point:** the grey text at the end of the "Understood as" line (zoom the browser to
  150%). First run of the family-of-four sentence (AWS, 5 Dec):
  *"(parser: rules and gpt-4o-mini (amenities); routed to the frontier model: hard request: 38
  words, negations or conditions)"*. Type the same sentence again: *"(parser: rules and a cached
  model answer (amenities); routed to the frontier model: … (semantic cache hit))"*: no model
  call, no cost.
- If the label looks old (no "routed to" part), the browser has the old app: press Cmd+Shift+R.
- Measured on AWS with the LLM on: the parking sentence 5 s, the Oakland one 15 s, the
  family-of-four one 7 s, start to verdict.

**Likely questions:**
- *Why not let the LLM decide?* We measured it on the 50-request benchmark: precision@10 is
  0.411 with rules, with llama3.2:3b, and with gpt-4o-mini. The labellers' favourite ranks 1.11
  (rules), 1.13 (gpt-4o-mini) and 1.24 (llama). So the model writes the arguments, and code keeps
  the ranking, the decision rules and the availability check. Every model sentence is checked
  against the facts; a failed reply gets one rewrite, then the formula.
- *How long does a request take?* Rules only: under a second. With gpt-4o-mini writing the debate,
  the model part takes about 8 s per request (measured on the 50-request replay); with llama on a
  laptop, about a minute.
- *What does it cost?* gpt-4o-mini: $0.71 per 1,000 debates; the whole 50-request benchmark cost
  $0.036 (measured).
- *Does it remember the conversation?* No. Each request is its own traceable task; conversation
  memory is future work (the brief does not ask for it).

## Row 14: 13.11 three debates at once

**Run:** `npm run smoke:ai` (with the LLM on: `AI_STREAM_TIMEOUT_MS=300000 npm run smoke:ai`).
About 11 s on AWS with the LLM off; it ends `AI smoke test passed`.
**Point at** the section "Three debates at once": three separate traces; Napa, Oakland and
Monterey each get their own request and only their own frames. Then the "Kafka" section: every AI
topic's messages have a valid envelope and key = trace_id, and a malformed message goes to
`debate.round.0.dlq`.
**If asked:** isolation comes from the Kafka key (trace_id) and the Chair keeping each debate's
state in MongoDB under its task id.

## Row 15: 13.10 agent timeout

**Run:** `npm run smoke:ai -- --timeout`
**Point at:** the "Agent timeout" section:
`ok agent.timeout frame for risk after the round-0 deadline (20 s)` – 60 s if the LLM is on – and
`ok the other two still decided, and the result says risk is missing`.
**Ignore:** two kafkajs lines at the end (`Response without match`, `LeaveGroup ... The coordinator
is not aware of this member`). They are the smoke test's own Kafka client leaving its group as it
exits; the test has already passed.
**If asked:** the Chair continues with 2 of 3 agents and writes in the result's limitations which
agent is missing. With fewer than 2 it stops safely.

## Row 16: invalid reply and delayed agent (7.5.5)

**Run:** `cd services/ai-service && ~/ai-venv/bin/python -m bench.demo faults` (about 30 s; over a minute with the LLM on).
Afterwards run `git checkout -- bench/reports/demo_faults.json` so the next `git pull` is clean.
**You see (laptop run; on AWS the same checks, verdict at 20.6 s, 27 s in all):**

```
pausing ai-risk and ai-fairness
  0.89s  -> publishing an invalid Risk opinion
  1.15s  F  harness.rejected   risk
  1.15s  -> unpausing ai-risk; ai-fairness stays paused
  1.66s  F  agent.published    risk
 20.76s  F  agent.timeout      fairness
 21.02s  F  verdict
checks:
  harness_rejected: True   in_round0_dlq: 1   risk_published_after_retry: True   fairness_timeout: True
```

**Point at:** a forged Risk opinion (a score of 7 and a stay that is not in the pool) is rejected
and parked in the dead-letter topic. The real Risk agent then answers properly. Fairness misses
the deadline, and the result still finishes with two agents and says so in its limitations.

**The log lines, if you show `docker compose logs --tail 50 ai-chair ai-fairness`:**
- `agent chair sent debate.round.0 offset N to DLQ: HarnessRejected: ranked[0].property_id
  'prp_not_in_pool' is not in the property pool; ranked[0].score must be between 0 and 1; …`
  plus a Python traceback ending in `agents.chair.HarnessRejected`. **This is the deliberate fault:**
  the Chair's harness checked the forged message, refused it, and sent it to
  `debate.round.0.dlq` with the reasons. The traceback is how the rejection is logged, not a crash.
- `Heartbeat failed: local member_id was not recognized; resetting and re-joining group`,
  `Heartbeat session expired - marking coordinator dead`, then `Joined group 'agent-fairness-cg'`.
  **Also expected:** Fairness was paused (frozen) longer than Kafka's session timeout, so Kafka
  dropped it from its consumer group. When it was unpaused it noticed and rejoined, with nothing
  lost.

## Row 17: versioned improvement, before and after

**Run:** `cd services/ai-service && ~/ai-venv/bin/python -m bench.compare eval_det_1 eval_det_2`
**Point at:** matcher-v1 against matcher-v2 (less weight on price) on the same 50 requests:
precision@10 0.411 → 0.411 and recall@10 0.966 → 0.966 (unchanged by design), precision@3 0.815
→ 0.822, forced decisions 5 → 3.
**Then:** with the human labels in, matcher-v1 stays promoted. The labellers' favourite ranks 1.11
under v1 and 1.20 under v2. matcher-v3, built from the 50 approval decisions, is also only a
candidate: it did not beat v1 on the labels (docs/slice5-ai-agents.md, 7.5.4).
**If asked:** a version is a stored set of Matching weights. Every task records which version it
ran with, and a candidate is promoted only after the same 50 requests are compared.

---

## Turning the LLM features on and off (AWS)

```bash
bash deploy/aws/llm.sh        # on: llama3.2:3b on the instance + gpt-4o-mini (needs the OpenAI key once)
bash deploy/aws/llm.sh off    # back to rule-based
```

Rows 13–17 work either way. With the LLM on, deadlines are longer (round 0: 60 s), so rows 15 and
16 take longer.
