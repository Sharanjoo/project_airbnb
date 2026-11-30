"""Live demos for the presentation, against the running stack (docker compose up -d).

    python -m bench.demo concurrent   # 13.11: three debates at once stay apart
    python -m bench.demo faults       # 7.5.5 / 13.10: an invalid agent reply and a delayed agent
    python -m bench.demo cache        # slide 6: semantic cache hits on reworded requests

concurrent  One guest starts three AI requests at the same moment and follows the three
            streams together. It then sends one forged round-0 message that carries
            debate A's trace_id but debate B's task, and shows the Chair dropping it
            (cross_trace_dropped). Checks: three trace_ids, every frame on the right
            stream, all three AWAITING_APPROVAL, each debate's stored messages only its own.

faults      Pauses the Risk and Fairness agent containers, starts a request, and once round 0
            is open publishes an invalid Risk opinion (score 7, a property not in the pool,
            no reasons). The harness rejects it (harness.rejected frame, debate.round.0.dlq)
            and asks Risk to retry once. Risk is then unpaused and answers properly. Fairness
            stays paused past the 20 s round-0 deadline, so the Chair records agent.timeout
            and continues with two agents. Both containers are unpaused at the end, whatever
            happens.

cache       Needs the parser started with an LLM and the cache on (LLM_PROVIDER=ollama
            LLM_ROUTING=on SEMANTIC_CACHE=on SEMANTIC_CACHE_EMBED_MODEL=nomic-embed-text).
            Sends ten requests the rules cannot fully read, then a rewording of each, then
            two controls that must miss: the same words with another number, and the
            opposite meaning. Prints tier, cache result, similarity and parse time.

Writes bench/reports/demo_<name>.json with every frame, for the evidence folder."""
import argparse
import asyncio
import json
import os
import subprocess
import time
from pathlib import Path

from aiokafka import AIOKafkaConsumer, AIOKafkaProducer

from app.envelope import create_envelope

from .compare import REPORTS
from .run import Client, now_iso

REPO = Path(__file__).resolve().parents[3]
KAFKA = os.getenv("KAFKA_BROKERS", "localhost:9094")
TEXTS = ["San Jose for 2 under $200 with wifi", "Oakland, family of four, kitchen, max $300",
         "Santa Cruz for 2, rating 4.5+, under $250"]


def compose(*args):
    subprocess.run(["docker", "compose", *args], cwd=REPO, check=True, capture_output=True)


async def start(client: Client, text: str) -> dict:
    for _ in range(6):  # 503 and 429 are retryable (Kafka hiccup, too many open tasks)
        status, data, err = await client.call("POST", "/ai/ai/requests", {"request_text": text})
        if status not in (429, 503):
            break
        await asyncio.sleep(3)
    if status != 202:
        raise SystemExit(f"POST /ai/requests failed: {status} {err}")
    return data


async def follow(client: Client, task: dict, label: str, t0: float, log: list, on_frame=None):
    """Print each frame as it arrives, tagged with the debate's label."""
    import websockets

    url = f"{client.gateway.replace('http', 'ws', 1)}/api/v1/ai/ai/tasks/{task['task_id']}/stream?token={client.token}&after=0"
    frames = []
    async with websockets.connect(url, open_timeout=10) as ws:
        async for raw in ws:
            f = json.loads(raw)
            frames.append(f)
            what = f.get("status") or f.get("agent") or f.get("reason") or ""
            line = f"{time.perf_counter() - t0:6.2f}s  {label}  {task['trace_id'][:8]}  {f['type']:<18} {what}"
            print(line)
            log.append(line)
            if on_frame:
                await on_frame(f)
    return frames


async def publish(topic: str, env: dict):
    producer = AIOKafkaProducer(bootstrap_servers=KAFKA)
    await producer.start()
    try:
        await producer.send_and_wait(topic, json.dumps(env).encode(), key=env["trace_id"].encode())
    finally:
        await producer.stop()


async def dlq_messages(topic: str, trace_id: str, wait_s: float = 5) -> list[dict]:
    consumer = AIOKafkaConsumer(topic, bootstrap_servers=KAFKA, auto_offset_reset="earliest", enable_auto_commit=False,
                                group_id=None)
    await consumer.start()
    found = []
    try:
        end = time.monotonic() + wait_s
        while time.monotonic() < end:
            batch = await consumer.getmany(timeout_ms=500)
            for msgs in batch.values():
                for m in msgs:
                    try:
                        env = json.loads(m.value)
                    except ValueError:
                        continue
                    if env.get("trace_id") == trace_id:
                        found.append({"offset": m.offset, "headers": {k: v.decode() for k, v in m.headers or []},
                                      "agent": env.get("actor_id")})
    finally:
        await consumer.stop()
    return found


def bad_opinion(task: dict) -> dict:
    return create_envelope(event_type="debate.round.0", trace_id=task["trace_id"], actor_id="agent:risk", actor_type="agent",
                           entity_type="ai_task", entity_id=task["task_id"], idempotency_key=f"{task['task_id']}:demo-bad",
                           payload={"round": 0, "agent": "risk", "confidence": 0.9, "eligible_count": 1,
                                    "ranked": [{"property_id": "prp_not_in_pool", "score": 7, "reasons": [], "evidence_refs": []}],
                                    "reflection": None})


def save(name: str, data: dict):
    REPORTS.mkdir(exist_ok=True)
    path = REPORTS / f"demo_{name}.json"
    path.write_text(json.dumps(data, indent=1, default=str))
    print(f"\nSaved {path}")


async def concurrent(gateway: str):
    client = Client(gateway)
    await client.sign_up("demo-concurrent")
    t0, log = time.perf_counter(), []
    tasks = await asyncio.gather(*(start(client, t) for t in TEXTS))
    labels = "ABC"
    for label, t, text in zip(labels, tasks, TEXTS):
        print(f"debate {label}: task {t['task_id']}  trace {t['trace_id']}  '{text}'")
    # A forged message: debate A's trace, debate B's task. Every consumer must drop it.
    forged = create_envelope(event_type="debate.round.0", trace_id=tasks[0]["trace_id"], actor_id="agent:risk", actor_type="agent",
                             entity_type="ai_task", entity_id=tasks[1]["task_id"], idempotency_key="demo-cross-trace",
                             payload={"round": 0, "agent": "risk"})
    await publish("debate.round.0", forged)
    streams = await asyncio.gather(*(follow(client, t, label, t0, log) for label, t in zip(labels, tasks)))
    checks = {"distinct_trace_ids": len({t["trace_id"] for t in tasks}) == 3}
    for label, t, frames in zip(labels, tasks, streams):
        checks[f"{label}_frames_all_own_trace"] = all(f.get("trace_id") in (None, t["trace_id"]) for f in frames)
        _, task, _ = await client.call("GET", f"/ai/ai/tasks/{t['task_id']}")
        checks[f"{label}_status"] = (task or {}).get("status")
    stored = {}
    try:
        from pymongo import MongoClient

        with MongoClient(os.getenv("BENCH_MONGO_URL", "mongodb://localhost:27018"), serverSelectionTimeoutMS=3000) as mc:
            for label, t in zip(labels, tasks):
                msgs = list(mc[os.getenv("MONGO_DB", "airbnb")].debate_messages.find({"trace_id": t["trace_id"]}, {"task_id": 1, "agent": 1, "round": 1}))
                stored[label] = {"messages": len(msgs), "other_task": sum(m["task_id"] != t["task_id"] for m in msgs)}
                checks[f"{label}_stored_messages_only_own_task"] = stored[label]["other_task"] == 0
    except Exception as exc:  # noqa: BLE001
        print(f"(MongoDB check skipped: {type(exc).__name__})")
    logs = subprocess.run(["docker", "compose", "logs", "--since", "5m", "ai-chair", "ai-matching", "ai-risk", "ai-fairness"],
                          cwd=REPO, capture_output=True, text=True).stdout
    dropped = [ln for ln in logs.splitlines() if "cross_trace_dropped" in ln and tasks[0]["trace_id"] in ln]
    checks["forged_message_dropped"] = bool(dropped)
    await client.close()
    print("\nchecks:")
    for k, v in checks.items():
        print(f"  {k}: {v}")
    for ln in dropped[:4]:
        print("  " + ln.strip())
    save("concurrent", {"at": now_iso(), "tasks": tasks, "texts": TEXTS, "checks": checks, "stored": stored,
                        "cross_trace_dropped": dropped, "timeline": log, "frames": dict(zip(labels, streams))})


async def faults(gateway: str):
    client = Client(gateway)
    await client.sign_up("demo-faults")
    t0, log = time.perf_counter(), []
    print("pausing ai-risk and ai-fairness")
    compose("pause", "ai-risk", "ai-fairness")
    try:
        task = await start(client, "San Jose for 2 under $250 with parking")
        print(f"task {task['task_id']}  trace {task['trace_id']}")
        state = {"injected": False, "risk_back": False}

        async def on_frame(f):
            if f["type"] == "status" and f.get("status") == "ROUND_0" and not state["injected"]:
                state["injected"] = True
                print(f"{time.perf_counter() - t0:6.2f}s  -> publishing an invalid Risk opinion")
                await publish("debate.round.0", bad_opinion(task))
            if f["type"] == "harness.rejected" and not state["risk_back"]:
                state["risk_back"] = True
                print(f"{time.perf_counter() - t0:6.2f}s  -> unpausing ai-risk; ai-fairness stays paused")
                compose("unpause", "ai-risk")

        frames = await follow(client, task, "F", t0, log, on_frame)
    finally:
        subprocess.run(["docker", "compose", "unpause", "ai-risk", "ai-fairness"], cwd=REPO, capture_output=True)
    dlq = await dlq_messages("debate.round.0.dlq", task["trace_id"])
    verdict = next((f["payload"] for f in frames if f["type"] == "verdict"), {}) or {}
    checks = {"harness_rejected": any(f["type"] == "harness.rejected" for f in frames),
              "in_round0_dlq": len(dlq), "risk_published_after_retry": any(f["type"] == "agent.published" and f.get("agent") == "risk" for f in frames),
              "fairness_timeout": any(f["type"] == "agent.timeout" and f.get("agent") == "fairness" for f in frames),
              "finished": next((f["status"] for f in reversed(frames) if f["type"] == "status"), None),
              "limitations": verdict.get("limitations")}
    await client.close()
    print("\nchecks:")
    for k, v in checks.items():
        print(f"  {k}: {v}")
    save("faults", {"at": now_iso(), "task": task, "checks": checks, "dlq": dlq, "timeline": log, "frames": frames})


CACHE_PAIRS = [
    ("somewhere quiet with good reviews", "a calm place with great reviews"),
    ("two of us, we need parking", "the two of us need a parking spot"),
    ("cheap place near the beach in Santa Cruz", "affordable spot by the beach in Santa Cruz"),
    ("a place to cook in Oakland", "Oakland, somewhere I can cook"),
    ("a place in San Jose where I can work remotely", "San Jose, somewhere I can work remotely from"),
    ("somewhere in Monterey we can swim", "Monterey, a place where we can go swimming"),
    ("a highly rated place in Palo Alto", "Palo Alto, somewhere with high ratings"),
    ("a cheap place for the family in Sacramento", "affordable place in Sacramento for the family"),
    ("somewhere warm in Oakland for the winter", "Oakland, a warm place for the winter"),
    ("somewhere to wash our clothes in San Francisco", "San Francisco, a place where we can wash clothes"),
]
CACHE_CONTROLS = [("Oakland, 2 of us, something cheap", "Oakland, 4 of us, something cheap"),
                  ("somewhere quiet with good reviews", "somewhere lively with bad reviews")]


async def parse_only(client: Client, text: str) -> dict:
    """Start a request and stop following it once the parser has answered."""
    import websockets

    task, t0 = await start(client, text), time.perf_counter()
    url = f"{client.gateway.replace('http', 'ws', 1)}/api/v1/ai/ai/tasks/{task['task_id']}/stream?token={client.token}&after=0"
    try:
        async with websockets.connect(url, open_timeout=10, ping_timeout=None) as ws:
            async for raw in ws:
                f = json.loads(raw)
                if f["type"] == "parser.completed":
                    return {"text": text, "task_id": task["task_id"], "seen_after_ms": round((time.perf_counter() - t0) * 1000),
                            "tier": (f.get("route") or {}).get("tier"), "cache": (f.get("cache") or {}).get("status"),
                            "similarity": (f.get("cache") or {}).get("similarity"), "embedder": (f.get("cache") or {}).get("embedder"),
                            "provider": f.get("provider"), "fallback": f.get("fallback"), "llm_fields": f.get("llm_fields"),
                            "requirements": f.get("requirements")}
                if f["type"] in ("error", "verdict"):
                    break
    except websockets.ConnectionClosed as exc:
        return {"text": text, "task_id": task["task_id"], "tier": None, "cache": None, "error": f"stream closed: {exc}"}
    return {"text": text, "task_id": task["task_id"], "tier": None, "cache": None}


async def cache(gateway: str):
    client = Client(gateway)
    await client.sign_up("demo-cache")
    rows = []

    async def one(text, group):
        r = {**await parse_only(client, text), "group": group}
        rows.append(r)
        print(f"{group:<9} {r['tier'] or '-':<8} {r['cache'] or '-':<5} sim {r.get('similarity') or 0:.3f}  "
              f"{r.get('seen_after_ms', 0):>6} ms  {text}" + (f"  [{r['fallback']}]" if r.get("fallback") else "")
              + (f"  [{r['error']}]" if r.get("error") else ""))
        await asyncio.sleep(1.5)  # the stream is closed early; let the debate finish so open tasks stay under 3

    print("group     tier     cache sim       parse  request")
    for a, _ in CACHE_PAIRS:
        await one(a, "first")
    for _, b in CACHE_PAIRS:
        await one(b, "reworded")
    for a, b in CACHE_CONTROLS:
        await one(a, "control-base")  # may hit: it can repeat an earlier request
        await one(b, "control")       # must miss
    await client.close()
    summary = cache_summary(rows)
    print(f"\nreworded requests served from the cache: {summary['reworded_hits']}/{summary['reworded']} "
          f"({summary['reworded_hits']}/{summary['reworded_with_cached_original']} where the original's LLM answer was cached); "
          f"controls that wrongly hit: {summary['control_hits'] or 'none'}")
    print(f"median time to parsed request: hit {summary['median_ms_hit']} ms, miss {summary['median_ms_miss']} ms")
    save("cache", {"at": now_iso(), "summary": summary, "rows": rows})


def cache_summary(rows: list[dict]) -> dict:
    firsts = {r["text"]: r for r in rows if r["group"] == "first"}
    reworded = [r for r in rows if r["group"] == "reworded" and r.get("cache")]
    cached = [r for r, (a, _) in zip(reworded, CACHE_PAIRS) if firsts.get(a, {}).get("cache") and not firsts[a].get("fallback")]
    hits = sum(r["cache"] == "hit" for r in reworded)
    hit_ms = sorted(r["seen_after_ms"] for r in rows if r.get("cache") == "hit" and "seen_after_ms" in r)
    miss_ms = sorted(r["seen_after_ms"] for r in rows if r.get("cache") == "miss" and not r.get("fallback") and "seen_after_ms" in r)
    return {"reworded": len(reworded), "reworded_hits": hits, "reworded_hit_rate": round(hits / len(reworded), 3) if reworded else None,
            "reworded_with_cached_original": len(cached),
            "hit_rate_where_original_cached": round(hits / len(cached), 3) if cached else None,
            "below_threshold": [(r["text"], r["similarity"]) for r in reworded if r["cache"] == "miss" and (r.get("similarity") or 0) > 0],
            "control_hits": [r["text"] for r in rows if r["group"] == "control" and r.get("cache") == "hit"],
            "llm_errors": sum(bool(r.get("fallback")) for r in rows),
            "median_ms_hit": hit_ms[len(hit_ms) // 2] if hit_ms else None,
            "median_ms_miss": miss_ms[len(miss_ms) // 2] if miss_ms else None}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("demo", choices=["concurrent", "faults", "cache"])
    ap.add_argument("--gateway", default=os.getenv("GATEWAY_URL", "http://localhost:8080"))
    args = ap.parse_args(argv)
    asyncio.run({"concurrent": concurrent, "faults": faults, "cache": cache}[args.demo](args.gateway))


if __name__ == "__main__":
    main()
