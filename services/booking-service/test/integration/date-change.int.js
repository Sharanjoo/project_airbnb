// Changing the dates of a confirmed stay, against the real MySQL.
//   npm run infra:up   then   npm run test:db -w services/booking-service
// Kafka is stubbed; this test is about the database: nights move in one transaction or not at all.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const { randomUUID } = require('crypto');
const { createEnvelope, getMysql, newId } = require('@airbnb/common');
const { handleChangeRequested, handleChangeDecided, bus } = require('../../src/worker');
const { priceBreakdown, eachNight } = require('../../src/pricing');

const published = [];
bus.publish = async (topic, env) => published.push({ topic, env });

const GUEST = 'gst_0001';
const OTHER = 'gst_0002';
const HOST = 'hst_0001';
const PROPERTY = 'prp_0001';
const day = (d) => new Date(Date.UTC(2032, 0, 1) + d * 86400000).toISOString().slice(0, 10);

async function clean() {
  const db = getMysql();
  const [rows] = await db.execute("SELECT reservation_id FROM reservations WHERE check_in >= '2032-01-01' AND check_in < '2033-01-01'");
  for (const { reservation_id: id } of rows) {
    await db.execute('DELETE FROM reservation_status_history WHERE reservation_id = ?', [id]);
    await db.execute('DELETE FROM reservations WHERE reservation_id = ?', [id]); // nights and changes go with it
  }
}
test.before(clean);
test.after(async () => {
  await clean();
  await getMysql().end(); // lets the test process exit
});

/** A confirmed stay that holds its nights, as the booking worker would have left it. */
async function confirmedStay(guest, from, to) {
  const db = getMysql();
  const id = newId('res');
  const breakdown = priceBreakdown({ nightly_price: 100, cleaning_fee: 40 }, to - from);
  await db.execute(
    `INSERT INTO reservations (reservation_id, property_id, guest_id, host_id, check_in, check_out, guest_count, price_breakdown, total_price, status, trace_id)
     VALUES (?, ?, ?, ?, ?, ?, 2, ?, ?, 'CONFIRMED', ?)`,
    [id, PROPERTY, guest, HOST, day(from), day(to), JSON.stringify(breakdown), breakdown.total, randomUUID()],
  );
  for (const n of eachNight(day(from), day(to))) await db.execute('INSERT INTO reservation_nights (property_id, night, reservation_id) VALUES (?, ?, ?)', [PROPERTY, n, id]);
  return { id, breakdown };
}

const requestEvent = (stay, guest, from, to) => createEnvelope({
  eventType: 'booking.change_requested', traceId: randomUUID(), actorId: guest, actorType: 'guest',
  entityType: 'reservation', entityId: stay.id,
  payload: {
    change_id: newId('chg'), reservation_id: stay.id, property_id: PROPERTY, guest_id: guest, host_id: HOST,
    old_check_in: stay.from, old_check_out: stay.to, check_in: day(from), check_out: day(to),
    price_breakdown: priceBreakdown({ nightly_price: 100, cleaning_fee: 40 }, to - from),
  },
});

const decideEvent = (change, decision, by, type = 'host') => createEnvelope({
  eventType: 'booking.change_decided', traceId: randomUUID(), actorId: by, actorType: type,
  entityType: 'reservation', entityId: change.reservation_id,
  payload: { change_id: change.change_id, reservation_id: change.reservation_id, property_id: PROPERTY, guest_id: change.guest_id, host_id: HOST, decision, reason: decision === 'DECLINED' ? 'Not possible' : null, decided_by: by },
});

const row = async (id) => (await getMysql().execute('SELECT check_in, check_out, total_price, version FROM reservations WHERE reservation_id = ?', [id]))[0][0];
const nights = async (id) => (await getMysql().execute('SELECT night FROM reservation_nights WHERE reservation_id = ? ORDER BY night', [id]))[0].map((r) => r.night);
const changeStatus = async (cid) => (await getMysql().execute('SELECT status, reason FROM reservation_changes WHERE change_id = ?', [cid]))[0][0];
const lastOutcome = (cid) => published.filter((p) => p.topic === 'booking.changed' && p.env.payload.change_id === cid).pop();

async function request(stayInfo, guest, from, to) {
  const stay = { ...stayInfo, from: day(stayInfo.from), to: day(stayInfo.to) };
  const ev = requestEvent(stay, guest, from, to);
  await handleChangeRequested(ev, { topic: 'booking.change_requested' });
  return { change_id: ev.payload.change_id, reservation_id: stay.id, guest_id: guest, ev };
}

test('the request is recorded as pending and the stay is untouched until the host decides', async () => {
  const stay = await confirmedStay(GUEST, 0, 3);
  const c = await request({ ...stay, from: 0, to: 3 }, GUEST, 10, 13);
  assert.strictEqual((await changeStatus(c.change_id)).status, 'PENDING');
  assert.deepStrictEqual(await nights(stay.id), eachNight(day(0), day(3)));
  assert.strictEqual((await row(stay.id)).check_in, day(0));
  await handleChangeRequested(c.ev, { topic: 'booking.change_requested' }); // delivered twice
  assert.strictEqual((await getMysql().execute('SELECT COUNT(*) AS n FROM reservation_changes WHERE reservation_id = ?', [stay.id]))[0][0].n, 1);
});

test('accepting moves the nights, the dates and the price together, and tells everyone', async () => {
  const stay = await confirmedStay(GUEST, 20, 23);
  const c = await request({ ...stay, from: 20, to: 23 }, GUEST, 22, 26); // overlaps one old night
  await handleChangeDecided(decideEvent(c, 'APPROVED', HOST), { topic: 'booking.change_decided' });

  const r = await row(stay.id);
  assert.strictEqual(r.check_in, day(22));
  assert.strictEqual(r.check_out, day(26));
  assert.strictEqual(Number(r.total_price), priceBreakdown({ nightly_price: 100, cleaning_fee: 40 }, 4).total);
  assert.deepStrictEqual(await nights(stay.id), eachNight(day(22), day(26)), 'exactly the new nights, no old ones left');
  assert.strictEqual((await changeStatus(c.change_id)).status, 'ACCEPTED');
  const out = lastOutcome(c.change_id);
  assert.strictEqual(out.env.payload.decision, 'ACCEPTED');
  assert.strictEqual(out.env.payload.check_in, day(22));
  const [hist] = await getMysql().execute("SELECT reason FROM reservation_status_history WHERE reservation_id = ? AND reason = 'DATES_CHANGED'", [stay.id]);
  assert.strictEqual(hist.length, 1, 'the history says the dates changed');
});

test('a night someone else holds refuses the change and the stay keeps its dates and nights', async () => {
  const mine = await confirmedStay(GUEST, 30, 32);
  const theirs = await confirmedStay(OTHER, 36, 38);
  const c = await request({ ...mine, from: 30, to: 32 }, GUEST, 35, 38); // 36 and 37 belong to the other guest
  await handleChangeDecided(decideEvent(c, 'APPROVED', HOST), { topic: 'booking.change_decided' });

  const s = await changeStatus(c.change_id);
  assert.strictEqual(s.status, 'REJECTED');
  assert.strictEqual(s.reason, 'DATE_CONFLICT');
  assert.deepStrictEqual(await nights(mine.id), eachNight(day(30), day(32)), 'nothing moved, not even the free night 35');
  assert.strictEqual((await row(mine.id)).check_in, day(30));
  assert.deepStrictEqual(await nights(theirs.id), eachNight(day(36), day(38)), 'the other guest is untouched');
  assert.strictEqual(lastOutcome(c.change_id).env.payload.decision, 'REJECTED');
});

test('two guests asking for the same free nights at once: exactly one change is accepted', async () => {
  const a = await confirmedStay(GUEST, 40, 42);
  const b = await confirmedStay(OTHER, 44, 46);
  const ca = await request({ ...a, from: 40, to: 42 }, GUEST, 50, 53);
  const cb = await request({ ...b, from: 44, to: 46 }, OTHER, 51, 54);
  await Promise.all([
    handleChangeDecided(decideEvent(ca, 'APPROVED', HOST), { topic: 'booking.change_decided' }),
    handleChangeDecided(decideEvent(cb, 'APPROVED', HOST), { topic: 'booking.change_decided' }),
  ]);
  const statuses = [(await changeStatus(ca.change_id)).status, (await changeStatus(cb.change_id)).status].sort();
  assert.deepStrictEqual(statuses, ['ACCEPTED', 'REJECTED']);
  const [dups] = await getMysql().execute('SELECT night, COUNT(*) AS n FROM reservation_nights WHERE property_id = ? AND night >= ? GROUP BY night HAVING n > 1', [PROPERTY, day(40)]);
  assert.strictEqual(dups.length, 0, 'no night is held twice');
});

test('declining or withdrawing leaves the stay alone, and a decided request cannot be decided again', async () => {
  const stay = await confirmedStay(GUEST, 60, 62);
  const declined = await request({ ...stay, from: 60, to: 62 }, GUEST, 70, 72);
  await handleChangeDecided(decideEvent(declined, 'DECLINED', HOST), { topic: 'booking.change_decided' });
  assert.strictEqual((await changeStatus(declined.change_id)).status, 'DECLINED');
  assert.strictEqual(lastOutcome(declined.change_id).env.payload.decision, 'DECLINED');
  assert.strictEqual((await row(stay.id)).check_in, day(60));

  const later = await handleChangeDecided(decideEvent(declined, 'APPROVED', HOST), { topic: 'booking.change_decided' });
  assert.strictEqual(later, 'ignored');
  assert.strictEqual((await row(stay.id)).check_in, day(60), 'a declined request cannot be accepted afterwards');

  const withdrawn = await request({ ...stay, from: 60, to: 62 }, GUEST, 75, 77);
  await handleChangeDecided(decideEvent(withdrawn, 'CANCELLED', GUEST, 'guest'), { topic: 'booking.change_decided' });
  assert.strictEqual((await changeStatus(withdrawn.change_id)).status, 'CANCELLED');
});

test('only the host can accept or decline and only the guest can withdraw; a newer request replaces an open one', async () => {
  const stay = await confirmedStay(GUEST, 80, 82);
  const first = await request({ ...stay, from: 80, to: 82 }, GUEST, 90, 92);
  await assert.rejects(() => handleChangeDecided(decideEvent(first, 'APPROVED', OTHER, 'guest'), { topic: 'booking.change_decided' }), /may not/);
  await assert.rejects(() => handleChangeDecided(decideEvent(first, 'CANCELLED', HOST), { topic: 'booking.change_decided' }), /may not/);
  assert.strictEqual((await changeStatus(first.change_id)).status, 'PENDING');

  const second = await request({ ...stay, from: 80, to: 82 }, GUEST, 95, 97);
  assert.strictEqual((await changeStatus(first.change_id)).status, 'SUPERSEDED');
  assert.strictEqual((await changeStatus(second.change_id)).status, 'PENDING');
});

test('a stay that was cancelled meanwhile makes the request refused, and an old request expires instead of moving anything', async () => {
  const db = getMysql();
  const cancelled = await confirmedStay(GUEST, 100, 102);
  const c1 = await request({ ...cancelled, from: 100, to: 102 }, GUEST, 110, 112);
  await db.execute("UPDATE reservations SET status = 'CANCELLED' WHERE reservation_id = ?", [cancelled.id]);
  await db.execute('DELETE FROM reservation_nights WHERE reservation_id = ?', [cancelled.id]);
  await handleChangeDecided(decideEvent(c1, 'APPROVED', HOST), { topic: 'booking.change_decided' });
  assert.strictEqual((await changeStatus(c1.change_id)).reason, 'NOT_CONFIRMED');

  const old = await confirmedStay(GUEST, 120, 122);
  const c2 = await request({ ...old, from: 120, to: 122 }, GUEST, 130, 132);
  await db.execute('UPDATE reservation_changes SET created_at = NOW(3) - INTERVAL 25 HOUR WHERE change_id = ?', [c2.change_id]);
  await handleChangeDecided(decideEvent(c2, 'APPROVED', HOST), { topic: 'booking.change_decided' });
  assert.strictEqual((await changeStatus(c2.change_id)).status, 'EXPIRED');
  assert.deepStrictEqual(await nights(old.id), eachNight(day(120), day(122)), 'nothing moved');
});
