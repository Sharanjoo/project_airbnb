// Rejected messages under load (spec §6.2: "Report the count of rejected messages across
// load runs"). Used by run-rejections.sh while a booking load test is running.
//
//   node tests/load/rejects.js inject --run <id> [--count 10] [--spread-s 15]
//       publishes <count> malformed messages (not JSON) and <count> envelopes that fail
//       validation (missing event_id, or a timestamp an hour in the future) straight to
//       booking.requested, bypassing EventBus.publish (which would refuse them), keyed
//       reject-<id>-...
//   node tests/load/rejects.js count --run <id> --expected <n> [--csv file]
//       waits until every consumer group on booking.requested has caught up, then reads
//       booking.requested.dlq and counts this run's records by consumer group and reason,
//       and the trace steps the consumers recorded for them; then removes those trace steps.
// Every consumer group validates on its own, so one bad message is rejected once per group.
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { Kafka, logLevel } = require('kafkajs');
const { createEnvelope, getMongo } = require('@airbnb/common');

const args = process.argv.slice(2);
const mode = args[0];
const arg = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? dflt : args[i + 1];
};
const RUN = arg('run', 'manual');
const COUNT = Number(arg('count', 10));
const SPREAD_S = Number(arg('spread-s', 15));
const TOPIC = 'booking.requested';
const GROUPS = ['booking-worker-cg', 'messaging-cg', 'analytics-cg', 'notify-cg'];
const CSV = arg('csv', path.join(__dirname, 'results', 'rejected-messages-summary.csv'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kafka = new Kafka({ clientId: 'rejects-check', brokers: (process.env.KAFKA_BROKERS || 'localhost:9094').split(','), logLevel: logLevel.NOTHING });

function badEnvelope(i) {
  const env = createEnvelope({
    eventType: TOPIC, traceId: randomUUID(), actorId: 'gst_lt_001', actorType: 'guest',
    entityType: 'reservation', entityId: `res_reject_${i}`, payload: { reservation_id: `res_reject_${i}`, property_id: 'prp_0001' },
  });
  if (i % 2) delete env.event_id; // required field missing
  else env.timestamp = new Date(Date.now() + 3600000).toISOString(); // more than 5 minutes in the future
  return env;
}

async function inject() {
  const producer = kafka.producer();
  await producer.connect();
  const total = COUNT * 2;
  const traces = [];
  for (let i = 0; i < total; i++) {
    const malformed = i % 2 === 0;
    const key = `reject-${RUN}-${malformed ? 'm' : 'v'}${i}`;
    let value;
    if (malformed) value = `not json {${i}`;
    else {
      const env = badEnvelope(i);
      traces.push(env.trace_id);
      value = JSON.stringify(env);
    }
    await producer.send({ topic: TOPIC, messages: [{ key, value }] });
    await sleep((SPREAD_S * 1000) / total);
  }
  await producer.disconnect();
  fs.writeFileSync(path.join(__dirname, 'results', `rejects-${RUN}-traces.json`), JSON.stringify(traces));
  console.log(`injected ${total} bad messages (${COUNT} malformed, ${COUNT} invalid envelopes) into ${TOPIC}`);
}

async function lagOf(admin, group) {
  const [committed] = await admin.fetchOffsets({ groupId: group, topics: [TOPIC] });
  const ends = await admin.fetchTopicOffsets(TOPIC);
  return ends.reduce((sum, e) => {
    const c = committed.partitions.find((p) => p.partition === e.partition);
    return sum + Math.max(0, Number(e.offset) - Math.max(0, Number(c ? c.offset : 0)));
  }, 0);
}

async function count() {
  const expected = Number(arg('expected', COUNT * 2));
  const admin = kafka.admin();
  await admin.connect();
  for (const until = Date.now() + 300000; Date.now() < until; await sleep(1000)) {
    const lags = await Promise.all(GROUPS.map((g) => lagOf(admin, g)));
    if (lags.every((l) => l === 0)) break;
  }
  const dlq = `${TOPIC}.dlq`;
  const end = (await admin.fetchTopicOffsets(dlq)).reduce((s, p) => s + Number(p.high), 0);
  await admin.disconnect();

  const consumer = kafka.consumer({ groupId: `rejects-count-${RUN}-${Date.now()}` });
  await consumer.connect();
  await consumer.subscribe({ topic: dlq, fromBeginning: true });
  const found = [];
  let seen = 0;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 30000);
    consumer.run({
      eachMessage: async ({ message }) => {
        seen++;
        const key = message.key ? message.key.toString() : '';
        if (key.startsWith(`reject-${RUN}-`)) {
          found.push({ key, group: message.headers.consumer_group.toString(), reason: message.headers.failure_reason.toString() });
        }
        if (seen >= end) { clearTimeout(timer); resolve(); }
      },
    });
  });
  await consumer.disconnect();

  const db = await getMongo();
  const traces = JSON.parse(fs.readFileSync(path.join(__dirname, 'results', `rejects-${RUN}-traces.json`), 'utf8'));
  const stepFilter = { step: 'rejected', event_type: TOPIC, $or: [{ trace_id: { $in: traces } }, { trace_id: null, error: 'malformed JSON' }] };
  const steps = await db.collection('traces').countDocuments(stepFilter);
  await db.collection('traces').deleteMany(stepFilter);
  await db.client.close();

  const byGroup = Object.fromEntries(GROUPS.map((g) => [g, found.filter((f) => f.group === g).length]));
  const malformed = found.filter((f) => f.reason === 'malformed JSON').length;
  const invalid = found.filter((f) => f.reason.startsWith('invalid envelope')).length;
  console.log(`dead-letter records for this run: ${found.length} (expected ${expected} per group x ${GROUPS.length} groups = ${expected * GROUPS.length})`);
  console.log(`  by reason: malformed JSON ${malformed}, invalid envelope ${invalid}`);
  for (const g of GROUPS) console.log(`  ${g.padEnd(18)} ${byGroup[g]}`);
  console.log(`  trace steps recorded as rejected: ${steps}`);
  const sample = found.find((f) => f.reason.startsWith('invalid envelope'));
  if (sample) console.log(`  example reason: ${sample.reason}`);

  const header = 'label,injected,dlq_records,malformed,invalid_envelope,booking_worker_cg,messaging_cg,analytics_cg,notify_cg,trace_steps_rejected';
  if (!fs.existsSync(CSV)) fs.writeFileSync(CSV, `${header}\n`);
  fs.appendFileSync(CSV, `${RUN},${expected},${found.length},${malformed},${invalid},${GROUPS.map((g) => byGroup[g]).join(',')},${steps}\n`);
  process.exit(found.length === expected * GROUPS.length ? 0 : 1);
}

(mode === 'inject' ? inject() : count()).catch((err) => { console.error(err.message); process.exit(1); });
