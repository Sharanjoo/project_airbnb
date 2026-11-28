# Architecture

This is the architecture diagram the submission checklist asks for (spec section 12).
It shows the client, the services, the Kafka topics, the databases, the workers and
the AI agents. The diagrams are Mermaid, so GitHub draws them in the browser. The
database side is in [SCHEMA.md](SCHEMA.md).

The numbers and names below come from `docker-compose.yml`, `infra/kafka/topics.txt`
and the `worker.js` files. If one of those changes, change this page too.

## The whole system

```mermaid
flowchart TB
  client["React client<br/>guest and host pages"]

  subgraph tier2["Tier 2: services"]
    gw["API gateway :8080<br/>JWT check, trace id, 503 on failure"]
    ng["Notification gateway :8009<br/>Kafka to WebSocket"]
    subgraph apis["REST services, one API process each"]
      us["user :8001"]
      ps["property :8002"]
      bs["booking :8003"]
      ms["messaging :8004"]
      rs["review :8005"]
      an["analytics :8006"]
      ai["AI service :8007<br/>FastAPI + WebSocket"]
    end
    subgraph workers["Workers, separate processes"]
      uw["user-worker"]
      pw["property-worker"]
      bw["booking-worker<br/>+ scheduler"]
      mw["messaging-worker"]
      aw["analytics-worker"]
    end
    subgraph agents["AI agents, one process each"]
      parser["parser"]
      match["matching"]
      risk["risk"]
      fair["fairness"]
      chair["chair"]
    end
  end

  kafka[("Kafka<br/>26 topics, each with a .dlq")]

  subgraph tier3["Tier 3: data"]
    mysql[("MySQL<br/>users, listings, bookings")]
    mongo[("MongoDB<br/>messages, reviews, traces, AI debate")]
    redis[("Redis<br/>search cache, deleted-account marks")]
  end

  client -->|"HTTPS /api/v1"| gw
  client <-.->|"WebSocket"| ng
  gw --> us & ps & bs & ms & rs & an & ai

  us & ps & bs & ms & rs & ai -->|publish| kafka
  kafka -->|consume| uw & pw & bw & mw & aw & ng
  kafka <-->|"debate rounds"| parser & match & risk & fair & chair

  us & uw --> mysql
  ps & pw --> mysql
  bs & bw --> mysql
  ms & mw --> mongo
  rs --> mongo
  an & aw --> mongo
  ai --> mongo
  chair --> mongo
  ps --> redis
  gw -.-> redis
  gw -.-> mysql
  ng -.-> redis
  ng -.-> mysql
```

How to read it:

- The client talks to the gateway over REST. The gateway checks the JWT, adds a
  trace id and forwards to the right service. If a service is down it answers 503.
- The only direct line from the client to a backend is the WebSocket to the
  notification gateway. It pushes events such as "these dates are taken" (13.4).
- An API process accepts the request, checks it and publishes an event. A worker
  consumes the event and writes to the database. They are separate processes so a
  worker can stop and restart without the API going down (13.2).
- The AI agents never call each other. They only read and write Kafka topics.
- Each service has its own model and data access layer. The dotted lines to MySQL
  and Redis are read-only checks that an account has not been deleted. The agents
  save their debate messages to MongoDB through the AI service store.

## Which service owns what

- **user** (port 8001, MySQL). Its worker, `user-worker` (group `user-cg`), counts
  bookings and saved properties on the guest.
- **property** (8002, MySQL, the MongoDB search copy and Redis). `property-worker`
  (`property-cg`) refreshes the search copy, clears the cache and updates ratings.
- **booking** (8003, MySQL). `booking-worker` (`booking-worker-cg`) claims nights,
  approves, declines, cancels, and expires or completes old bookings.
- **messaging** (8004, MongoDB). `messaging-worker` (`messaging-cg`) opens a thread
  when a booking is requested.
- **review** (8005, MongoDB). No worker. The API publishes `review.created` itself.
- **analytics** (8006, MongoDB). `analytics-worker` (`analytics-cg`) stores every
  event and trace step for the dashboards.
- **notification gateway** (8009). Group `notify-cg`. It pushes booking, availability,
  message and AI results to the browser. It only reads MySQL and Redis, to check that
  the account has not been deleted.
- **AI service** (8007, MongoDB). The agents read and write Kafka, one consumer group
  each (`agent-<name>-cg`). See the debate section below.

The gateway is on 8080. Kafka UI is on 8090 if you want to look at topics.

## Kafka topics

There are 26 topics, and every one has a dead-letter topic (`<topic>.dlq`, one
partition). A message that fails the envelope check, or keeps failing, goes there
with the original bytes and a header that says why. The list is in
`infra/kafka/topics.txt`, and a test keeps it in step with the code.

Each line is: topics, partitions, who publishes, who reads. Analytics reads every
topic, so it is left out of the "read by" part unless it is the only reader.

- `user.created`, `user.updated`: 3 partitions. User API publishes. Analytics reads.
- `property.created`, `property.updated`: 3. Property API publishes. The property
  worker and analytics read.
- `property.viewed`: 6. Property API publishes. Analytics reads.
- `property.searched`: 3. Property API publishes. Analytics reads (the geo report).
- `property.saved`: 3. Property API publishes. The user worker reads.
- `availability.changed`: 3. Property API publishes. The notification gateway reads.
- `booking.requested`: 6. Booking API publishes. The booking worker, the messaging
  worker and the notification gateway read.
- `booking.approved`, `booking.declined`, `booking.cancel_requested`: 6. Booking API
  publishes. The booking worker reads.
- `booking.confirmed`, `booking.rejected`, `booking.cancelled`, `booking.completed`:
  6. The booking worker and its scheduler publish. The property worker and the
  notification gateway read, and the user worker reads `booking.confirmed`.
- `payment.completed`: 3. The booking worker publishes it (simulated). Analytics reads.
- `message.sent`: 3. Messaging API publishes. The notification gateway reads.
- `review.created`: 3. Review API publishes. The property worker reads.
- `review.responded`: 3. Review API publishes. Analytics reads.
- `ai.requests`: 6. The AI API publishes the request, and the parser publishes the
  parsed version. The parser, chair and analysis agents read.
- `debate.round.0`: 6. Matching, risk and fairness publish. The chair reads.
- `debate.round.1`: 6. The chair publishes. The three analysis agents read.
- `debate.round.2`: 6. The three analysis agents publish. The chair reads.
- `ai.results`: 6. The chair publishes. The notification gateway reads.
- `ai.approvals`: 6. The AI API publishes the human decision. Analytics reads.

Every message uses the same JSON envelope (`contracts/envelope.schema.json`):
`event_id`, `event_type`, `schema_version`, `trace_id`, `timestamp`, `actor_id`,
`actor_type`, `entity`, `payload` and `idempotency_key`. It is checked before publishing and again after consuming.
The `trace_id` stays the same from the first click to the last event.

Reliability, in short:

- **At-least-once:** the consumer commits the offset only after the handler is done.
- **Idempotency:** the handler writes its change and a row in `processed_events` in
  one transaction, so a message that arrives twice is applied once.
- **Retries:** after the first try, up to three retries with a doubling backoff
  (starting at 200 ms), then the dead-letter topic. A permanent error skips the retries.
- **Ordering:** booking events use the property id as the message key, so one
  property's events stay in order on one partition.

## One booking, end to end

This is the asynchronous workflow the spec asks for: the UI produces an event,
Kafka carries it, a consumer updates the database, and the UI gets a notification.

```mermaid
sequenceDiagram
  autonumber
  participant G as Guest browser
  participant GW as Gateway
  participant B as Booking API
  participant K as Kafka
  participant W as Booking worker
  participant DB as MySQL
  participant N as Notification gateway
  participant H as Host browser

  G->>GW: POST /bookings/request (Idempotency-Key)
  GW->>B: forward with trace id
  B->>K: booking.requested
  B-->>G: 202 PENDING
  K->>W: booking.requested
  W->>DB: one transaction: reservation, one row per night, history, processed_events
  K->>N: booking.requested
  N-->>H: WebSocket push, new request
  H->>GW: POST /bookings/approve
  GW->>B: forward
  B->>K: booking.approved
  K->>W: booking.approved
  W->>DB: status CONFIRMED, history row
  W->>K: booking.confirmed, payment.completed
  K->>N: booking.confirmed
  N-->>G: WebSocket push, status CONFIRMED
```

Two guests asking for the same nights at the same time is decided in step 7: the
unique key on `(property_id, night)` lets one transaction win and the other is
recorded as `REJECTED` with `DATE_CONFLICT` (13.1).

## The AI debate

The AI service is FastAPI. The agents are separate processes that only talk through
Kafka, and an agent can only publish to the topics the harness allows it.

```mermaid
flowchart LR
  ui["Guest browser"]
  api["AI API :8007"]
  parser["Parser"]
  match["Matching"]
  risk["Risk"]
  fair["Fairness auditor"]
  chair["Chair"]
  ng["Notification gateway"]
  mongo[("MongoDB<br/>ai_tasks, debate_messages,<br/>feedback, agent_versions")]

  ui -->|"POST /ai/requests"| api
  api -->|"ai.requests"| parser
  parser -->|"ai.requests (parsed)"| match & risk & fair
  match & risk & fair -->|"debate.round.0<br/>independent ranking"| chair
  chair -->|"debate.round.1<br/>challenges"| match & risk & fair
  match & risk & fair -->|"debate.round.2<br/>answers and votes"| chair
  chair -->|"ai.results"| ng
  ng -.->|"WebSocket"| ui
  ui -->|"approve, edit or reject"| api
  api -->|"ai.approvals"| mongo
  chair -.->|"every message is saved"| mongo
```

- **Round 0:** the parser publishes the structured request. Matching, risk and
  fairness each rank the same 200-property pool on their own, without seeing the others.
- **Round 1:** the chair measures how much they disagree and sends questions. The
  fairness auditor always gets at least one challenge.
- **Round 2:** the challenged agents answer and each votes: keep, switch or abstain.
- **Result:** the chair applies its written decision rule and publishes `ai.results`.
  The explainer is a function the chair calls, not a separate process, and it writes
  the plain-language reason. The result includes risks and a dissent note.
- **Human checkpoint:** nothing is treated as approved until a person approves,
  edits or rejects it (`ai.approvals`). Agents are not allowed to publish any
  `booking.*`, `availability.*` or `message.*` event.
- **Isolation (13.11):** every message carries the `trace_id`, and each chair only
  handles its own trace, so three debates at once do not mix.
- **Saved trace:** the plan, every round message, votes, errors, feedback and
  versioned changes (`matcher-v1` and later) are stored in MongoDB.

## Where each spec feature lives

- **13.1 double booking:** booking worker and `reservation_nights`. Run `npm run demo:booking`.
- **13.2 consumer failure:** booking worker and `processed_events`. Run `npm run demo:recovery`.
- **13.3 availability conflict:** property API and `availability_version`. Design note in `docs/slice2-properties-search.md`.
- **13.4 live booking state:** notification gateway. Run `npm run demo:realtime`.
- **13.8 search strategies:** property API with MySQL and the MongoDB search copy. Design note in `docs/slice2-properties-search.md`.
- **13.9 cache invalidation:** property API and worker, with Redis. Run `npm run demo:cache`.
- **13.5, 13.6, 13.7, 13.10, 13.11:** the AI service and agents. Use the AI page, or read the saved debate at `/ai/tasks/{task_id}/debate`.
