# Features: mandatory, extensions and proposals

Answers spec 13.13 ("a statement identifying which features are mandatory and which are
extensions for the team's size") and 13.14 (three original feature proposals). Each owner:
check your rows and correct the status if it is wrong. Commands are in
[demo-run-sheet.md](demo-run-sheet.md).

## Mandatory and extension features (13.13)

We are a team of five. The five features in the 13.14 core set are mandatory for every team.
Because there are five of us, each person also took one more feature as their slice's
mandatory feature (see [TEAM.md](../TEAM.md)). The remaining 13.x features are extensions.

| Feature | Class | Owner | Status | Evidence (command or test) | Design, rejected alternative, trade-off |
| --- | --- | --- | --- | --- | --- |
| 13.1 Concurrent double-booking prevention | Core (mandatory) | Prajeet | Done | `npm run demo:booking`; `test:db` booking tests | [slice3](slice3-bookings.md) |
| 13.2 Kafka failure and recovery | Core (mandatory) | Prajeet | Done | `npm run demo:recovery`; transitions tests | [slice3](slice3-bookings.md) |
| 13.9 Redis cache invalidation | Core (mandatory) | Sharan | Done | `npm run demo:cache`; property `test:db` | [slice2](slice2-properties-search.md) |
| 13.10 Agent timeout and partial result | Core (mandatory) | Kavan | Done | `npm run smoke:ai -- --timeout`; `python -m bench.demo faults`; AI tests | [slice5](slice5-ai-agents.md) |
| 13.11 Three concurrent debates, trace isolation | Core (mandatory) | Kavan | Done | `npm run smoke:ai` ("Three debates at once"); `python -m bench.demo concurrent`; AI tests | [slice5](slice5-ai-agents.md) |
| 13.3 Dynamic availability conflict resolution | Team-assigned | Sharan | Done | property `test:db` ("13.3: concurrent blocks") | [slice2](slice2-properties-search.md) |
| 13.4 Real-time collaborative booking state | Team-assigned | Timothy | Done | `npm run demo:realtime` | [slice4](slice4-reviews-analytics-realtime.md) |
| 13.8 Search strategy trade-off | Team-assigned | Sharan | Done | `npm run bench:search`; results in the slice 2 note | [slice2](slice2-properties-search.md) |
| 13.12 Live instructor change request | Team-assigned | Farzaan | Partial: rehearsal procedure ready (change, test, rebuild one service, revert); not yet rehearsed on one of the spec's examples | live during the demo; rehearsal steps in the runbook | [slice1 runbook](slice1-change-request-runbook.md) |
| 13.5 AI recommendation disagreement | Extension | Kavan | Built: disagreement measure, challenges, votes and dissent stored | `npm run smoke:ai`; AI tests | [slice5](slice5-ai-agents.md) |
| 13.6 Explainable recommendation comparison | Extension | Kavan | Done: matcher-v1 vs matcher-v2 (less weight on price) on the same 50 requests, precision@3 0.815 to 0.822; matcher-v3 from approval feedback evaluated and not promoted | `python -m bench.compare eval_det_1 eval_det_2` (bench/reports/matcher-v1_vs_v2.md, feedback_eval_det_1.md) | [slice5 §3](slice5-ai-agents.md) |
| 13.7 Human-designed fairness test | Extension | Kavan | Done: new-listing exposure, popularity twins and cheapest-only checks over 27 requests; known limitation: new listings still under-shown in the final top 3 (0.55) | `python -m bench.fairness --run eval_det_1` (bench/reports/fairness_eval_det_1.md); `test_fairness_*` in tests/test_scoring.py | [slice5 §6](slice5-ai-agents.md) |

## Three proposed extensions (13.14)

Draft for the team to edit and agree on. Each builds on events and services we already have.

### 1. Price and availability watch on saved listings

- **Purpose:** a guest who saved a listing hears about it when it becomes cheaper or when dates they wanted free up after a cancellation.
- **User benefit:** no need to keep checking; good dates freed by cancellations get rebooked instead of going unused.
- **Services and technology:** a small watch service that consumes `property.updated` (price changes) and `booking.cancelled` (freed nights); watches stored in MongoDB per guest; pushes through the notification gateway's `user:<id>` channel; Redis to avoid sending the same alert twice.
- **Challenges:** a popular listing can have many watchers (fan-out); alerts must be deduplicated and rate-limited; a freed night may be rebooked before the guest reacts, so the alert must say it is not a hold.
- **Why feasible:** the events, the consumer pattern, the per-user WebSocket channel and saved properties already exist; it is one consumer, one collection and one client panel.

### 2. Group bookings with a shared hold

- **Purpose:** friends book one stay together; the nights are held while each person accepts their share, and the booking is confirmed only when everyone has.
- **User benefit:** no single person pays for everyone and chases the others; the group cannot lose the place while deciding.
- **Services and technology:** the booking service gains a `HELD` state with an expiry, run by the scheduler that already expires requests; a group record in MySQL with one row per member; events such as `booking.group_invited` and `booking.group_accepted`; the messaging service opens one group conversation.
- **Challenges:** a hold must block other guests but expire reliably; one member declining or timing out must release every night (a saga with a compensating step); idempotency for each member's accept.
- **Why feasible:** night claiming, expiry, status history and idempotency keys are already built; the new parts are one state, one table and the accept/decline endpoints.

### 3. External calendar sync for hosts

- **Purpose:** hosts who also list elsewhere import those calendars, so a stay booked on another site blocks the same nights here automatically.
- **User benefit:** hosts avoid double bookings across platforms; guests stop seeing dates that are not really free.
- **Services and technology:** a sync worker that polls each host's iCal feed on a schedule and writes `availability_blocks` with `source = 'sync'` (the column already allows it), through the same versioned availability update as a manual block, so cache invalidation and `availability.changed` happen for free.
- **Challenges:** a synced block can collide with a booking already confirmed here (alert the host instead of overwriting); feeds can be slow or broken (timeouts, retries, last-good copy); time zones and all-day events.
- **Why feasible:** the availability table, version checks, conflict detection (13.3) and invalidation (13.9) already exist; the new part is the poller and a settings field for the feed URL.
