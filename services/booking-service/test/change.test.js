process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const { createApp, logger } = require('@airbnb/common');
const { buildRouter } = require('../src/routes');
const { hashBody } = require('../src/models/booking');

const future = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const KEY = () => crypto.randomUUID();

function fakeRepo(over = {}) {
  const saved = new Map();
  const stay = { reservation_id: 'res_1', property_id: 'prp_0001', guest_id: 'gst_0001', host_id: 'hst_0001', status: 'CONFIRMED', check_in: future(20), check_out: future(23) };
  return {
    saved,
    stay,
    changes: [],
    toIso: (x) => x,
    hashBody,
    findReservation: async (id) => (id === 'res_1' ? { ...stay } : null),
    findPropertyForBooking: async (id) => (id === 'prp_0001' ? { property_id: id, host_id: 'hst_0001', status: 'active', capacity: 3, nightly_price: '100.00', cleaning_fee: '40.00' } : null),
    findPropertyOwner: async (id) => (id === 'prp_0001' ? { property_id: id, host_id: 'hst_0001' } : null),
    isGuestBlocked: async () => false,
    freshPendingChange: async () => null,
    findChange: async (id) => (id === 'chg_ok' ? { change_id: 'chg_ok', reservation_id: 'res_1', status: 'PENDING', fresh: 1, price_breakdown: { total: 300 }, old_check_in: stay.check_in, old_check_out: stay.check_out, new_check_in: future(30), new_check_out: future(32), created_at: 'x' } : null),
    listChanges: async () => [],
    pendingChangesForProperty: async () => [],
    findIdempotentResponse: async (k) => saved.get(k) || null,
    saveIdempotentResponse: async (k, fp, status, body, actor) => saved.set(k, { request_hash: hashBody(fp), response_status: status, response_body: body, actor_id: actor }),
    ...over,
  };
}

async function start(repo, published = []) {
  const app = createApp({ name: 'booking-test', logger });
  app.use(buildRouter({ bus: { publish: async (t, e, k) => published.push({ t, e, k }) }, repo }));
  app.finalize();
  const server = app.listen(0);
  return { server, base: `http://127.0.0.1:${server.address().port}`, published };
}

const GUEST = { 'X-User-Id': 'gst_0001', 'X-User-Role': 'guest' };
const HOST = { 'X-User-Id': 'hst_0001', 'X-User-Role': 'host' };
const post = async (base, path, body, headers = GUEST, key = KEY()) => {
  const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key, ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const ask = (over = {}) => ({ reservation_id: 'res_1', check_in: future(30), check_out: future(32), ...over });

test('request: the guest asks to move a confirmed stay, a booking.change_requested event carries the new price', async () => {
  const { server, base, published } = await start(fakeRepo());
  try {
    const res = await post(base, '/bookings/change/request', ask());
    assert.strictEqual(res.status, 202);
    assert.match(res.body.data.change_id, /^chg_[0-9a-f]{32}$/);
    assert.strictEqual(res.body.data.status, 'PENDING');
    assert.strictEqual(published.length, 1);
    const { e, t, k } = published[0];
    assert.strictEqual(t, 'booking.change_requested');
    assert.strictEqual(k, 'prp_0001', 'keyed by the property like every booking event');
    assert.strictEqual(e.payload.old_check_in, future(20));
    assert.strictEqual(e.payload.check_in, future(30));
    assert.strictEqual(e.payload.price_breakdown.nights, 2);
    assert.strictEqual(e.payload.price_breakdown.total, 292.8, '2 nights x 100 + 40 cleaning, plus the 10% service fee and 12% taxes');
    assert.strictEqual(e.payload.host_id, 'hst_0001');
  } finally { server.close(); }
});

test('request: the same key again returns the same answer and publishes nothing more', async () => {
  const { server, base, published } = await start(fakeRepo());
  try {
    const key = KEY();
    const first = await post(base, '/bookings/change/request', ask(), GUEST, key);
    const again = await post(base, '/bookings/change/request', ask(), GUEST, key);
    assert.deepStrictEqual(again.body.data, first.body.data);
    assert.strictEqual(published.length, 1);
    const clash = await post(base, '/bookings/change/request', ask({ check_out: future(33) }), GUEST, key);
    assert.strictEqual(clash.status, 409);
    assert.strictEqual(clash.body.error.code, 'IDEMPOTENCY_KEY_REUSED');
  } finally { server.close(); }
});

test('request: refused for a stay that is not yours, not confirmed, already started, or the same dates', async () => {
  const repo = fakeRepo();
  const { server, base, published } = await start(repo);
  try {
    assert.strictEqual((await post(base, '/bookings/change/request', ask(), { 'X-User-Id': 'gst_0002', 'X-User-Role': 'guest' })).status, 403);
    assert.strictEqual((await post(base, '/bookings/change/request', ask(), HOST)).status, 403, 'a host cannot ask');
    assert.strictEqual((await post(base, '/bookings/change/request', ask({ reservation_id: 'res_x' }))).status, 404);
    assert.strictEqual((await post(base, '/bookings/change/request', ask({ check_in: future(20), check_out: future(23) }))).status, 400, 'same dates');
    assert.strictEqual((await post(base, '/bookings/change/request', ask({ check_in: future(30), check_out: future(30) }))).status, 400);
    assert.strictEqual((await post(base, '/bookings/change/request', ask({ check_in: future(30), check_out: future(70) }))).status, 400, 'more than 30 nights');
    assert.strictEqual((await post(base, '/bookings/change/request', ask({ check_in: future(-2), check_out: future(1) }))).status, 400, 'in the past');

    repo.stay.status = 'REQUESTED';
    assert.strictEqual((await post(base, '/bookings/change/request', ask())).status, 409);
    repo.stay.status = 'CONFIRMED';
    repo.stay.check_in = future(-1);
    assert.strictEqual((await post(base, '/bookings/change/request', ask())).status, 422, 'the stay already started');
    assert.strictEqual(published.length, 0);
  } finally { server.close(); }
});

test('request: a blocked guest is refused, and so is a second request while one is open', async () => {
  const { server, base, published } = await start(fakeRepo({ isGuestBlocked: async () => true }));
  try {
    const res = await post(base, '/bookings/change/request', ask());
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.body.error.code, 'GUEST_BLOCKED');
  } finally { server.close(); }
  const open = await start(fakeRepo({ freshPendingChange: async () => ({ change_id: 'chg_old' }) }));
  try {
    const res = await post(open.base, '/bookings/change/request', ask());
    assert.strictEqual(res.status, 409);
    assert.strictEqual(res.body.error.code, 'CHANGE_PENDING');
    assert.strictEqual(open.published.length, 0);
  } finally { open.server.close(); }
  assert.strictEqual(published.length, 0);
});

test('decide: the host accepts or declines, the guest withdraws, each publishes booking.change_decided', async () => {
  const { server, base, published } = await start(fakeRepo());
  try {
    const approve = await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'approve' }, HOST);
    assert.strictEqual(approve.status, 202);
    assert.strictEqual(published[0].e.payload.decision, 'APPROVED');
    assert.strictEqual(published[0].e.payload.decided_by, 'hst_0001');
    const decline = await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'decline', reason: 'Booked by friends' }, HOST);
    assert.strictEqual(decline.status, 202);
    assert.strictEqual(published[1].e.payload.reason, 'Booked by friends');
    const cancel = await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'cancel' }, GUEST);
    assert.strictEqual(cancel.status, 202);
    assert.strictEqual(published[2].e.payload.decision, 'CANCELLED');
  } finally { server.close(); }
});

test('decide: wrong person, missing reason, unknown request, already decided and expired are all refused', async () => {
  const repo = fakeRepo();
  const { server, base, published } = await start(repo);
  try {
    assert.strictEqual((await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'approve' }, GUEST)).status, 403, 'a guest cannot approve');
    assert.strictEqual((await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'cancel' }, HOST)).status, 403, 'a host cannot withdraw');
    assert.strictEqual((await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'approve' }, { 'X-User-Id': 'hst_0002', 'X-User-Role': 'host' })).status, 403, 'another host');
    assert.strictEqual((await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'decline' }, HOST)).status, 400, 'a decline needs a reason');
    assert.strictEqual((await post(base, '/bookings/change/decide', { change_id: 'chg_nope', decision: 'approve' }, HOST)).status, 404);
    assert.strictEqual((await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'maybe' }, HOST)).status, 400);

    repo.findChange = async () => ({ change_id: 'chg_ok', reservation_id: 'res_1', status: 'ACCEPTED', fresh: 1 });
    assert.strictEqual((await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'approve' }, HOST)).status, 409);
    repo.findChange = async () => ({ change_id: 'chg_ok', reservation_id: 'res_1', status: 'PENDING', fresh: 0 });
    assert.strictEqual((await post(base, '/bookings/change/decide', { change_id: 'chg_ok', decision: 'approve' }, HOST)).status, 409, 'older than 24 hours');
    assert.strictEqual(published.length, 0);
  } finally { server.close(); }
});

test('read: the guest and the host of a stay see its requests, a stranger does not; an old open one shows as expired', async () => {
  const row = (fresh) => ({ change_id: 'chg_1', reservation_id: 'res_1', status: 'PENDING', fresh, old_check_in: 'a', old_check_out: 'b', new_check_in: 'c', new_check_out: 'd', price_breakdown: { total: 296.8 }, created_at: 'x', decided_at: null });
  const { server, base } = await start(fakeRepo({ listChanges: async () => [row(0)], pendingChangesForProperty: async () => [{ ...row(1), guest_id: 'gst_0001', guest_count: 2, old_total: 250 }] }));
  try {
    const guest = await post(base, '/bookings/change/byReservation', { reservation_id: 'res_1' }, GUEST);
    assert.strictEqual(guest.status, 200);
    assert.strictEqual(guest.body.data.items[0].status, 'EXPIRED');
    assert.strictEqual(guest.body.data.items[0].new_total, 296.8);
    assert.strictEqual((await post(base, '/bookings/change/byReservation', { reservation_id: 'res_1' }, HOST)).status, 200);
    assert.strictEqual((await post(base, '/bookings/change/byReservation', { reservation_id: 'res_1' }, { 'X-User-Id': 'gst_0002', 'X-User-Role': 'guest' })).status, 404);

    const pending = await post(base, '/bookings/change/pending', { property_id: 'prp_0001' }, HOST);
    assert.strictEqual(pending.body.data.total, 1);
    assert.strictEqual(pending.body.data.items[0].old_total, 250);
    assert.strictEqual((await post(base, '/bookings/change/pending', { property_id: 'prp_0001' }, { 'X-User-Id': 'hst_0002', 'X-User-Role': 'host' })).status, 403);
    assert.strictEqual((await post(base, '/bookings/change/pending', { property_id: 'prp_0001' }, GUEST)).status, 403);
  } finally { server.close(); }
});
