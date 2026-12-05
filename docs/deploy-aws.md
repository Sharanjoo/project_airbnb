# Deploying Staybook on AWS

The demo runs on one EC2 instance with Docker Compose: the same 24 containers as on a laptop,
with Caddy in front for HTTPS. No managed AWS services (EKS, MSK, RDS, DocumentDB,
ElastiCache, load balancer, NAT gateway): each of those costs more per month than our whole
budget allows.

| | |
|---|---|
| Instance | t3.xlarge (4 vCPU, 16 GB), Ubuntu 24.04, us-east-1 |
| Disk | 30 GB gp3 |
| Public address | Elastic IP, so the URL stays the same after a stop and start |
| URL | `https://<elastic-ip-with-dashes>.sslip.io` (free name for the IP; Caddy gets the certificate) |
| Open ports | 22 (your IP only), 80, 443. Every container port is bound to 127.0.0.1 |

## Cost

| Item | Price | Note |
|---|---|---|
| t3.xlarge | $0.1664 per hour | only while running: **stop it when nobody is using it** |
| Elastic IP | $0.005 per hour | charged running or stopped (about $0.12 a day) |
| 30 GB gp3 | about $2.40 a month | charged running or stopped |
| Unlimited CPU credits | about $0.05 per vCPU hour above baseline | only during JMeter runs |

About 30 hours of use plus storage until the demo comes to roughly $10. Running it 24/7
would be about $4 a day. After the course: terminate the instance, delete the volume and
release the Elastic IP, or the last two keep charging.

## 1. Launch (AWS console, about 20 minutes)

1. **Billing → Budgets:** a monthly cost budget of $60 with email alerts at 30%, 60% and 90%.
2. **EC2 → Key pairs:** create one (`staybook-key`, .pem) and keep the file safe.
3. **EC2 → Launch instance:**
   - Name `staybook`, Ubuntu Server 24.04 LTS, t3.xlarge, key pair `staybook-key`
   - Security group: SSH 22 from **My IP**, HTTP 80 and HTTPS 443 from anywhere
   - Storage: 30 GB gp3
   - Advanced details → Credit specification: **Standard**
4. **EC2 → Elastic IPs:** allocate one and associate it with the instance.
5. Connect: `ssh -i staybook-key.pem ubuntu@<elastic-ip>`

## 2. Install and start (on the instance, about 45 minutes, mostly waiting)

```bash
curl -fsSL https://raw.githubusercontent.com/Sharanjoo/project_airbnb/main/deploy/aws/setup.sh -o setup.sh
bash setup.sh          # Docker, Node 22, Caddy, JMeter, swap, repo, .env with new secrets
exit                   # log out once so the docker group applies, then ssh back in
cd project_airbnb
bash deploy/aws/start.sh
```

`setup.sh` prints the admin login once; it is also in `~/project_airbnb/.env`. `start.sh`
builds and starts everything, creates the Kafka topics, seeds the 200-property AI pool and
10,000 listings, builds the client, configures Caddy and runs the four smoke checks. It
ends with the URL.

## 3. Every session

| When | Do |
|---|---|
| Start | EC2 console → Start instance, SSH in, then `cd project_airbnb && docker compose up -d && sleep 60 && npm run smoke` (the containers have no restart policy, so they do not come back on their own) |
| After a `git pull` | `SKIP_SEED=1 bash deploy/aws/start.sh` |
| Finish | EC2 console → Stop instance. Never `docker compose down`: it recreates Kafka and loses its data |

## 4. Showing Kafka and logs during the demo

Run these over SSH in the repo folder.

```bash
# Topics, partitions, consumer groups
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list
docker compose exec kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --describe --topic booking.requested
docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --list
docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group booking-worker-cg

# Watch events go by (Ctrl+C to stop)
docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic booking.confirmed --from-beginning

# Application logs from the AWS deployment
docker compose ps
docker compose logs -f --tail 50 gateway booking-service booking-worker property-worker
docker compose logs --since 10m notification-gateway
sudo tail -f /var/log/caddy/staybook-access.log   # every request that reached AWS
```

Kafka UI, without opening it to the internet: on your laptop run
`ssh -i staybook-key.pem -L 8090:127.0.0.1:8090 ubuntu@<elastic-ip>` and open
http://localhost:8090.

## 5. The run sheet on AWS

Every row of [demo-run-sheet.md](demo-run-sheet.md) runs on the instance: browser rows
against the sslip.io URL, command rows over SSH in `~/project_airbnb`. The Python bench
commands use the virtual environment from `setup.sh`:

```bash
cd services/ai-service
~/ai-venv/bin/python -m bench.demo faults
~/ai-venv/bin/python -m bench.compare eval_det_1 eval_det_2
```

## 6. JMeter against the AWS deployment

The scripts in `tests/load/` mix JMeter with `docker compose` steps (scaling workers,
killing them), so they run on the instance, against the deployment there.

1. EC2 console → instance → Actions → Instance settings → Change credit specification →
   **Unlimited** (otherwise the CPU is throttled mid-run and the numbers show throttling,
   not the app).
2. Raise the gateway limit for the runs only:
   `docker compose -f docker-compose.yml -f tests/load/docker-compose.loadtest.yml up -d gateway`
3. Run the experiments, for example:

   ```bash
   set -a; . ./.env; set +a
   bash tests/load/run-search.sh
   NAME=search-cache CACHE_MODE=default bash tests/load/run-search.sh
   bash tests/load/run-indexing.sh
   bash tests/load/run-booking.sh
   bash tests/load/run-kafka-scaling.sh
   bash tests/load/run-recovery.sh
   ```

4. Put the normal limit back: `docker compose up -d gateway`. Then set the credit
   specification back to **Standard**.
5. Record the machine as "AWS EC2 t3.xlarge, 4 vCPU, 16 GB, us-east-1" and add an AWS
   section to [performance-report.md](performance-report.md). The earlier numbers were
   measured on a laptop; label them as such.

The slide 5 AI configurations (`run-ai-configs.sh`) need a local LLM. On a CPU-only
instance it is slow; run it only if time allows, and otherwise say clearly that slide 5 was
measured on a laptop.

## 7. LLM features on AWS (Slice 5)

By default the AI runs rule-based. `deploy/aws/llm.sh` switches on every LLM feature:

| Part | Model | Where it runs |
|---|---|---|
| Parser, small tier (requests with 1–2 gaps) | llama3.2:3b | Ollama on this instance (CPU) |
| Parser, frontier tier (hard requests) | gpt-4o-mini | OpenAI API |
| Semantic cache embeddings | nomic-embed-text | Ollama on this instance |
| Debate: the Auditor's objection, round-2 answers and votes, the explanation | gpt-4o-mini (`DEBATE=ollama` for llama) | OpenAI API |

Rankings, the decision rules and the availability check stay in code either way, and every
model answer passes the same checks as on the laptop (grounding, one rewrite, then the formula).

**Before:** an OpenAI API key with a few dollars of prepaid credit (platform.openai.com →
Billing; auto-recharge off). Never put the key in a committed file, a slide or a chat: the
script asks for it once, hidden, and keeps it in `~/project_airbnb/.env`, which git ignores.

```bash
cd ~/project_airbnb
git pull
SKIP_SEED=1 bash deploy/aws/start.sh       # rebuild with the new code (no re-seed)
bash deploy/aws/llm.sh                     # Ollama + models, the key, the settings, restart the AI containers
AI_STREAM_TIMEOUT_MS=300000 npm run smoke:ai
```

What the script does: installs Ollama, makes it listen for the containers (port 11434 stays
closed in the security group, do not open it) and keep its models loaded, pulls llama3.2:3b and
nomic-embed-text (about 2.3 GB), checks the key with a free call, writes the settings into
`.env` (parse timeout 60 s and parse deadline 90 s, because llama on this CPU is slower than on
a laptop), warms the models and restarts the six AI containers. `bash deploy/aws/llm.sh off`
goes back to rule-based.

Cost: gpt-4o-mini at $0.15 / $0.60 per million tokens in / out. One LLM-written debate is about
2,650 tokens in and 550 out, under $0.001; the whole 50-request benchmark costs a few cents.
After a stop and start of the instance Ollama starts by itself (systemd); the first request
after that may fall back to rules while llama loads.

A request that routes to the frontier tier (gpt-4o-mini), for the demo: *"We are a family of
four and we need somewhere to cook, but not a tiny studio and not too pricey. Somewhere in San
Jose, ideally with a pool, unless that pushes it over 300 dollars a night."* A short one with
one gap goes to llama: *"a place to cook in Oakland"*. The task shows the tier and the reason.

## Troubleshooting

| Symptom | Check |
|---|---|
| Browser shows a certificate error | Ports 80 and 443 open in the security group? `sudo journalctl -u caddy --since "10 min ago"` |
| Login or booking gives 503 "Cannot verify the account", logs say `caching_sha2_password` | MySQL forgot the cached login after a restart. The mysql healthcheck in docker-compose.yml logs in once to fix this; with an older compose file run `docker compose exec mysql mysql -uairbnb -pairbnb -e "SELECT 1"` |
| Page loads, API calls fail | `docker compose ps` (all "running"?), `curl -s localhost:8080/health` |
| A container keeps restarting | `docker compose logs <name>`; `free -h` (memory); restart it with `docker compose up -d <name>` |
| Booking or AI page says 429 | The load-test override is still on, or off when it should be on; see section 6 |
| URL changed after a restart | The Elastic IP is not associated; associate it again, then `SKIP_SEED=1 bash deploy/aws/start.sh` |
| Disk full | `docker system df`; `docker builder prune -f` |
| SSH or the website times out | The instance is stopped (it is stopped between sessions to save money). Start it in the EC2 console, wait 2 to 3 minutes, then `docker compose up -d && sleep 60 && npm run smoke` |
| After a start, many services show "Exited (137)" | Expected: the containers have no restart policy and were stopped with the instance. `docker compose up -d` brings them back; `kafka-init` showing "Exited (0)" is normal, it only creates the topics |
| Fewer than 59 topics in the list | `docker compose up -d kafka-init` creates the missing ones |
| `demo:booking` stops with a foreign key error on `saved_properties` | Fixed in PR #39 (its cleanup also matched the `gst_demo_act` guests that `demo:activity` creates). Until that is merged, do not run `demo:booking` while the dashboard demo data exists; if it was run, rebuild the dashboard data with `npm run demo:activity -- --cleanup` and then `npm run demo:activity` |
| `smoke:ai` or the AI page says a listing is missing | The 200-property pool is not loaded: `npm run gen:properties` |
| `git status` shows `demo_faults.json` changed after `bench.demo faults` | The demo rewrites its own report. Put it back with `git checkout -- services/ai-service/bench/reports/demo_faults.json` |
| `docker compose start <service>` hangs for minutes | It also starts the services that service depends on, which re-runs `kafka-init`; that takes about two minutes on this instance. Use `docker compose up -d --no-deps <service>` to start only that container |
| Live updates (bell, "dates no longer available") do not arrive | Caddy sends `/ws*` to the notification gateway: `docker compose ps notification-gateway` and `docker compose logs --tail 50 notification-gateway` |

## Before the demo: checklist

Do this on the day, in this order, and post in the group chat when the instance is on.

1. EC2 console: start the instance `staybook`, wait 2 to 3 minutes. Post in the chat that it is on.
2. SSH in and bring everything up: `cd project_airbnb && docker compose up -d && sleep 60 && npm run smoke`.
   Once the language model deployment is on the instance (llama3.2:3b through Ollama, plus the hosted model for hard requests), add a second line:
   `AI_STREAM_TIMEOUT_MS=300000 npm run smoke:ai`. The first AI request after a restart may report "rules" while llama loads; that is expected, so run it once before presenting.
   Ollama is for the containers only: never open port 11434 in the security group, and never show `.env` on screen or in a screenshot (it holds the model key).
3. Check that 24 containers are running (`docker compose ps`); `kafka-init` is the one that has exited, and that is correct.
4. Check the public address loads: the sslip.io URL shows the search page and the certificate is valid.
5. Run `npm run smoke:ai`, then each command row of the run sheet that you present at least once. `demo:recovery` takes about 90 seconds once PR #40 is merged. Before that fix it took about 16 minutes on this instance, because every `docker compose start` re-ran `kafka-init` (59 topics).
6. After the dashboard rows, leave the demo data in place; do not run `demo:booking` until PR #39 is merged.
7. When everyone is done, stop the instance and post that it is off. Never `docker compose down`.

## What to show in the AWS console

When the TA asks to see AWS, these are the pages that show it:

- EC2, Instances, `staybook`: Instance state is Running, the instance type is t3.xlarge, the region is us-east-1, and the public address is the Elastic IP behind the sslip.io URL.
- The Security tab: inbound ports 22, 80 and 443 only. Every container port is bound to 127.0.0.1, so the databases and Kafka are not reachable from the internet.
- The Monitoring tab: CPU utilization, network in and out, and disk, for the time of the JMeter runs. The CPU graph is the evidence for the bottleneck described in performance-aws.md.
- Billing, Budgets: the monthly cost budget and its alerts.

The console's basic metrics do not include memory or container logs, because the CloudWatch agent is not installed. Show those on the instance: `docker stats --no-stream`, `docker compose ps` and `docker compose logs --tail 50 <service>`, and Kafka UI through the SSH tunnel in section 4.
