# Cheat sheet: rows 10–12 (real-time, reviews, dashboards) and row 19 (JMeter on AWS)

For Farzaan, presenting on AWS. Command rows run over SSH on the instance:

```bash
ssh -i ~/.ssh/staybook-key.pem ubuntu@54.167.173.36
cd ~/project_airbnb
```

Browser rows use https://54-167-173-36.sslip.io. Every output below was measured on AWS on
5 Dec 2026 unless it says "laptop". The demo logins (the seed password is in the README under
"Seed accounts"):

| Who | Log in as | Select |
|---|---|---|
| Viewer for row 10 | `ana@example.com` | Guest |
| Reviewer for row 11 | `gst_demo_act06@demo.invalid` | Guest |
| Guest dashboard | `gst_demo_act01@demo.invalid` | Guest |
| Host dashboard | `maya.host@example.com` (`hst_0001`) | Host |
| Platform dashboard | `admin@staybook.test`, admin password | Host |

---

## Row 10: 13.4 real-time updates

**Order matters.** Log in as a guest *first*, open the listing *first*, then run the script. The
live connection only opens when you are logged in, and the changes only happen while the script runs.

1. Browser: log in as `ana@example.com`, then open
   https://54-167-173-36.sslip.io/properties/prp_0002?check_in=2027-01-04&check_out=2027-01-06
2. SSH: `WAIT_S=5 npm run demo:realtime`
3. Do not touch the page.

**Point at:** the yellow box in the booking panel, *"Your dates are no longer available. (shown
47 ms after the change)"*, which appeared without a reload. Then the terminal:

```
Step 3: gst_demo_rt1 books, hst_0001 approves; gst_demo_rt2 is watching the listing
  ok    viewer received booking.confirmed for 2027-01-04 to 2027-01-06 without reloading
  ok    the push holds dates and status only: [property_id, check_in, check_out, new_status]
  ok    gst_demo_rt2 books the same dates anyway: API 202, worker REJECTED (DATE_CONFLICT)
Step 4: notification latency, event -> viewer (ms), steady state
  all                n=20  p50 10  p95 13  max 15
  of which gateway -> viewer: p50 0  p95 0  (the rest is Kafka and the gateway's consumer)
All checks passed
```

**If asked:**
- *How does it work?* The booking worker publishes `booking.confirmed` to Kafka; the notification
  gateway consumes it and pushes it over a WebSocket to everyone viewing `property:prp_0002`.
  The page measures from the event's own timestamp to the update on screen.
- *Why 47 ms in the browser but 10 ms in the script?* The script runs on the instance; the
  browser adds the internet round trip from AWS to your laptop.
- *Can a stale page still book?* No. The API accepts the request (202) but the booking worker
  rejects it with DATE_CONFLICT, because nights are claimed in one MySQL transaction.
- *Why don't the dates stay in "Unavailable dates"?* Each round cancels its booking so the
  script can be run again; the cancellation is pushed too.
- *Privacy?* The push holds dates and status only, never who booked.
- Laptop: p50 1 ms, p95 2 ms (everything on one machine).

## Row 11: Reviews

1. Browser: log in as `gst_demo_act06@demo.invalid` → **My trips** → **Past**. Willow Glen cottage,
   Nov 23–25, *Completed*, with "How was your stay?".
2. Note the listing's rating first: **★ 4.50 · 2 reviews**.
3. 5 stars, at least 20 characters of text, **Post review**.
4. Open the listing: **★ 4.67 · 3 reviews**, the new review on top.
5. SSH: `docker compose logs --since 3m property-worker review-service`. Point at the last line:

```
property-worker-1 | {..."msg":"rating recomputed",...,"property_id":"prp_0002","rating":4.67,"review_count":3}
```

**If asked:** the review service stores the review in MongoDB and publishes `review.created`; the
property worker consumes it and recomputes the listing's rating in MySQL and the search
collection. Only the guest of a *completed* stay can review (403 not theirs, 422 not finished).

**After the demo, or after any practice run:** `npm run demo:activity` puts it back (4.50 from 2,
the review stay waiting again) and refreshes the dashboard data. Run it before Monday's demo too.

## Row 12: Dashboards (Deliverable C)

Log out between each one.

- **Guest** (`gst_demo_act01`, Dashboard): 2 bookings, 2 saved, 89% average match score, 1
  recommendation approved.
- **Host** (`maya.host@example.com`, Host, Dashboard): occupancy 16.1%, revenue $3,013.4, average
  price $209, 2 cancellations, revenue trend, funnel, rating trend 4.5.
- **Platform** (`admin@staybook.test`, Host): throughput, latencies, errors, DLQ, events by topic,
  consumer lag, AI agents.

**Trace one journey:** in "Trace a journey", paste a trace id and press **Show trace**. Use one
printed by `npm run smoke` or `npm run demo:booking`. Measured on AWS:

| At | Service | Event | Step |
|---|---|---|---|
| +0 ms | booking-service | booking.requested | published (8 ms) |
| +12 ms | notification-gateway | booking.requested | handled |
| +14 ms | messaging-worker | booking.requested | handled |
| +31 ms | booking-worker | booking.requested | handled (20 ms) |

**Say:** one Kafka event, consumed independently by three consumer groups, all carrying the same
`trace_id`, end to end in 31 ms.

**Numbers that look odd, and why:**

| On screen | Why |
|---|---|
| Host funnel: Requested 29, "362.5% of previous" | The demo scripts make booking requests without viewing or saving first; each step counts events on its own, it does not follow one cohort |
| Host: median response time 0 min | The demo host's replies are sent by a script, instantly |
| Platform: `property.searched` ~137K | Almost all from the JMeter search runs (each search publishes an event) |
| Platform: average booking latency ~580 s | First to last step of a trace, so it includes the wait for host approval and the JMeter backlogs. The API itself answers in ~25 ms |
| Platform: 147 dead-letter, 24 errors | Deliberate: the rejected-messages and recovery experiments |
| Platform: consumer lag 73–915 on `smoke-ai-*` | Leftover one-off groups from `npm run smoke:ai`; they stopped consuming. The real groups (`booking-worker-cg`, `analytics-cg`, `notify-cg`, `messaging-cg`, the agents) are all **0** |

---

## Row 19: JMeter on AWS (Deliverable D)

**Where things are:**
- Test plans: `tests/load/search.jmx`, `booking.jmx`, `ai.jmx`
- Scripts that run them: `tests/load/run-*.sh` (JMeter in CLI mode on the instance, against the
  gateway on `localhost:8080`)
- Results: `tests/load/results/aws/*-summary.csv` and `*-run-info.txt`
- Charts: `docs/performance/aws/*.svg`
- Write-up: `docs/performance-aws.md`

**What to show:** open `docs/performance-aws.md` on GitHub (the charts render), then on the
instance `cat tests/load/results/aws/search-summary.csv` and
`cat tests/load/results/aws/search-run-info.txt` (machine, JMeter 5.6.3, dataset of 10,003
listings). Optionally the EC2 Monitoring tab: CPU at the time of the runs.

**Setup to mention:** JMeter ran *on the EC2 instance* against its own gateway (`localhost:8080` in the files means the gateway on the instance, not a laptop); the run-info files show `Linux 7.0.0-1018-aws`. EC2 t3.xlarge, 4 vCPU, 16 GB. JMeter, the scripts and all 24 containers share
the 4 vCPUs. CPU credits set to Unlimited for the runs; gateway rate limit raised for the runs only.

### The results

| Experiment | AWS | Why | Laptop |
|---|---|---|---|
| Search throughput (MySQL, no cache) | ~100 req/s from 10 users, 0% errors; p95 32 ms (1 user) to 1,158 ms (100 users) | CPU-bound: MySQL ~142% and all containers ~350% of 400%. After 10 users, more users only add queueing | ~1,150 req/s |
| Without the indexes | −22% (1 user) to −30% (100 users) | Full scans cost MySQL CPU, which is the scarce resource here. Keep both indexes | −35% to −5% |
| Redis cache | 3.3× end to end (104 → 345 req/s at 100 users); p95 1,158 → 423 ms | Takes MySQL out of the path; MySQL drops to 0.5% CPU | no gain end to end |
| Booking end to end | 0 lost at 10, 50 and 137 req/s | The API stays fast (202) while the worker catches up from Kafka | 0 lost |
| Kafka scaling | 1 → 3 workers: 74 → 158 bookings/s (2.1×) | 6 partitions spread over the workers, 2 each | 1.8× |
| Consumer groups | booking worker 90/s alone, 84/s with two more groups | Groups don't take events from each other; on 4 vCPUs they compete for CPU | 573 → 565/s |
| Recovery | worker killed and MySQL stopped: 0 lost, 0 duplicated, state consistent | Kafka redelivers; `processed_events` skips the duplicate | same |
| Rejected messages | 20 bad → 80 DLQ records (20 per group × 4 groups), 0 valid lost | Each consumer group validates on its own | same |
| AI debate (rule-based, 3 at once) | verdict p50 503 ms, p95 913 ms, 30/30 finished | Slower CPU; still far inside the 20 s deadline | p50 87 ms |

Slide 5 (AI throughput with a local LLM) was measured **on a laptop**, and so was 13.8's 79 vs
47 req/s. Say so if they come up.

### Likely questions

- *Why is AWS ~11× slower than the laptop?* 4 shared vCPUs running 24 containers plus JMeter,
  against 14 much faster cores. The comparisons between configurations on the same machine are
  what matter, and they hold.
- *What is the bottleneck?* CPU. Search: MySQL's CPU. Bookings: the single booking worker at about
  75–90/s. Above that bookings queue in Kafka safely, and 3 workers give 2.1×.
- *Why did the cache help on AWS but not on the laptop?* On the laptop the gateway was the ceiling
  and MySQL was already fast; on AWS MySQL is the slow part, so removing it shows end to end.
- *Did you lose data under load?* No. Every accepted booking was written exactly once, at every
  rate, including during the crash and MySQL outage tests.
- *Why only 137/s when you asked for 200/s?* 50 JMeter threads with the API at ~350 ms under that
  load can only send about 140/s.
- *Recovery time?* Quote "0 lost, 0 duplicated". The 136 s on record includes a ~2 min restart
  delay in the test script, so it is not a measure of Kafka's rebalance (performance-aws.md §6).
- *Next step for better numbers?* A bigger instance (t3.2xlarge) or JMeter on a second machine.

### Running JMeter live (only if the TA asks, ~2 minutes)

One person at a time. The gateway's normal limit is 100 requests per minute per user, so without
step 1 the run only measures 429s:

```bash
docker compose -f docker-compose.yml -f tests/load/docker-compose.loadtest.yml up -d gateway
NAME=search-live LEVELS="10" DURATION=20 bash tests/load/run-search.sh
docker compose up -d gateway          # put the normal limit back: do not skip this
rm tests/load/results/search-live*   # remove the test files again
```

Expect about 90–100 req/s at 10 users with 0% errors.
