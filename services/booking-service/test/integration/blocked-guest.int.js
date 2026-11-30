// A host can block a guest between the moment the API accepts a request and the moment the
// worker handles it. The worker checks again inside its transaction, so a blocked guest is
// rejected and holds no nights. Needs MySQL:  npm run test:db -w services/booking-service
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const { randomUUID } = require('crypto');
const { createEnvelope, getMysql, newId } = require('@airbnb/common');
const { handleBookingRequested, bus } = require('../../src/worker');
const { priceBreakdown } = require('../../src/pricing');

const published = [];
bus.publish = async (topic, env) => published.push({ topic, env });

const GUEST = 'gst_0002';
const HOST = 'hst_0001';
const day = (d) => new Date(Date.UTC(2031, 0, 1) + d * 86400000).toISOString().slice(0, 10);

async function clean() {
  const db = getMysql();
  const [rows] = await db.execute("SELECT reservation_id FROM reservations WHERE check_in >= '2031-01-01' AND check_in < '2032-01-01'");
  for (const { reservation_id: id } of rows) {
    await db.execute('DELETE FROM reservation_status_history WHERE reservation_id = ?', [id]);
    await db.execute('DELETE FROM reservations WHERE reservation_id = ?', [id]);
  }
  await db.execute('DELETE FROM host_blocked_guests WHERE host_id = ? AND guest_id = ?', [HOST, GUEST]);
}
test.before(clean);
test.after(async () => {
  await clean();
  await getMysql().end(); // lets the test process exit
});

function requestEvent(checkIn, checkOut) {
  const reservationId = newId('res');
  return createEnvelope({
    eventType: 'booking.requested', traceId: randomUUID(), actorId: GUEST, actorType: 'guest',
    entityType: 'reservation', entityId: reservationId,
    payload: {
      reservation_id: reservationId, property_id: 'prp_0001', guest_id: GUEST, host_id: HOST,
      check_in: checkIn, check_out: checkOut, guest_count: 2, guest_message: null,
      price_breakdown: priceBreakdown({ nightly_price: 189, cleaning_fee: 40 }, 2),
    },
  });
}

const rowOf = async (id) => (await getMysql().execute('SELECT status, cancellation_reason FROM reservations WHERE reservation_id = ?', [id]))[0][0];
const nightsOf = async (id) => (await getMysql().execute('SELECT COUNT(*) AS n FROM reservation_nights WHERE reservation_id = ?', [id]))[0][0].n;

test('a blocked guest is rejected with GUEST_BLOCKED, holds no nights, and the guest is told', async () => {
  await getMysql().execute('INSERT INTO host_blocked_guests (host_id, guest_id, reason) VALUES (?, ?, ?)', [HOST, GUEST, 'test']);
  const ev = requestEvent(day(0), day(2));
  await handleBookingRequested(ev, { topic: 'booking.requested' });

  const row = await rowOf(ev.payload.reservation_id);
  assert.strictEqual(row.status, 'REJECTED');
  assert.strictEqual(row.cancellation_reason, 'GUEST_BLOCKED');
  assert.strictEqual(await nightsOf(ev.payload.reservation_id), 0, 'no nights are held');
  const out = published.find((p) => p.topic === 'booking.rejected' && p.env.payload.reservation_id === ev.payload.reservation_id);
  assert.ok(out, 'booking.rejected was announced');
  assert.strictEqual(out.env.payload.reason, 'GUEST_BLOCKED');
});

test('the same dates are still free for someone else, and for the guest once unblocked', async () => {
  const db = getMysql();
  const other = requestEvent(day(0), day(2));
  other.payload.guest_id = 'gst_0001';
  await handleBookingRequested(other, { topic: 'booking.requested' });
  assert.strictEqual((await rowOf(other.payload.reservation_id)).status, 'REQUESTED', 'a different guest gets the nights the blocked one could not');

  await db.execute('DELETE FROM host_blocked_guests WHERE host_id = ? AND guest_id = ?', [HOST, GUEST]);
  const again = requestEvent(day(10), day(12));
  await handleBookingRequested(again, { topic: 'booking.requested' });
  assert.strictEqual((await rowOf(again.payload.reservation_id)).status, 'REQUESTED', 'after unblocking, the guest can book');
});
