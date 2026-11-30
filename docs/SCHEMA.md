# Database schema

This page covers the database items on the submission checklist (spec sections 3.2
and 12): the schema diagrams, indexes, sample records and the reason each kind of
data lives where it does. The creation scripts are the source of truth. If this page
and a script ever disagree, the script is right.

- MySQL tables: [infra/mysql/init/001_schema.sql](../infra/mysql/init/001_schema.sql)
- MongoDB collections and indexes: [infra/mongo/init/001_init.js](../infra/mongo/init/001_init.js)
- The index experiment, with and without: [infra/mysql/experiments/](../infra/mysql/experiments)

Both scripts run by themselves the first time the containers start on an empty
volume. To start again from nothing: `npm run infra:reset`, then `npm run infra:up`.

## Why two databases

**MySQL holds** guests, hosts, properties, availability blocks, saved properties,
reservations, the nights of each reservation, status history and idempotency records.
These rows have to agree with each other at all times. A booking and its nights are
written in one transaction, a night can belong to only one reservation (a unique
key), and rows point at each other with foreign keys. It is not used for event logs
or AI traces, because those would need a new column every time an event changed.

**MongoDB holds** threads and messages, reviews, every Kafka event, trace steps, AI
tasks, debate messages, feedback, agent versions and the property search copy. These
are documents of different shapes that grow over time. A debate message or a trace
step is written once and read as a whole, and nothing needs to join them. Reviews and
messages are read per property or per thread, which suits one document and a compound
index. It is not used for anything where two writers could break a rule, such as
double booking.

The one place both databases hold the same listing is the search copy in MongoDB
(`property_search`). MySQL is the source of truth. The property worker refreshes the
copy from `property.created` and `property.updated`. It exists so we can compare the
two search strategies on the same data (13.8).

## MySQL

### Diagram

Only keys and the main columns are drawn. The full column list is in the script.

```mermaid
erDiagram
  hosts ||--o{ properties : "owns"
  properties ||--o{ property_photos : "shows"
  properties ||--o{ availability_blocks : "has"
  guests ||--o{ saved_properties : "saves"
  properties ||--o{ saved_properties : "saved as"
  guests ||--o{ reservations : "requests"
  hosts ||--o{ reservations : "receives"
  properties ||--o{ reservations : "booked as"
  reservations ||--o{ reservation_nights : "holds"
  reservations ||--o{ reservation_status_history : "logs"
  reservations ||--o{ reservation_changes : "asks to move"
  hosts ||--o{ host_blocked_guests : "blocks"
  guests ||--o{ host_blocked_guests : "blocked by"

  guests {
    varchar guest_id PK
    varchar email UK
    varchar first_name
    varchar last_name
    varchar location
    json preferences
    int saved_properties_count
    int booking_count
    boolean is_deleted
    int version
  }
  hosts {
    varchar host_id PK
    varchar email UK
    varchar name
    enum verification_status
    decimal response_rate
    int response_time
    enum access_level
    boolean is_deleted
    int version
  }
  properties {
    varchar property_id PK
    varchar host_id FK
    varchar title
    enum property_type
    varchar city
    tinyint capacity
    json amenities
    decimal nightly_price
    decimal cleaning_fee
    enum status
    decimal rating
    int review_count
    int availability_version
    int version
  }
  availability_blocks {
    varchar availability_id PK
    varchar property_id FK
    date start_date
    date end_date
    enum status
    enum source
  }
  saved_properties {
    varchar guest_id PK
    varchar property_id PK
    datetime saved_at
  }

  host_blocked_guests {
    varchar host_id PK
    varchar guest_id PK
    varchar reason
    datetime created_at
  }

  property_photos {
    varchar photo_id PK
    varchar property_id FK
    tinyint position
    enum content_type
    int size_bytes
    mediumblob data
    datetime created_at
  }

  reservation_changes {
    varchar change_id PK
    varchar reservation_id FK
    varchar requested_by
    date old_check_in
    date old_check_out
    date new_check_in
    date new_check_out
    json price_breakdown
    enum status
    varchar reason
    datetime created_at
    datetime decided_at
  }

  password_resets {
    char token_hash PK
    enum account_type
    varchar account_id
    datetime expires_at
    datetime used_at
  }
  reservations {
    varchar reservation_id PK
    varchar property_id FK
    varchar guest_id FK
    varchar host_id FK
    date check_in
    date check_out
    tinyint guest_count
    json price_breakdown
    decimal total_price
    enum status
    varchar cancellation_reason
    char trace_id
  }
  reservation_nights {
    varchar property_id PK
    date night PK
    varchar reservation_id FK
  }
  reservation_status_history {
    bigint id PK
    varchar reservation_id
    varchar from_status
    varchar to_status
    varchar actor_id
    char trace_id
    datetime at
  }
  idempotency_keys {
    varchar idempotency_key PK
    char request_hash
    smallint response_status
    json response_body
    varchar actor_id
  }
  processed_events {
    varchar consumer_group PK
    varchar idempotency_key PK
    char event_id
    varchar topic
  }
```

`idempotency_keys` and `processed_events` stand alone. The first stores the answer
to an HTTP call that carried an `Idempotency-Key` header. The second records which
Kafka message a consumer group has already handled. `reservation_status_history`
is tied to its reservation by `reservation_id`.

### Constraints that carry a rule

- `PRIMARY KEY (property_id, night)` on `reservation_nights`: a night can belong to
  only one reservation. This is the double-booking guard (13.1).
- `ON DELETE CASCADE` on `fk_nights_res`: removing a reservation frees its nights.
- `UNIQUE (email)` on `guests` and `hosts`: one account per email.
- `CHECK (check_out > check_in)` on `reservations`, and `CHECK (end_date > start_date)`
  on `availability_blocks`: no empty or backwards stays.
- `CHECK (capacity BETWEEN 1 AND 16)` and `CHECK (nightly_price BETWEEN 10 AND 5000)`
  on `properties`: the database refuses bad listings, not only the API.
- `availability_version` on `properties`: an optimistic lock. An availability update
  that carries an old version gets a 409 (13.3).
- `version` on `guests`, `hosts`, `properties` and `reservations`: optimistic locking
  for profile and listing updates.
- `ON DELETE CASCADE` on `fk_photo_property`: a listing's photos go with it. The photo upload is checked by its first bytes (JPEG, PNG or WebP only, never SVG), at most 650 KB and ten per listing, and positions stay 0, 1, 2 with no gaps (0 is the cover), all inside a transaction that holds the listing row locked.
- `ON DELETE CASCADE` on `fk_change_reservation`: a stay's date change requests go with it. A request is decided once: only a `PENDING` one can change status, and the stay's nights move in the same transaction as the acceptance.
- `PRIMARY KEY (token_hash)` on `password_resets`: only a hash of the reset token is stored, the link works once (`used_at`) and for 30 minutes (`expires_at`).
- `PRIMARY KEY (host_id, guest_id)` on `host_blocked_guests`: one block per host and guest. Blocking someone twice changes nothing.
- `PRIMARY KEY (consumer_group, idempotency_key)` on `processed_events`: a consumer
  group handles each message once.

### Indexes

- `guests`: `uq_guests_email` (email) for login and sign-up, and `ix_guests_location`
  (location) for searching guests.
- `hosts`: `uq_hosts_email` (email) for login and sign-up.
- `properties`: `ix_properties_host` (host_id) for a host's own listings,
  `ix_properties_search` (status, city, nightly_price) for search by city and price,
  and `ix_properties_rating` (status, rating) for search by rating. The search index
  is the one used in the 13.8 and section 9 indexing tests.
- `availability_blocks`: `ix_avail_property_dates` (property_id, start_date,
  end_date) for overlap checks between blocks and stays.
- `reservations`: `ix_res_property_status` (property_id, status, check_in) for a
  property's requests and the duplicate check, `ix_res_guest` (guest_id, check_in)
  for a guest's trips, and `ix_res_host_status` (host_id, status) for a host's
  request list.
- `reservation_nights`: `ix_nights_res` (reservation_id) for freeing the nights of
  one reservation.
- `reservation_status_history`: `ix_hist_res` (reservation_id, at) for rebuilding
  one reservation in order.
- `property_photos`: `ix_photos_property` (property_id, position) for a listing's photos in order and for the cover (position 0).
- `reservation_changes`: `ix_change_reservation` (reservation_id, status, created_at) for a stay's requests and the open one.
- `password_resets`: `ix_reset_account` (account_type, account_id, created_at) for limiting how often one account can ask.
- `host_blocked_guests`: `ix_blocked_guest` (guest_id), for looking up the hosts who blocked one guest.
- `idempotency_keys`: `ix_idem_created` (created_at) for removing keys older than 24
  hours.

### Sample rows

Taken from the running database. The password hash is left out.

```text
guests
  guest_id gst_0001, Ana Rivera, ana@example.com, San Jose, CA
  saved_properties_count 0, booking_count 11

hosts
  host_id hst_0001, Maya Chen, verification_status verified
  response_rate 0.950, response_time 45, access_level superhost

properties
  property_id prp_0001, host_id hst_0001, Downtown loft with parking
  apartment in San Jose, sleeps 3, 1 bedroom, 1.0 bathroom
  nightly_price 189.00, cleaning_fee 40.00, status active
  rating 4.70 from 58 reviews
  amenities ["wifi", "kitchen", "parking", "ac"]

reservations
  reservation_id res_2a5d66e5928f4b55abb10f1e58361511
  prp_0001, gst_0001, 2027-06-03 to 2027-06-05, 2 guests
  total_price 509.96, status REQUESTED

reservations.price_breakdown
  {"nights": 2, "currency": "USD", "subtotal": 378, "cleaning_fee": 40,
   "service_fee": 41.8, "taxes": 50.16, "nightly_price": 189, "total": 509.96}

reservation_nights
  prp_0001, 2027-06-03, res_2a5d66e5928f4b55abb10f1e58361511
  prp_0001, 2027-06-04, res_2a5d66e5928f4b55abb10f1e58361511

reservation_status_history
  from NULL to REQUESTED, actor svc:booking-worker, reason NULL

processed_events
  booking-worker-cg, 00214f9e-fd0b-485b-8f66-7f804349393c, booking.requested
```

## MongoDB

### Collections

```mermaid
flowchart LR
  subgraph messaging["Messaging service"]
    threads["threads<br/>one per guest, host, property"]
    messages["messages"]
  end
  subgraph review["Review service"]
    reviews["reviews"]
    guestreviews["guest_reviews<br/>what hosts wrote about guests"]
  end
  subgraph notify["Notification gateway"]
    notifications["notifications<br/>the inbox, one per person per event"]
    prefs["notification_preferences"]
  end
  subgraph analytics["Analytics service"]
    events["events<br/>every Kafka event"]
    traces["traces<br/>one step per consumed event"]
    rejected["rejected_envelopes"]
  end
  subgraph property["Property service"]
    psearch["property_search<br/>search copy of MySQL listings"]
  end
  subgraph aisvc["AI service"]
    tasks["ai_tasks<br/>plan, status, result, approval"]
    debate["debate_messages<br/>every round message"]
    feedback["feedback"]
    versions["agent_versions"]
  end

  threads -->|"thread_id"| messages
  tasks -->|"trace_id"| debate
  tasks -->|"trace_id"| feedback
  events -.->|"same trace_id"| traces
```

The lines are references by id, not joins. Mongo does not enforce them. A trace id is
what ties an event, its trace steps, its debate messages and its feedback together.

`threads`, `messages`, `reviews`, `guest_reviews`, `notifications`, `notification_preferences`, `events`, `traces`, `ai_tasks`, `debate_messages`,
`feedback` and `agent_versions` are created by the init script. `notifications` and `notification_preferences` (and their indexes) are created by the notification gateway, and `guest_reviews` by the review service, the first time they run, so older databases pick them up without a reset. The user service also writes the simulated reset emails to `outbox_emails`. `property_search` and
`rejected_envelopes` are created by the service code the first time it needs them.

### Indexes

- `threads`: `{guest_id, host_id, property_id}` unique, so there is one thread per
  guest, host and listing. `{participants, last_message.timestamp: -1}` gives a
  user's inbox, newest first.
- `messages`: `{thread_id, timestamp: -1}` for one thread's history, and
  `{client_message_id}` unique and sparse to refuse a duplicate send.
- `reviews`: `{reservation_id}` unique, one review per stay. `{review_id}` unique to
  fetch one review. `{property_id, created_datetime: -1}` for a listing's reviews,
  and `{host_id}` for a host's rating trend.
- `events`: `{event_id}` unique, so a redelivered event is stored once. Also
  `{event_type, timestamp: -1}`, `{trace_id}` and `{timestamp: -1}` for the
  dashboards and the trace view.
- `traces`: `{trace_id, timestamp}` for one journey in order, and
  `{service, timestamp: -1}` and `{timestamp: -1}` for the platform dashboard.
- `ai_tasks`: `{task_id}` unique, `{trace_id}` unique, and `{status, updated_at: -1}`
  to find open tasks.
- `debate_messages`: `{trace_id, round, agent}` to read a whole debate in order, and
  `{event_id}` unique so a redelivered message is stored once.
- `feedback`: `{trace_id}` for the feedback on one recommendation.
- `agent_versions`: `{version_id}` unique, for the versioned agent changes.
- `guest_reviews`: `{reservation_id}` unique (one review of a guest per stay), `{review_id}` unique, and `{guest_id, created_datetime: -1}` for a guest's reputation.
- `notification_preferences`: `{user_id}` unique, one document per person who changed a choice.
- `notifications`: `{user_id, event_id}` unique, so an event that arrives twice makes
  one notification per person. `{user_id, created_at: -1}` gives a person's inbox,
  newest first, and `{user_id, read_at}` counts what is unread.

### Sample documents

`threads` (from the running database, reservation list shortened)

```json
{
  "guest_id": "gst_0001",
  "host_id": "hst_0001",
  "property_id": "prp_0001",
  "participants": ["gst_0001", "hst_0001"],
  "reservation_ids": ["res_cfda8e42ac1a42c38c84ed0204551d20", "res_93ea1125a43344b898173d3e5ec3c637"],
  "last_message": {
    "message_id": "msg_4daa8b8a3be447b088e12dc7bd9bef71",
    "sender_id": "gst_0001",
    "preview": "Cross-slice check stay",
    "timestamp": "2026-11-25T19:49:48.720Z"
  },
  "created_at": "2026-11-25T01:50:48.875Z"
}
```

`messages` (shape from `services/messaging-service/src/models/messages.js`)

```json
{
  "_id": "msg_4daa8b8a3be447b088e12dc7bd9bef71",
  "thread_id": "thr_...",
  "sender_id": "gst_0001",
  "receiver_id": "hst_0001",
  "message_text": "Is early check-in possible?",
  "timestamp": "2026-11-25T19:49:48.720Z",
  "read_at": null
}
```

`reviews` (shape from `services/review-service/src/routes.js`)

```json
{
  "review_id": "rev_...",
  "reservation_id": "res_...",
  "property_id": "prp_0001",
  "host_id": "hst_0001",
  "guest_id": "gst_0001",
  "rating": 5,
  "review_text": "Quiet, clean and exactly as described.",
  "created_datetime": "2026-12-01T10:00:00.000Z",
  "response_text": null,
  "trace_id": "..."
}
```

`events` (from the running database, trimmed)

```json
{
  "event_id": "3a56febf-55f8-45b3-8fa3-fab7f345f34e",
  "event_type": "booking.requested",
  "trace_id": "3b6a6dc4-3a20-4423-90ad-11d66584c6cb",
  "actor_id": "gst_0001",
  "actor_type": "guest",
  "entity": { "entity_type": "reservation", "entity_id": "res_2a5d66e5928f4b55abb10f1e58361511" },
  "idempotency_key": "2a5d66e5-928f-4b55-abb1-0f1e58361511",
  "kafka": { "topic": "booking.requested", "partition": 4, "offset": "28" },
  "payload": { "property_id": "prp_0001", "check_in": "2027-06-03", "check_out": "2027-06-05", "guest_count": 2 },
  "timestamp": "2026-11-28T17:04:54.274Z"
}
```

`traces` (from the running database)

```json
{
  "trace_id": "799d611e-4131-4b2f-90ce-a896ba900dbf",
  "event_type": "booking.requested",
  "service": "notification-gateway",
  "consumer_group": "notify-cg",
  "step": "handled",
  "status": "ok",
  "latency_ms": 1,
  "attempt": 0,
  "error": null,
  "kafka": { "topic": "booking.requested", "partition": 4, "offset": "0" },
  "timestamp": "2026-11-28T04:16:36.261Z"
}
```

`debate_messages` (shape from `services/ai-service/app/store.py`)

```json
{
  "event_id": "...",
  "trace_id": "...",
  "task_id": "tsk_...",
  "round": 0,
  "agent": "matching",
  "payload": {
    "round": 0,
    "ranked": [{ "property_id": "prp_0042", "score": 0.91, "reasons": ["$189/night, $61 under budget"] }],
    "confidence": 0.8,
    "eligible_count": 37
  },
  "rejected": [],
  "stored_at": "2026-11-28T17:10:00.000Z"
}
```

`notifications` (one per person per event, the text is plain words and never holds a message)

```json
{
  "notification_id": "ntf_6f1d0c2e9b7a4d3f8a1e5c0b2d4f6a81",
  "user_id": "hst_0001",
  "event_id": "9a7c1e52-3b0d-4c8f-a1de-5b2f7c9e0a14",
  "event_type": "review.created",
  "trace_id": "0c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
  "kind": "review",
  "title": "New 5-star review",
  "body": "A guest reviewed one of your listings.",
  "link": "/host/reviews",
  "created_at": "2026-11-29T18:20:11.402Z",
  "read_at": null
}
```

`agent_versions` (the first version, written by the init script)

```json
{
  "version_id": "matcher-v1",
  "parent_version": null,
  "description": "Initial weights",
  "status": "promoted"
}
```

## Spec entities and where they are stored

Section 4 lists the minimum attributes for each entity. This shows where each one lives.

- **Guest:** MySQL `guests`. Every listed attribute is a column. The extra columns
  are `password_hash`, `is_deleted` and `version`.
- **Host:** MySQL `hosts`. Every listed attribute is a column.
- **Property listing:** MySQL `properties`. The address is split into `address_line1`,
  `city`, `state` and `zip`. Availability is the `availability_blocks` table plus
  `availability_version`. We added `pet_friendly`, `lat` and `lng`.
- **Reservation:** MySQL `reservations`, plus `host_id`, `total_price` and `trace_id`.
  The nights are in `reservation_nights`.
- **Message and conversation:** MongoDB `threads` and `messages`. A message has a
  `delivered_at` and a `read_at` field, and the API adds `delivery_status` (sent, delivered or read).
  `delivered_at` is filled when the other person's page fetches the message, `read_at` when they read it.
- **Review:** MongoDB `reviews`. Every listed attribute is a field.
- **Availability block:** MySQL `availability_blocks`. Every listed attribute is a
  column.

## Check it yourself

```bash
# MySQL tables and indexes
docker compose exec mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" airbnb -e "SHOW TABLES; SHOW INDEX FROM reservations"'

# MongoDB collections and indexes
docker compose exec mongo mongosh airbnb --eval "db.getCollectionNames(); db.messages.getIndexes()"
```
