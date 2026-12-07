# Staybook: distributed rental and booking platform

Group project for Distributed Systems: an Airbnb-style rental platform built as
REST microservices joined by Kafka, with MySQL, MongoDB, Redis and a multi-agent
AI recommendation service. The API design (Deliverable A) is the source of truth
for every endpoint and event in this repo.

| Slice | Owner | Design note |
| --- | --- | --- |
| 1. Users, auth, gateway, messaging | Farzaan | [messaging](docs/slice1-messaging.md), [account deletion](docs/slice1-account-deletion.md), [admin account](docs/slice1-admin-account.md) |
| 2. Properties, search, availability, cache | Sharan | [docs/slice2-properties-search.md](docs/slice2-properties-search.md) |
| 3. Bookings and reliability | Prajeet | [docs/slice3-bookings.md](docs/slice3-bookings.md) |
| 4. Reviews, analytics, real time, load tests | Timothy | [docs/slice4-reviews-analytics-realtime.md](docs/slice4-reviews-analytics-realtime.md) |
| 5. AI agent service | Kavan | [docs/slice5-ai-agents.md](docs/slice5-ai-agents.md); code in [services/ai-service](services/ai-service) |

- Architecture diagram (client, services, Kafka topics, databases, workers, AI agents): [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Database schema diagrams, indexes and sample records: [docs/SCHEMA.md](docs/SCHEMA.md)
- Everyday features (notification centre, reviews both ways, date changes, blocking a guest, saved stays, account, forgot password): [docs/everyday-features.md](docs/everyday-features.md)
- Performance report (spec §9, Deliverable D): measured on the AWS instance in [docs/performance-aws.md](docs/performance-aws.md); the laptop run is in [docs/performance-report.md](docs/performance-report.md) for comparison
- Who built what, with commits and reviews (spec §12): [docs/CONTRIBUTIONS.md](docs/CONTRIBUTIONS.md)
- Demo order, commands and what to point at: [docs/demo-run-sheet.md](docs/demo-run-sheet.md)
- Team working rules: [TEAM.md](TEAM.md)

## Stack

| Tier | Technology |
| --- | --- |
| Client | React 18 + Vite (`client/`) |
| Services | Node 22 + Express (`services/*`), FastAPI for AI (`services/ai-service`) |
| Middleware | Kafka 3.8 (KRaft, no ZooKeeper), shared JSON envelope, DLQ per topic |
| Data | MySQL 8 (transactions), MongoDB 7 (documents, traces, AI debate), Redis 7 (cache) |

## Prerequisites

- Docker Desktop (running)
- Node.js 22 or newer: `node -v`
- Python 3.12 (only if you work on the AI service outside Docker)

## Quick start

```bash
npm install                  # installs every Node workspace
cp .env.example .env         # Windows PowerShell: Copy-Item .env.example .env
npm run infra:up             # Kafka + topics, MySQL, MongoDB, Redis, Kafka UI
npm test                     # unit tests for all Node services
```

Then either run the services you are working on locally:

```bash
npm run dev:gateway
npm run dev:user
npm run dev:user-worker      # guest booking_count / saved_properties_count from Kafka
npm run dev:booking
npm run dev:booking-worker
npm run dev:property         # property API
npm run dev:property-worker  # cache invalidation, ratings, Mongo read model
npm run dev:messaging        # messaging API (threads, messages)
npm run dev:messaging-worker # booking.requested -> conversation + first message
npm run dev:review           # reviews
npm run dev:analytics        # dashboard endpoints and traces
npm run dev:notify           # WebSocket pushes (live Messages page)
npm run dev:client           # http://localhost:5173
```

or run everything in Docker:

```bash
docker compose up -d --build   # every service, worker and AI agent; kafka-init creates the topics
npm run gen:properties         # the 200-property pool the AI ranks (once per database)
npm run smoke                  # health checks + one booking through Kafka
npm run smoke:auth             # sign up, log in, list a property and book with real tokens
npm run smoke:messaging        # booking note -> conversation, replay safety, access rules
npm run smoke:ai               # AI debate end to end; add -- --timeout to stop one agent
```

After pulling a change that adds a Kafka topic, run `docker compose up -d kafka-init`
once: topics are not created automatically.

Kafka UI is at http://localhost:8090 for topics, messages, consumer groups and lag.

**Admin account (Platform and AI dashboards).** Run this once on each database, including the
demo database, before anyone opens `/dashboards/platform`:

```bash
npm run admin:create         # asks for the password without showing it; safe to run again
```

Then log in on the Login page with **Host** selected (default email `admin@staybook.test`, or
`ADMIN_EMAIL`). Details: [docs/slice1-admin-account.md](docs/slice1-admin-account.md).

## Ports

| What | Port on your machine |
| --- | --- |
| Client (Vite) | 5173 |
| API Gateway | 8080 |
| User / Property / Booking / Messaging / Review / Analytics | 8001 to 8006 |
| AI Agent Service | 8007 |
| Notification gateway (WebSocket) | 8009 |
| Kafka (from your machine) | 9094 |
| MySQL | **3307** (not 3306, so it does not clash with a local MySQL) |
| MongoDB | **27018** |
| Redis | 6379 |
| Kafka UI | 8090 |

## Repository layout

```
contracts/                 envelope.schema.json, shared by Node and Python
infra/kafka/               topics.txt + create-topics.sh (each topic also gets <topic>.dlq)
infra/mysql/init/          001_schema.sql, 002_seed.sql (run on first container start)
infra/mongo/init/          collections and indexes
packages/common/           shared Node library, used by every Node service:
                             envelope create/validate, EventBus (publish, consume with
                             retry + DLQ + manual commit), claimEvent (consumer idempotency),
                             error model, Express app factory, DB clients
services/gateway/          JWT check, rate limit, trace id, routes /api/v1/<service>/...
services/<name>-service/   src/index.js (API), src/routes.js, src/models/ (data access),
                           src/worker.js (Kafka consumer, separate process), test/
services/notification-gateway/  Kafka events -> WebSocket pushes
services/ai-service/       FastAPI app/ + agents/ (one process per agent) + tests/
client/                    React pages: search, listing, trips, requests, messages, AI match,
                           guest / host / platform dashboards
scripts/                   smoke:* end-to-end checks, demo:* feature demos, data generators
tests/load/                JMeter plans, load scripts and result summaries (Deliverable D)
docs/                      design notes per slice, performance report, contributions, demo run sheet
```

## How a request flows

```
React -> gateway :8080 -> Booking API :8003 -> Kafka booking.requested
      -> booking-worker (MySQL transaction) -> booking.confirmed / rejected
      -> notification-gateway -> WebSocket -> React
```

```
React -> gateway -> AI API :8007 -> Kafka ai.requests -> parser -> matching / risk / fairness
      -> Chair (debate rounds, votes, availability check) -> ai.results -> WebSocket stream -> React
      -> guest approves -> normal POST /bookings/request
```

`trace_id` is created at the gateway (or by the client) and carried in the
`X-Trace-Id` header and every Kafka envelope, so one journey can be followed end to end.
Every consumer records a trace step in MongoDB, and the admin trace view
(`GET /api/v1/analytics/traces/{trace_id}`) shows the whole path with each service's latency.

## Conventions (from the API doc)

- Success body `{ "data": ..., "trace_id": ... }`; error body `{ "error": { code, message, details, retryable }, "trace_id" }`. Use `Errors.*` from `@airbnb/common`, never hand-written error JSON.
- Validate every request body with Joi (`validateBody`) or Pydantic. Unknown fields are rejected.
- State-changing booking and AI-approval calls require an `Idempotency-Key` header.
- Publish only through `bus.publish(topic, createEnvelope(...), key)`. It validates the envelope first.
- Consumers call `claimEvent(conn, group, env, topic)` inside the same MySQL transaction as their write.
- Stay dates are plain `YYYY-MM-DD`; timestamps are UTC ISO strings ending in `Z`.
- Topic names come from `TOPICS` in `@airbnb/common`. To add a topic, edit `infra/kafka/topics.txt` **and** `packages/common/src/topics.js` (a test checks they match).

## Data and experiment scripts

```bash
npm run gen:properties                       # the fixed 200-property pool (AI benchmark "active-pool-v1")
npm run gen:properties -- --count 10000 --mongo   # bigger dataset + MongoDB read model for search experiments
npm run bench:search -- --strategy mysql --cache off   # search benchmark, results in tests/load/results/
npm run demo:booking                         # 13.1 demo: ten guests race for the same nights, exactly one wins
npm run demo:recovery                        # 13.2 demo: worker stopped and restarted, no lost or duplicate booking
cd services/ai-service && python -m bench.run          # AI 50-request benchmark + labelling (services/ai-service/bench/README.md)
cd services/ai-service && python -m bench.demo faults # AI demos: concurrent | faults | cache (docs/slice5-ai-agents.md)
npm run demo:cache                           # 13.9 demo: MISS, HIT, price change, fresh MISS
npm run demo:realtime                        # 13.4 demo: live 'dates no longer available' push and its latency
npm run demo:extras                          # notifications, reviews both ways, blocking, saved stays, password change and reset, changing booking dates
npm run demo:activity                        # real activity for the dashboards (-- --cleanup removes it)
```

Load tests and how to rerun every experiment in the performance report: [tests/load/README.md](tests/load/README.md).

## Tests

```bash
npm test                                   # all Node unit tests
npm test -w services/booking-service       # one service
npm run test:db -w services/booking-service  # double-booking + duplicate-event test, needs MySQL running
npm run test:db -w services/property-service # property SQL, concurrent updates, cache invalidation; needs MySQL + Redis
npm run test:db -w services/user-service   # sign-up race, login, seed accounts, user foreign keys; needs MySQL
npm run test:db -w services/messaging-service # threads and messages; needs MySQL + MongoDB
npm test -w client                         # AI page stream and debate logic
cd services/ai-service && pip install -r requirements.txt && pytest
```

Every service has a `routes.test.js` that fails if an endpoint from the API doc
is missing. Wait for MySQL to accept connections before `test:db`
(`docker compose ps` shows it healthy): right after `infra:up` the first tests
fail with "Connection lost".

**Seed accounts** (password `password123`): guest `ana@example.com`, host
`maya.host@example.com`. The admin is created separately with `npm run admin:create`.

## What is built

Every endpoint in the API doc is implemented; none answers `501` any more.

| Slice | Highlights | Mandatory features |
| --- | --- | --- |
| 1 | Guest and host sign-up and login (bcrypt, JWT), gateway that drops stale tokens on public routes and refuses deleted accounts, profiles with optimistic locking, Kafka-driven guest counters, messaging on MongoDB with the booking-to-thread worker, admin account setup | 13.12 live change request readiness (status to confirm) |
| 2 | Listings, search with two strategies (MySQL, MongoDB read model), availability with version checks, Redis cache with version-counter invalidation, property worker, search events for the geo report | 13.3 availability conflicts, 13.8 search strategy comparison, 13.9 cache invalidation |
| 3 | Booking request, approve, decline, cancel; the worker claims nights in one transaction (unique night key), refuses host-blocked dates and deleted guests; Idempotency-Key replay; scheduler for expiry and completion | 13.1 no double booking, 13.2 consumer failure and recovery |
| 4 | Reviews, analytics and traces from live data, guest / host / platform / AI dashboards, notification channel rules and 13.4 latency, trace step per consumed event, JMeter load tests and the performance report | 13.4 real-time updates, Deliverable C, Deliverable D |
| 5 | FastAPI AI service: parser, matching / risk / fairness agents, Chair with challenges, votes and a final availability check, live WebSocket stream, human approval, feedback, config versions with matching weights (before-and-after for matcher-v2), optional model routing and semantic cache, AI match page; 50-request benchmark with baseline, cases and fairness test ([docs/slice5-ai-agents.md](docs/slice5-ai-agents.md)) | 13.10 agent timeout, 13.11 three concurrent debates |

## Known limitations

- **Events after a committed write are best effort.** A service saves first, then publishes; if Kafka is down the write stands and the event is logged as failed. A transactional outbox would close this; it is named as future work in the slice notes.
- **Consumer retries are in-process** (bounded, with backoff), then the event goes to `<topic>.dlq`. There are no separate retry topics. Replaying a DLQ is a manual step: [tests/load/README.md](tests/load/README.md).
- **AI match ranks the fixed 200-property pool**, so run `npm run gen:properties` first: without those rows in MySQL, listing links and booking answer 404 and availability stays unverified.
- **The AI task stream checks the token but not account deletion** (the API gateway and the notification gateway do).
- **AI tests run offline**; set `TEST_MONGO_URL=mongodb://localhost:27018` to also run the MongoDB store tests.
- **AI benchmark human labels:** two labellers rated the full debate's top 3 for all 50 requests (relevance kappa 0.73; `services/ai-service/bench/labels/eval_det_1/agreement.md`). The ground truth for precision@10 is a constraint answer key, not pre-run picks (spec 7.3.1 deviation), so the 7.3.1 table has no precision@10 for the human ceiling. Adjudication (Kavan settled all 57 disagreements) and the 7.3.2 approval study (50 decisions, 0.68 approved as-is) are done; see docs/slice5-ai-agents.md.
