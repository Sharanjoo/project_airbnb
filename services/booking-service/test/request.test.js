process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const { createApp, logger } = require('@airbnb/common');
const { buildRouter } = require('../src/routes');
const { priceBreakdown, eachNight } = require('../src/pricing');
const { hashBody } = require('../src/models/booking');

const IDEM = '4f0b6a1e-1c22-4d7f-9a0a-8d2b7c3e5f10';
const future = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

function fakeRepo(overrides = {}) {
  const saved = new Map();
  return {
    saved,
    findPropertyForBooking: async (id) =>
      id === 'prp_0001' ? { property_id: id, host_id: 'hst_0001', status: 'active', capacity: 3, nightly_price: '189.00', cleaning_fee: '40.00' } : null,
    findActiveDuplicate: async () => null,
    isGuestBlocked: async () => false,
    findIdempotentResponse: async (k) => saved.get(k) || null,
    saveIdempotentResponse: async (k, fp, status, body, actor) =>
      saved.set(k, { request_hash: hashBody(fp), response_status: status, response_body: body, actor_id: actor }),
    ...overrides,
  };
}

async function start(repo, bus) {
  const app = createApp({ name: 'booking-test', logger });
  app.use(buildRouter({ bus, repo }));
  app.finalize();
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

const post = (base, path, body, headers = {}) =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-User-Id': 'gst_0001', 'X-User-Role': 'guest', 'Idempotency-Key': IDEM, ...headers },
    body: JSON.stringify(body),
  });

const goodBody = () => ({ property_id: 'prp_0001', check_in: future(10), check_out: future(12), guest_count: 2 });

test('valid request publishes booking.requested and returns 202 PENDING', async () => {
  const published = [];
  const { server, base } = await start(fakeRepo(), { publish: async (t, e, k) => published.push({ t, e, k }) });
  try {
    const res = await post(base, '/bookings/request', goodBody(), { 'X-Trace-Id': '7c1e4b2a-0d3f-4f8e-9a11-2b6c5d8e9f01' });
    assert.strictEqual(res.status, 202);
    const body = await res.json();
    assert.strictEqual(body.data.status, 'PENDING');
    assert.strictEqual(published.length, 1);
    assert.strictEqual(published[0].t, 'booking.requested');
    assert.strictEqual(published[0].k, 'prp_0001');
    assert.strictEqual(published[0].e.trace_id, '7c1e4b2a-0d3f-4f8e-9a11-2b6c5d8e9f01');
    assert.strictEqual(published[0].e.idempotency_key, IDEM);
    assert.strictEqual(published[0].e.payload.price_breakdown.total, 509.96);
  } finally { server.close(); }
});

test('same Idempotency-Key twice publishes once and returns the same reservation', async () => {
  const published = [];
  const { server, base } = await start(fakeRepo(), { publish: async (t, e) => published.push(e) });
  try {
    const a = await (await post(base, '/bookings/request', goodBody())).json();
    const b = await (await post(base, '/bookings/request', goodBody())).json();
    assert.strictEqual(published.length, 1);
    assert.strictEqual(a.data.reservation_id, b.data.reservation_id);
  } finally { server.close(); }
});

test('same Idempotency-Key with a different body returns 409 IDEMPOTENCY_KEY_REUSED, nothing published', async () => {
  const published = [];
  const { server, base } = await start(fakeRepo(), { publish: async (t, e) => published.push(e) });
  try {
    assert.strictEqual((await post(base, '/bookings/request', goodBody())).status, 202);
    const res = await post(base, '/bookings/request', { ...goodBody(), guest_count: 3 });
    assert.strictEqual(res.status, 409);
    assert.strictEqual((await res.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.strictEqual(published.length, 1);
  } finally { server.close(); }
});

test('a retry with the same key after the dates have passed still returns the first answer', async () => {
  const published = [];
  const { server, base } = await start(fakeRepo(), { publish: async (t, e) => published.push(e) });
  try {
    const first = await post(base, '/bookings/request', goodBody());
    assert.strictEqual(first.status, 202);
    const stale = { ...goodBody(), check_in: '2020-01-01', check_out: '2020-01-03' };
    const again = await post(base, '/bookings/request', stale);
    assert.strictEqual(again.status, 409); // a different request with the same key, not a date error
    const same = await post(base, '/bookings/request', goodBody());
    assert.strictEqual(same.status, 202);
    assert.strictEqual(published.length, 1);
  } finally { server.close(); }
});

test('a key first used by one guest returns 409 for another guest, never the first answer', async () => {
  const published = [];
  const { server, base } = await start(fakeRepo(), { publish: async (t, e) => published.push(e) });
  try {
    assert.strictEqual((await post(base, '/bookings/request', goodBody())).status, 202);
    const other = await post(base, '/bookings/request', goodBody(), { 'X-User-Id': 'gst_0002' });
    assert.strictEqual(other.status, 409);
    assert.strictEqual((await other.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.strictEqual(published.length, 1);
  } finally { server.close(); }
});

test('reservation_id is derived from the Idempotency-Key', async () => {
  const { server, base } = await start(fakeRepo(), { publish: async () => {} });
  try {
    const body = await (await post(base, '/bookings/request', goodBody())).json();
    assert.strictEqual(body.data.reservation_id, 'res_4f0b6a1e1c224d7f9a0a8d2b7c3e5f10');
  } finally { server.close(); }
});

test('check_in must be today (UTC) or later (API doc §5)', async () => {
  const { server, base } = await start(fakeRepo(), { publish: async () => {} });
  try {
    const utcDay = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
    const ok = await post(base, '/bookings/request', { ...goodBody(), check_in: utcDay(0), check_out: utcDay(2) });
    assert.strictEqual(ok.status, 202);
    const late = await post(base, '/bookings/request', { ...goodBody(), check_in: utcDay(-1), check_out: utcDay(1) }, { 'Idempotency-Key': '5a0b6a1e-1c22-4d7f-9a0a-8d2b7c3e5f11' });
    assert.strictEqual(late.status, 400);
  } finally { server.close(); }
});

test('the same guest requesting the same property and dates again, with a new key returns 409 DUPLICATE_BOOKING, nothing published', async () => {
  const published = [];
  const repo = fakeRepo({ findActiveDuplicate: async () => ({ reservation_id: 'res_existing' }) });
  const { server, base } = await start(repo, { publish: async (t, e) => published.push(e) });
  try {
    const res = await post(base, '/bookings/request', goodBody());
    assert.strictEqual(res.status, 409);
    const { error } = await res.json();
    assert.strictEqual(error.code, 'DUPLICATE_BOOKING');
    assert.strictEqual(error.retryable, false);
    assert.match(error.details[0].issue, /res_existing/);
    assert.strictEqual(published.length, 0);
  } finally { server.close(); }
});

test('missing Idempotency-Key returns 400', async () => {
  const { server, base } = await start(fakeRepo(), { publish: async () => {} });
  try {
    const res = await post(base, '/bookings/request', goodBody(), { 'Idempotency-Key': '' });
    assert.strictEqual(res.status, 400);
    assert.strictEqual((await res.json()).error.code, 'VALIDATION_ERROR');
  } finally { server.close(); }
});

test('check_out before check_in returns 400', async () => {
  const { server, base } = await start(fakeRepo(), { publish: async () => {} });
  try {
    const res = await post(base, '/bookings/request', { ...goodBody(), check_out: future(9) });
    assert.strictEqual(res.status, 400);
  } finally { server.close(); }
});

test('over capacity returns 422', async () => {
  const { server, base } = await start(fakeRepo(), { publish: async () => {} });
  try {
    const res = await post(base, '/bookings/request', { ...goodBody(), guest_count: 5 });
    assert.strictEqual(res.status, 422);
  } finally { server.close(); }
});

test('unknown property returns 404', async () => {
  const { server, base } = await start(fakeRepo(), { publish: async () => {} });
  try {
    const res = await post(base, '/bookings/request', { ...goodBody(), property_id: 'prp_nope' });
    assert.strictEqual(res.status, 404);
  } finally { server.close(); }
});

test('Kafka down returns 503 retryable', async () => {
  const { server, base } = await start(fakeRepo(), { publish: async () => { throw new Error('broker down'); } });
  try {
    const res = await post(base, '/bookings/request', goodBody());
    assert.strictEqual(res.status, 503);
    assert.strictEqual((await res.json()).error.retryable, true);
  } finally { server.close(); }
});

test('host role cannot request a booking returns 403', async () => {
  const { server, base } = await start(fakeRepo(), { publish: async () => {} });
  try {
    const res = await post(base, '/bookings/request', goodBody(), { 'X-User-Role': 'host' });
    assert.strictEqual(res.status, 403);
  } finally { server.close(); }
});

test('price breakdown matches API doc example', () => {
  assert.deepStrictEqual(priceBreakdown({ nightly_price: 189, cleaning_fee: 40 }, 2), {
    nights: 2, nightly_price: 189, subtotal: 378, cleaning_fee: 40, service_fee: 41.8, taxes: 50.16, total: 509.96, currency: 'USD',
  });
});

test('eachNight excludes check_out', () => {
  assert.deepStrictEqual(eachNight('2026-11-14', '2026-11-16'), ['2026-11-14', '2026-11-15']);
});


test('a guest the host has blocked gets 403 GUEST_BLOCKED and nothing is published', async () => {
  const published = [];
  const asked = [];
  const repo = fakeRepo({ isGuestBlocked: async (host, guest) => { asked.push([host, guest]); return true; } });
  const { server, base } = await start(repo, { publish: async (t, e) => published.push(e) });
  try {
    const res = await post(base, '/bookings/request', goodBody());
    assert.strictEqual(res.status, 403);
    const { error } = await res.json();
    assert.strictEqual(error.code, 'GUEST_BLOCKED');
    assert.strictEqual(error.retryable, false);
    assert.deepStrictEqual(asked, [['hst_0001', 'gst_0001']], 'asks about the listing host and the caller');
    assert.strictEqual(published.length, 0);
    assert.strictEqual(repo.saved.size, 0, 'a refused request is not remembered as an answer');
  } finally { server.close(); }
});

// Blocking guests
function blockRepo(overrides = {}) {
  const blocks = new Map(); // host:guest and the reason
  return fakeRepo({
    blocks,
    findGuest: async (id) => (id === 'gst_0001' ? { guest_id: id, first_name: 'Ana', last_name: 'Rivera', is_deleted: 0 }
      : id === 'gst_gone' ? { guest_id: id, first_name: 'Old', last_name: 'User', is_deleted: 1 } : null),
    addBlock: async (host, guest, reason) => {
      const key = `${host}:${guest}`;
      if (blocks.has(key)) return false;
      blocks.set(key, reason || null);
      return true;
    },
    removeBlock: async (host, guest) => blocks.delete(`${host}:${guest}`),
    listBlocks: async (host) => [...blocks.entries()].filter(([k]) => k.startsWith(`${host}:`))
      .map(([k, reason]) => ({ guest_id: k.split(':')[1], reason, created_at: '2026-11-29 10:00:00.000', first_name: 'Ana', last_initial: 'R' })),
    ...overrides,
  });
}
const HOST_HDR = { 'X-User-Id': 'hst_0001', 'X-User-Role': 'host', 'Idempotency-Key': '' };
const callHost = (base, path, body, headers = HOST_HDR) => post(base, path, body, headers);

test('a host blocks a guest, sees them in the list, and lifts the block', async () => {
  const repo = blockRepo();
  const { server, base } = await start(repo, { publish: async () => {} });
  try {
    const first = await callHost(base, '/blocks/add', { guest_id: 'gst_0001', reason: 'Broke the house rules' });
    assert.strictEqual(first.status, 201);
    assert.strictEqual((await first.json()).data.already_blocked, false);

    const again = await callHost(base, '/blocks/add', { guest_id: 'gst_0001' });
    assert.strictEqual(again.status, 200, 'blocking twice is not an error');
    assert.strictEqual((await again.json()).data.already_blocked, true);

    const list = (await (await callHost(base, '/blocks/list', {})).json()).data;
    assert.strictEqual(list.total, 1);
    assert.strictEqual(list.items[0].guest_name, 'Ana R.');
    assert.strictEqual(list.items[0].reason, 'Broke the house rules');

    const gone = await callHost(base, '/blocks/remove', { guest_id: 'gst_0001' });
    assert.strictEqual((await gone.json()).data.was_blocked, true);
    assert.strictEqual((await (await callHost(base, '/blocks/list', {})).json()).data.total, 0);
    const twice = await callHost(base, '/blocks/remove', { guest_id: 'gst_0001' });
    assert.strictEqual(twice.status, 200);
    assert.strictEqual((await twice.json()).data.was_blocked, false);
  } finally { server.close(); }
});

test('blocking: unknown or deleted guest 404, yourself 400, a guest 403, no token 401, extra fields 400', async () => {
  const { server, base } = await start(blockRepo(), { publish: async () => {} });
  try {
    assert.strictEqual((await callHost(base, '/blocks/add', { guest_id: 'gst_nobody' })).status, 404);
    assert.strictEqual((await callHost(base, '/blocks/add', { guest_id: 'gst_gone' })).status, 404);
    assert.strictEqual((await callHost(base, '/blocks/add', { guest_id: 'hst_0001' })).status, 400);
    assert.strictEqual((await callHost(base, '/blocks/add', { guest_id: 'gst_0001', colour: 'red' })).status, 400);
    assert.strictEqual((await post(base, '/blocks/add', { guest_id: 'gst_0001' }, { 'Idempotency-Key': '' })).status, 403, 'a guest cannot block');
    assert.strictEqual((await callHost(base, '/blocks/list', {}, { 'X-User-Id': '', 'X-User-Role': '', 'Idempotency-Key': '' })).status, 401);
  } finally { server.close(); }
});

test('each host has their own list of blocked guests', async () => {
  const repo = blockRepo();
  const { server, base } = await start(repo, { publish: async () => {} });
  try {
    await callHost(base, '/blocks/add', { guest_id: 'gst_0001' });
    const other = await callHost(base, '/blocks/list', {}, { 'X-User-Id': 'hst_0002', 'X-User-Role': 'host', 'Idempotency-Key': '' });
    assert.strictEqual((await other.json()).data.total, 0);
  } finally { server.close(); }
});
