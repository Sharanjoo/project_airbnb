// Slide 5: turns one ai.jmx run into the throughput number and the facts behind it.
//   node tests/load/ai-throughput.js <file.jtl> --label B --from <iso> --to <iso> [--csv file]
// Throughput counts "recommendation" samples that ended ready (AWAITING_APPROVAL), per minute,
// in the steady part of the run: from 60 s after the first request to the end. The first
// minute is left out because all 100 users start at once and nothing has finished yet.
// From MongoDB (tasks of the load-test guests created in the run): how many parses called the
// model, came from the semantic cache, were routed to rules only, or fell back after an error.
const fs = require('fs');
const { getMongo } = require('@airbnb/common');

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i === -1 ? d : args[i + 1]; };
const file = args[0];
const label = arg('label', file);
const csvPath = arg('csv', null);
const WARMUP_MS = 60000;

function parseJtl(text) {
  const [head, ...lines] = text.trim().split('\n');
  const cols = head.split(',');
  const at = (n) => cols.indexOf(n);
  const [ts, el, lb, ok, rc] = ['timeStamp', 'elapsed', 'label', 'success', 'responseCode'].map(at);
  return lines.map((l) => l.split(',')).map((c) => ({
    start: Number(c[ts]), elapsed: Number(c[el]), label: c[lb], ok: c[ok] === 'true', code: c[rc],
  }));
}
const pct = (xs, p) => (xs.length ? xs[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)] : null);

(async () => {
  const rows = parseJtl(fs.readFileSync(file, 'utf8'));
  const submits = rows.filter((r) => r.label === 'submit');
  const recs = rows.filter((r) => r.label === 'recommendation');
  const t0 = Math.min(...submits.map((r) => r.start));
  const tEnd = Math.max(...rows.map((r) => r.start + r.elapsed));
  const from = t0 + WARMUP_MS;
  const done = recs.filter((r) => r.ok);
  const steady = done.filter((r) => r.start + r.elapsed >= from && r.start + r.elapsed <= tEnd);
  const minutes = (tEnd - from) / 60000;
  const perMin = steady.length / minutes;
  const lat = done.map((r) => r.elapsed).sort((a, b) => a - b);
  const failed = recs.filter((r) => !r.ok);
  const submitErrors = submits.filter((r) => !r.ok).length;

  const db = await getMongo();
  const tasks = await db.collection('ai_tasks').find(
    { user_id: /^gst_lt_/, created_at: { $gte: arg('from'), $lte: arg('to') } },
    { projection: { status: 1, parsed_request: 1 } },
  ).toArray();
  await db.client.close();
  const p = tasks.filter((t) => t.parsed_request).map((t) => t.parsed_request); // parsed before the run ended
  const modelCalls = p.filter((x) => x.usage).length;
  const cacheHits = p.filter((x) => x.provider === 'semantic-cache').length;
  const rulesOnly = p.filter((x) => x.route && x.route.tier === 'rules').length;
  const fallbacks = p.filter((x) => x.fallback).length;

  const out = {
    label, users: Number(arg('users', 100)),
    recommendations_per_min: Number(perMin.toFixed(1)),
    ready_in_steady_window: steady.length, steady_window_s: Math.round((tEnd - from) / 1000),
    ready_total: done.length, not_ready: failed.length, submit_errors: submitErrors,
    e2e_p50_ms: pct(lat, 50), e2e_p95_ms: pct(lat, 95),
    parses: p.length, model_calls: modelCalls, cache_hits: cacheHits, rules_only: rulesOnly, fallbacks,
  };
  console.log(`${label}: ${out.recommendations_per_min} recommendations/min (${steady.length} ready in ${out.steady_window_s} s after the first minute)`);
  console.log(`  submit to ready p50 ${out.e2e_p50_ms} ms, p95 ${out.e2e_p95_ms} ms; not ready ${failed.length}; submit errors ${submitErrors}`);
  console.log(`  parses ${p.length}: model calls ${modelCalls}, semantic-cache hits ${cacheHits}, rules only ${rulesOnly}, fallbacks ${fallbacks}`);
  if (csvPath) {
    const cols = Object.keys(out).filter((k) => out[k] !== undefined);
    if (!fs.existsSync(csvPath)) fs.writeFileSync(csvPath, `${cols.join(',')}\n`);
    fs.appendFileSync(csvPath, `${cols.map((k) => out[k]).join(',')}\n`);
  }
})().catch((err) => { console.error(err.message); process.exit(1); });
