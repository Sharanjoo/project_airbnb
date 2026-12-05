# Performance on AWS (Deliverable D)

The same experiments as [performance-report.md](performance-report.md), run on the AWS
deployment on 2026-12-05 with the scripts in `tests/load/`. **Every number in the tables
below is from AWS unless the column says "laptop".** The laptop numbers are copied from
performance-report.md (Apple M4 Pro, 2026-11-25 to 11-28) for comparison only.

Raw results: `tests/load/results/aws/` (one `*-summary.csv` and `*-run-info.txt` per experiment).

## Charts

Drawn from the committed result files with `node tests/load/make-charts.js aws` (the same
script as the laptop charts, reading `tests/load/results/aws/`). Every table value below was
checked against those files.

![Search throughput on AWS](performance/aws/search-throughput.svg)
![Search latency on AWS](performance/aws/search-latency.svg)
![Search p95 with and without the indexes on AWS](performance/aws/search-index-p95.svg)
![Booking latency on AWS](performance/aws/booking-latency.svg)
![Kafka consumer scaling on AWS](performance/aws/kafka-scaling.svg)
![Consumer groups on AWS](performance/aws/consumer-groups.svg)
![AI debate timings on AWS](performance/aws/ai-debate.svg)

Not charted on AWS: the cache probe at the property service and the slide 5 AI throughput
runs, which were only measured on the laptop (see §3).

## Test setup

| | |
|---|---|
| Machine | AWS EC2 t3.xlarge, 4 vCPU, 16 GB, us-east-1, JMeter on the same instance |
| CPU | Intel Xeon Platinum 8259CL, 2.5 GHz, 2 cores × 2 threads; CPU credits set to Unlimited for the runs, so the CPU was not throttled |
| OS and tools | Ubuntu 24.04, Docker 29.10.1, JMeter 5.6.3 (CLI mode), Node 22.23.5 |
| Dataset | 10,003 active properties (MySQL and MongoDB), seed guests and hosts |
| Entry point | API gateway on `localhost:8080` on the instance, rate limit raised for the runs only (`tests/load/docker-compose.loadtest.yml`) |
| Kafka | `booking.requested` has 6 partitions, consumer group `booking-worker-cg` |

The `machine:` line in the `*-run-info.txt` files says "x86_64, cores, 0 GB RAM": the
scripts read the core count and memory the macOS way, so on Linux those fields are empty.
The values above are the real ones.

**Caveat:** JMeter, the scripts and all 24 containers share 4 vCPUs. During the search run
the containers alone used about 350% of the 400% CPU (one `docker stats` snapshot), with
JMeter on top. These are figures for this instance, not for a production cluster, and the
laptop has 14 much faster cores, so the AWS numbers are expected to be lower. As in the
laptop report, the comparisons between configurations on the same machine are what matter.

## Summary

| Experiment | AWS | Laptop |
|---|---|---|
| 1. Search throughput (MySQL, no cache) | ~100 req/s plateau from 10 users, 0% errors; p95 32 ms (1 user) to 1,158 ms (100 users) | ~1,150 req/s, p95 6 to 86 ms |
| 5a. Without indexes | −22% (1 user) to −30% (100 users) throughput | −35% to −5% |
| 5b. Redis cache | 3.3× throughput end to end (104 → 345 req/s at 100 users) | no gain end to end (gateway ceiling) |
| 2. Booking end to end | 0 lost at every rate; the worker keeps up at 10/s, falls behind at 50/s and well behind at 137/s | 0 lost, pipeline p95 under 15 ms at 200/s |
| 4. Kafka scaling | 1 → 3 workers: 74 → 158 bookings/s (2.1×) | 613 → 1,113 (1.8×) |
| Consumer groups | Booking worker 90/s alone, 84/s with two more groups | 573 → 565/s |
| 6. Recovery | Crash and MySQL outage: 0 lost, 0 duplicated; consistent | same |
| Rejected messages | 20 bad messages → 80 DLQ records (20 per group), 0 valid bookings lost | same |
| 3. AI debate (rule-based, 3 at once) | verdict p50 503 ms, p95 913 ms, 30/30 | p50 87 ms, p95 102 ms |
| 13.4 Real-time push (event → viewer) | p50 10–12 ms, p95 13–21 ms (2 runs, 20 pushes each); 47 ms on the listing page in a browser over the internet | p50 1 ms, p95 2 ms |

## 1. Property search throughput and latency

JMeter, 50 query shapes, 60 s per level, MySQL strategy, `X-Cache-Mode: bypass`.

| Users | Requests | Throughput (req/s) | p50 | p95 | p99 (ms) | Errors | Laptop req/s | Laptop p95 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 2,773 | 46.5 | 21 | 32 | 38 | 0% | 240.5 | 6 |
| 10 | 5,656 | 94.5 | 96 | 191 | 244 | 0% | 1,143.2 | 12 |
| 25 | 5,942 | 99.2 | 237 | 361 | 443 | 0% | 1,169.4 | 25 |
| 50 | 6,129 | 102.1 | 461 | 638 | 743 | 0% | 1,146.8 | 45 |
| 100 | 6,283 | 104.3 | 922 | 1,158 | 1,253 | 0% | 1,126.5 | 86 |

- Same shape as on the laptop: throughput stops rising at about 10 users and after that
  latency grows in line with the number of users (queueing, not errors: 0% at every level).
- The plateau is about 11× lower than on the laptop (104 against ~1,150 req/s). A single
  query is also slower: p50 21 ms at 1 user against 4 ms.
- Bottleneck: CPU. In the snapshot MySQL used 142% CPU, and the containers together about
  350% of 400%. MongoDB (78%) and the analytics worker (30%) were busy too, because every
  search publishes a `property.searched` event that the analytics worker stores in MongoDB
  (`SEARCH_EVENTS=off` turns it off). That change was made on 2026-11-25, the day of the
  laptop run, so we cannot tell whether the laptop numbers included it.
- For the live demo this is far more than needed: one search answers in about 20 ms on
  the instance (plus the network to the browser).

## 5a. Search without the indexes

`run-indexing.sh` dropped `ix_properties_search` and `ix_properties_rating`, ran the same
test and restored both (checked afterwards with `SHOW INDEX`).

| Users | With indexes (req/s) | Without (req/s) | Change | p50 / p95 / p99 without (ms) | Errors | Laptop change |
|---:|---:|---:|---:|---|---:|---:|
| 1 | 46.5 | 36.1 | −22% | 27 / 37 / 45 | 0% | −35% |
| 10 | 94.5 | 70.5 | −25% | 132 / 224 / 272 | 0% | −12% |
| 25 | 99.2 | 72.5 | −27% | 328 / 451 / 527 | 0% | −5% |
| 50 | 102.1 | 71.4 | −30% | 665 / 869 / 1,082 | 0% | −7% |
| 100 | 104.3 | 72.8 | −30% | 1,324 / 1,613 / 1,710 | 0% | −7% |

- On AWS the indexes matter more under load than on the laptop (−30% against −7% at 100
  users). Here MySQL is short of CPU, so every row a full scan reads costs throughput; on
  the laptop the scan was cheap enough to hide behind the queue.
- At 1 user the gap is smaller than on the laptop (−22% against −35%), because more of each
  request's time is spent outside MySQL on this slower CPU.
- Conclusion is the same as in the main report, and stronger: keep both indexes.

## 5b. Search with the Redis cache

Same test with `CACHE_MODE=default` (cache-aside, 60 s TTL).

| Users | No cache (req/s) | Cache (req/s) | Gain | p50 / p95 / p99 cache (ms) | Errors | Laptop cache (req/s) |
|---:|---:|---:|---:|---|---:|---:|
| 1 | 46.5 | 157.0 | 3.4× | 6 / 9 / 13 | 0% | 778.0 |
| 10 | 94.5 | 332.4 | 3.5× | 27 / 43 / 60 | 0% | 954.0 |
| 25 | 99.2 | 340.7 | 3.4× | 65 / 111 / 153 | 0% | 613.4 |
| 50 | 102.1 | 345.3 | 3.4× | 128 / 224 / 285 | 0% | 800.1 |
| 100 | 104.3 | 344.5 | 3.3× | 260 / 423 / 507 | 0% | 615.3 |

- Unlike on the laptop, the cache raises throughput end to end on AWS: about 3.4× at every
  level, and p95 at 100 users drops from 1,158 to 423 ms. Here MySQL is the slow part, so
  removing it from the path shows through the gateway.
- With the cache, MySQL used 0.5% CPU in the snapshot; the property service (71%), the
  gateway (65%) and MongoDB (65%, the search events) were the busiest. The next limit is
  the Node processes and the per-search event, not the database.
- The cached runs were steady (345 req/s from 10 to 100 users, p99 507 ms at 100 users),
  without the 1.3 s p99 spike the laptop saw.

## 2. Booking end to end

JMeter books at a fixed target rate for 60 s each, 50 threads; `booking-e2e.js` matches
every accepted request to its reservation. API = time to `202 PENDING`; pipeline = event
timestamp to the reservation row in MySQL.

| Target | Sent (req/s) | Requests | Accepted | Not 202 | Error rate | Written | Lost | API p50 / p95 / p99 (ms) | Pipeline p50 / p95 / p99 (ms) | Backlog gone after last request |
|---:|---:|---:|---:|---:|---:|---:|---:|---|---|---:|
| 10/s | 10.8 | 634 | 634 | 0 | 0% | 634 | 0 | 25 / 109 / 270 | 15 / 104 / 185 | 0.1 s |
| 50/s | 50.7 | 2,975 | 2,974 | 1 | 0.03% | 2,974 | 0 | 30 / 79 / 228 | 76 / 2,471 / 3,177 | 0.1 s |
| 200/s | 137.1 | 8,049 | 8,041 | 8 | 0.1% | 8,041 | 0 | 347 / 491 / 557 | 51,821 / 79,636 / 87,349 | 70.7 s |

Laptop, same test: API p95 14 / 6 / 8 ms and pipeline p95 9 / 5 / 13 ms at 10 / 50 / 200 per second.

- Nothing was lost at any rate: every accepted booking was written exactly once.
- JMeter could not reach 200/s on this instance: it sent 137/s. With 50 threads and the API
  answering in about 350 ms under that load, 50 threads can only send about 140/s.
- The booking worker is the bottleneck at about 75–90 bookings/s (experiment 4). At 10/s
  it keeps up (pipeline p95 104 ms); at 50/s it is close to its limit (p95 2.5 s); at 137/s
  a backlog builds in Kafka and the last booking was written 71 s after the last request.
  The API stays fast and accepts every request meanwhile, which is the point of the
  asynchronous design.
- The "not 202" answers were not broken down in this run; on the laptop they were `409`
  answers for the same guest, property and dates sent twice by the random test data.

## 4. Kafka consumer scaling

`run-kafka-scaling.sh` stops the worker, queues a backlog, then starts 1 or 3 workers.

| Workers | Bookings queued | Written | Drain time (s) | Bookings/s | Best second | Laptop bookings/s |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 3,595 | 3,595 | 48.3 | 74 | 85 | 613 |
| 3 | 4,212 | 4,212 | 26.7 | 158 | 208 | 1,113 |

- Three workers drain 2.1× faster (1.8× on the laptop): the 6 partitions spread over the
  workers and each gets 2.
- The backlog is smaller than on the laptop (about 3,600–4,200 instead of 15,000) because
  JMeter on this instance sent about 120–140 bookings/s instead of 500/s. Error rate: every
  queued booking was written (0 missing).
- A single worker at 74/s is about 8× slower than on the laptop. In the snapshot MongoDB
  (69%, trace steps and analytics), the booking API (56%) and the gateway (51%) used more
  CPU than MySQL (34%): the worker competes with the rest of the stack for 4 vCPUs.
- For the demo one worker is plenty (a demo makes a handful of bookings a minute).

### Consumer groups

| Run | Group | Events handled | Drain time (s) | Events/s | Laptop events/s |
|---|---|---:|---:|---:|---:|
| A. one group | booking-worker-cg | 2,503 of 2,503 | 27.8 | 90 | 573 |
| B. three groups | booking-worker-cg | 2,676 of 2,676 | 32.0 | 84 | 565 |
| B. three groups | messaging-cg | 2,676 of 2,676 | 10.0 | 268 | 2,055 |
| B. three groups | analytics-cg | 2,676 of 2,676 | 9.1 | 294 | 2,176 |

- Every group handled every event and the booking group ended with lag 0 (0% loss).
- With two more groups reading the same backlog the booking worker went from 90 to 84/s
  (−7%, against −1.4% on the laptop): the groups do not take events from each other, but on
  4 vCPUs they do compete for CPU.
- The messaging and analytics groups are about 3× faster than the booking group, as on the
  laptop (one MongoDB write each against a MySQL transaction that claims nights).

## 6. Failure recovery

| Failure | Bookings | Reservations | Lost | Duplicated | Nights wrong | Finished after | Laptop |
|---|---:|---:|---:|---:|---:|---:|---|
| A. Worker killed (SIGKILL) after 993 rows, restarted | 2,732 | 2,732 | 0 | 0 | 0 | 136.2 s after the restart (upper bound, see below) | 0 lost, 48.6 s |
| B. MySQL stopped for 8 s after 956+ rows | 2,868 (2 to the DLQ) | 2,866 | 0 | 0 | 0 | 21.8 s after MySQL came back | 0 lost, 11.7 s, 6 to the DLQ |

- Both end states were exactly consistent: one reservation, one history row and one
  `processed_events` row per booking, booked nights matching.
- A: one event was delivered again after the restart and skipped as a duplicate; 0 went to
  the DLQ. The first draft put the 136 s down to Kafka handing the killed worker's
  partitions to the new one. **Correction (2026-12-05):** the 136 s includes the time `docker compose start booking-worker` takes, and that command first re-runs
  `kafka-init` (59 topics), which takes about two minutes on this instance. It was found while fixing
  `npm run demo:recovery`, where the same cause took a full run from 968 s to 91 s. So 136 s is an
  upper bound that this wait dominates, not a measure of Kafka's rebalance; the bookings themselves
  (about 1,700 at ~75/s) take about 23 s. Experiment 6A should be rerun with the restart changed to
  `docker compose up -d --no-deps booking-worker` before the recovery time is quoted. The Kafka scaling
  and consumer-group scripts use the same restart command and were not re-checked for this effect.
  **Decision for the demo (2026-12-05):** 6A was not rerun, to keep the instance unchanged before the
  demo. The slides quote the result that does not depend on the restart (0 lost, 0 duplicated, state
  consistent) and not the 136 s.
- B: the worker retried 8 times (delays 290–993 ms); 2 bookings used up their retries and
  went to `booking.requested.dlq`, as designed (laptop: 6). They are accepted but need a
  replay from the DLQ (see performance-report.md §6).

## Rejected messages (spec §6.2)

`run-rejections.sh`: booking load for 30 s plus 10 malformed messages and 10 invalid
envelopes published straight to `booking.requested`.

| | AWS | Laptop |
|---|---|---|
| Valid bookings | 3,672 accepted, 3,672 written, 0 missing (127 req/s sent of 200 asked) | 5,988 accepted and written, 0 missing |
| API p50 / p95 / p99 | 363 / 507 / 604 ms | 5 / 9 / 12 ms |
| Pipeline p50 / p95 | 25.9 / 36.3 s (worker backlog) | 4 / 16 ms |
| Bad messages injected | 20 | 20 |
| Dead-letter records | 80 (40 malformed, 40 invalid envelope); 20 per group in all 4 groups | 80, the same split |
| Trace steps recorded as rejected | 63 | 60 |

- Validation works under load on AWS exactly as on the laptop: each bad message was
  rejected once by each of the four consumer groups and no valid booking was lost.
- The pipeline times are a backlog, not a validation cost: as in experiment 2 the worker
  writes about 75–90 bookings/s and the load was 127/s.
- 63 rejected trace steps against 60 on the laptop; not investigated.

## 3. AI debate timings

`booking-setup.js --guests 100`, then `ai-timings.js --tasks 30 --concurrency 3 --label det-c3`
(rule-based parser, through the gateway, WebSocket stream).

| Debates at once | Finished | Parse p50 / p95 | First agent p50 / p95 | First challenge p50 / p95 | Verdict p50 / p95 (ms) | WebSocket delivery p50 / p95 (ms) |
|---:|---:|---|---|---|---|---|
| 3 (AWS) | 30/30 | 87 / 204 | 197 / 373 | 259 / 410 | 503 / 913 | 149 / 260 |
| 3 (laptop) | 30/30 | – | 29 / 54 | 48 / 70 | 87 / 102 | 210 / 253 |

- Every debate finished (0 failed, 0 timed out).
- The verdict takes about 6× longer than on the laptop (p50 503 against 87 ms), in line
  with the slower CPU; still well under a second, far inside the 20 s agent deadline.
- WebSocket delivery is about the same as on the laptop (p95 260 against 253 ms): it is
  bounded by the 250 ms MongoDB poll of the stream, not by the machine.
- Slide 5 (`run-ai-configs.sh`, AI throughput with a local LLM) was measured on the laptop
  only. When the AWS runs were made the instance had no language model. Since PR #42 it runs
  llama3.2:3b through Ollama (CPU) plus gpt-4o-mini for hard requests, so the AI features work
  on AWS (rows 13–17 of the run sheet pass there), but the throughput comparison was not
  repeated: `run-ai-configs.sh` starts its own Ollama on the Mac and on 4 shared vCPUs the
  numbers would mostly measure CPU contention. Slide 5 stays labelled as measured on the laptop.

## Live checks on AWS (run sheet rows 10–12, 2026-12-05)

Run once on the instance through the public HTTPS address, in a browser and over SSH, after
`npm run smoke` passed (9 services healthy, one booking API → Kafka → MySQL in 9 ms).

| Row | What was done | Result on AWS |
|---|---|---|
| 10. 13.4 real-time | `WAIT_S=5 npm run demo:realtime` with the listing `prp_0002` open, logged in as a guest | "Your dates are no longer available (shown 47 ms after the change)" without a reload; the stale request was still rejected by the worker (DATE_CONFLICT); script latency p50 10 / p95 13 ms over 20 pushes |
| 11. Reviews | `gst_demo_act06`, My trips, Past, a 5-star review | `prp_0002` went from 4.50 (2 reviews) to 4.67 (3); property-worker log `rating recomputed … 4.67, review_count 3`. Reset afterwards with `npm run demo:activity` (back to 4.50 from 2, the review stay is waiting again) |
| 12. Dashboards | guest, host, then admin `/dashboards/platform` and a trace | All three show the fresh `demo:activity` numbers. The smoke booking's trace: 4 steps in 31 ms, `booking.requested` published by the booking service and handled by the notification gateway (+12 ms), messaging worker (+14 ms) and booking worker (+31 ms) |

Points on the platform dashboard that need explaining when shown:

- `property.searched` is about 137K events: almost all from the JMeter search runs.
- Average booking latency (about 580 s) is first to last step of a trace, so it includes the
  wait for the host's approval and the JMeter backlogs; it is not the API time (about 25 ms).
- 147 dead-letter messages and 24 errors come from the rejected-messages and recovery
  experiments (deliberate).
- Consumer lag shows leftover one-off `smoke-ai-*` groups (73 to 915) from `npm run smoke:ai`.
  They no longer consume, so their lag only grows. Every real group (`booking-worker-cg`,
  `analytics-cg`, `notify-cg`, `messaging-cg`, the agents) is at 0.

## Bottlenecks on AWS

1. **CPU.** 4 vCPUs run 24 containers and JMeter. Search without the cache is limited by
   MySQL's CPU; bookings by the single worker competing with MongoDB, the gateway and the
   API for CPU.
2. **Per-search analytics event.** Each search costs a Kafka publish and a MongoDB write in
   the analytics worker; during the search runs that was about 110% CPU (MongoDB plus the
   analytics worker). `SEARCH_EVENTS=off` removes it if search throughput matters more than
   the geo report.
3. **The booking worker at ~75–90/s.** Above that, bookings queue in Kafka (safely: nothing
   lost) and the pipeline time grows; three workers give 2.1×.
4. **Restarting the worker with `docker compose start`.** It re-runs `kafka-init` first (about
   2 minutes here), which dominates experiment 6A's 136 s. The Kafka rebalance itself was not
   measured separately.

For the demo none of these matter: it makes a few requests a minute. A larger instance
(t3.2xlarge, 8 vCPU) or running JMeter from a second machine would be the next step for
better load numbers, at extra cost.
