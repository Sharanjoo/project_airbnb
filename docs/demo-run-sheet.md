# Demo run sheet

The order for the live demo: what each person shows, the command, and what to point
at on screen. Every command is in `package.json`; every number it prints comes from the
real databases and Kafka, not from samples. Owners: check your rows and change anything
that does not match how you want to present.

## Before the demo (one machine, about 10 minutes)

```bash
git checkout main && git pull
docker compose up -d --build          # all services, workers and AI agents
docker compose up -d kafka-init       # make sure every topic exists (property.searched is new)
npm run gen:properties                # the 200-property pool the AI ranks
npm run admin:create                  # once per database; log in as "Host" with ADMIN_EMAIL
npm run smoke                         # every /health, one booking through Kafka
npm run smoke:auth
npm run smoke:messaging
npm run smoke:ai
npm run demo:activity                 # real activity so the dashboards are not empty
npm run dev:client                    # http://localhost:5173
```

Open these tabs before starting: the client (http://localhost:5173), Kafka UI
(http://localhost:8090), and a terminal in the repo folder.

Logins: guest `ana@example.com`, host `maya.host@example.com` (both `password123`),
admin from `npm run admin:create`. The demo guests from `demo:activity` are
`gst_demo_act01@demo.invalid` and onwards, with the same password.

If a smoke check fails, stop and fix it before the demo: every later step depends on it.

## Run order

| # | Feature | Who | Command or screen | What to point at |
|---|---|---|---|---|
| 1 | Sign-up, login, gateway | Farzaan | Login page: sign up a guest, log in; then the two curl lines in [slice1-demo.md](slice1-demo.md) | The JWT carries `sub` and `role`; the gateway sets `X-User-Id` / `X-User-Role` and drops spoofed ones (a guest token claiming admin gets 403); an expired token on a public page continues anonymously |
| 2 | Search, listing page | Sharan | Search page, then a listing | Filters, the `mysql · MISS · N ms` badge, unavailable dates on the listing |
| 3 | 13.9 cache invalidation | Sharan | `npm run demo:cache` | MISS, then HIT (faster), the host changes the price, the next search is a MISS with the new price. Optional: `docker compose stop redis`, run again, every search says BYPASS and still works, then `docker compose start redis` |
| 4 | 13.8 search strategies | Sharan | [slice2 doc, 13.8 table](slice2-properties-search.md) | MySQL 79 req/s vs MongoDB 47 (p95 566 vs 1,035 ms), cache 147; why MySQL stays the default. Live, if time allows: the same search with header `X-Search-Strategy: mongo` |
| 5 | 13.3 availability conflicts | Sharan | `npm run test:db -w services/property-service` | Test "13.3: concurrent blocks on the same version": exactly one wins, the rest get `VERSION_CONFLICT`; a booking and a block cannot both take a night |
| 6 | Booking request and host approval | Prajeet | Listing page as a guest: request; Reservation requests page as the host: approve (talking points: [cheat sheet](demo-cheatsheet-bookings-reliability.md)) | The request answers 202 PENDING at once; the host's page updates live; the guest's My trips shows CONFIRMED |
| 7 | 13.1 no double booking | Prajeet | `npm run demo:booking` (talking points: [cheat sheet](demo-cheatsheet-bookings-reliability.md)) | Ten guests, same nights, at the same moment: one REQUESTED, nine REJECTED with DATE_CONFLICT; the night rows in MySQL; after the cancel, someone else gets the nights |
| 8 | 13.2 failure and recovery | Prajeet | `npm run demo:recovery` (talking points: [cheat sheet](demo-cheatsheet-bookings-reliability.md)) | Worker stopped: Kafka keeps the event, nothing in MySQL; restarted: exactly one reservation; offsets rewound: the event is skipped, nothing duplicated. Show the consumer lag in Kafka UI |
| 9 | Messaging | Farzaan | Messages page as guest and host ([slice1-demo.md](slice1-demo.md)) | The booking note opened the conversation; replies arrive live; the host's reply goes Sent, Delivered (the guest's page fetched it), Read; a third user gets 404 |
| 10 | 13.4 real-time updates | Timothy | `npm run demo:realtime` with a listing page open (`WAIT_S=20`) | "Your dates are no longer available" appears without a reload, with its latency; the stale request is still rejected by the worker |
| 11 | Reviews | Timothy | My trips as a guest with a finished stay: leave a review | The listing rating updates through `review.created` and the property worker |
| 12 | Dashboards (Deliverable C) | Timothy | `/dashboards/guest`, `/dashboards/host`, then as admin `/dashboards/platform` | Every number is from the activity just created. Then open one journey: `/dashboards/platform?trace_id=<id>` with a trace id printed by `demo:booking`, and walk it service by service |
| 13 | AI match and debate | Kavan | `/ai` as a guest: "A stay in San Jose for two people under $250 a night with parking" | Parser output, the three agents' rankings, challenges, votes, the Chair's availability check, then approve and "Request to book". With the LLM features on (AWS, `deploy/aws/llm.sh`): the parser shows its tier (rules, small = llama3.2:3b on the instance, frontier = gpt-4o-mini) and why, and each vote says "written by the model" or "rule-based". For the frontier tier: "We are a family of four and we need somewhere to cook, but not a tiny studio and not too pricey. Somewhere in San Jose, ideally with a pool, unless that pushes it over 300 dollars a night." |
| 14 | 13.11 three concurrent debates | Kavan | `npm run smoke:ai` ("Three debates at once"); with the LLM on: `AI_STREAM_TIMEOUT_MS=300000 npm run smoke:ai` | Three traces, each debate only sees its own frames |
| 15 | 13.10 agent timeout | Kavan | `npm run smoke:ai -- --timeout` (about 20 s; 60 s with the LLM on, then prefix `AI_STREAM_TIMEOUT_MS=300000`) | The risk agent is stopped; an `agent.timeout` frame after the round-0 deadline (20 s, or 60 s with the LLM on); the debate still finishes with the other agents and says so |
| 16 | Invalid agent reply and delayed agent (7.5.5) | Kavan | `cd services/ai-service && python -m bench.demo faults` (about 30 s; pauses and unpauses ai-risk and ai-fairness) | A forged Risk opinion (score 7, unknown property) gets `harness.rejected` and lands in `debate.round.0.dlq`; Risk retries and answers properly; Fairness misses the round-0 deadline (`agent.timeout`, 20 s or 60 s with the LLM on); the result finishes with two agents and says so in its limitations |
| 17 | Versioned improvement, before and after (13.6, 7.5.5) | Kavan | `cd services/ai-service && python -m bench.compare eval_det_1 eval_det_2` | matcher-v1 against matcher-v2 (less weight on price) on the same 50 requests: precision@10 and recall@10 unchanged by design, precision@3 0.815 to 0.822, forced decisions 5 to 3. With the human labels in, matcher-v1 stays promoted: the labellers' favourite is ranked 1.11 under v1 and 1.20 under v2. matcher-v3, built from the approval feedback, is also only a candidate (docs/slice5-ai-agents.md, 7.5.4) |
| 18 | 13.12 live change request readiness | Farzaan | Pending the spec text. Rehearsal: [slice1-change-request-runbook.md](slice1-change-request-runbook.md) | A small slice 1 change made, tested, rebuilt with `--no-deps` and reverted live (rehearsal change: messages at most 1000 characters). Replace with the spec's criteria once confirmed |
| 19 | Performance (Deliverable D) | Timothy | [performance-aws.md](performance-aws.md) (JMeter on the AWS instance; laptop numbers in [performance-report.md](performance-report.md) for comparison only); talking points in [demo-cheatsheet-realtime-dashboards-jmeter.md](demo-cheatsheet-realtime-dashboards-jmeter.md) | Search throughput curve, booking pipeline latency, Kafka scaling, cache and index gains, recovery numbers (quote 0 lost, 0 duplicated), the bottlenecks, all measured on AWS |
| 20 | Everyday features | Prajeet | `npm run demo:extras`, then the bell, Saved, Reviews and Account pages in the browser (talking points: [cheat sheet](demo-cheatsheet-bookings-reliability.md)) | A review makes the host's bell light up with "New 5-star review"; the host replies and the guest is told; the host reviews the guest back; a confirmed stay is moved to new dates with the host's approval and the nights swap in one transaction; a reset link works once; a blocked guest is refused on both booking and messaging; details in [everyday-features.md](everyday-features.md) |

## Integration areas each person explains

From [TEAM.md](../TEAM.md):

| Who | Area |
|---|---|
| Farzaan | JWT flow and gateway routing |
| Sharan | Search strategy comparison (13.8) |
| Prajeet | Envelope validation, idempotency, DLQ |
| Timothy | Real-time WebSocket updates (13.4) |
| Kavan | Debate protocol and the 50-request benchmark |

## If something goes wrong live

- **A service is down:** the gateway answers 503 with the service name; `docker compose ps`, then `docker compose up -d <service>`.
- **Port 8080 is taken** (another project's container): `docker ps`, stop that container, `docker compose up -d gateway`.
- **The AI page says availability could not be verified:** `npm run gen:properties` was not run on this database.
- **A dashboard is empty:** run `npm run demo:activity` again.
- **Afterwards:** `npm run demo:activity -- --cleanup` removes the demo data.