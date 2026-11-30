process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const { logger } = require('@airbnb/common');
const { notificationsFor } = require('../src/notifications');
const { handleInbox } = require('../src/api');
const { createNotifier } = require('../src/index');

const ev = (event_type, payload) => ({ event_id: `e_${event_type}`, event_type, trace_id: 't1', timestamp: '2026-11-29T10:00:00.000Z', payload });

test('a new request tells the host, a confirmation tells both', () => {
  const req = notificationsFor(ev('booking.requested', { host_id: 'hst_1', guest_id: 'gst_1', check_in: '2027-01-01', check_out: '2027-01-03' }));
  assert.deepStrictEqual(req.map((n) => n.user_id), ['hst_1']);
  assert.strictEqual(req[0].link, '/host/requests');

  const conf = notificationsFor(ev('booking.confirmed', { host_id: 'hst_1', guest_id: 'gst_1' }));
  assert.deepStrictEqual(conf.map((n) => n.user_id).sort(), ['gst_1', 'hst_1']);
});

test('a new review tells the host the star rating', () => {
  const out = notificationsFor(ev('review.created', { host_id: 'hst_1', property_id: 'prp_1', rating: 5 }));
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].user_id, 'hst_1');
  assert.strictEqual(out[0].title, 'New 5-star review');
  assert.strictEqual(out[0].link, '/host/reviews');
});

test('a host\'s review of a guest tells the guest, not the host', () => {
  const out = notificationsFor(ev('review.created', { review_type: 'guest', guest_id: 'gst_1', host_id: 'hst_1', rating: 5 }));
  assert.deepStrictEqual(out.map((n) => n.user_id), ['gst_1']);
  assert.strictEqual(out[0].title, 'Your host reviewed you');
  assert.strictEqual(out[0].link, '/account');
});

test('a host reply tells the guest and links to the listing', () => {
  const out = notificationsFor(ev('review.responded', { guest_id: 'gst_1', property_id: 'prp_9', host_id: 'hst_1' }));
  assert.strictEqual(out[0].user_id, 'gst_1');
  assert.strictEqual(out[0].link, '/properties/prp_9');
});

test('a message tells only the receiver and carries no text', () => {
  const out = notificationsFor(ev('message.sent', { receiver_id: 'hst_1', sender_id: 'gst_1', message_id: 'm1' }));
  assert.deepStrictEqual(out.map((n) => n.user_id), ['hst_1']);
  assert.ok(!JSON.stringify(out).includes('m1'));
});

test('a rejected request says why, in words', () => {
  const why = (reason, extra = {}) => notificationsFor(ev('booking.rejected', { guest_id: 'gst_1', reason, ...extra }))[0].body;
  assert.match(why('DATE_CONFLICT'), /no longer available/);
  assert.match(why('NO_HOST_RESPONSE', { new_status: 'EXPIRED' }), /did not answer/);
  assert.match(why('Dates changed'), /declined: Dates changed/);
});

test('events nobody needs to hear about make no notification', () => {
  assert.deepStrictEqual(notificationsFor(ev('availability.changed', { property_id: 'prp_1' })), []);
  assert.deepStrictEqual(notificationsFor(ev('booking.requested', {})), []);
});

// A small in-memory store with the same shape as the real one.
function fakeStore() {
  const rows = [];
  let n = 0;
  return {
    rows,
    async add(x, env) {
      if (rows.some((r) => r.user_id === x.user_id && r.event_id === env.event_id)) return null;
      const doc = { notification_id: `ntf_${++n}`, event_id: env.event_id, created_at: new Date(1000 + n).toISOString(), read_at: null, ...x };
      rows.push(doc);
      return doc;
    },
    async list(user, { limit = 20, unreadOnly = false } = {}) {
      const mine = rows.filter((r) => r.user_id === user && (!unreadOnly || !r.read_at)).reverse();
      return { items: mine.slice(0, limit), has_more: mine.length > limit, next_before: null };
    },
    async unreadCount(user) { return rows.filter((r) => r.user_id === user && !r.read_at).length; },
    async markRead(user, ids) {
      let c = 0;
      for (const r of rows) if (r.user_id === user && ids.includes(r.notification_id) && !r.read_at) { r.read_at = 'now'; c++; }
      return c;
    },
    prefs: new Map(),
    async getPreferences(user) { return { message: true, review: true, ai: true, ...(this.prefs.get(user) || {}) }; },
    async setPreferences(user, changes) { this.prefs.set(user, { ...(this.prefs.get(user) || {}), ...changes }); return this.getPreferences(user); },
    async markAllRead(user) {
      let c = 0;
      for (const r of rows) if (r.user_id === user && !r.read_at) { r.read_at = 'now'; c++; }
      return c;
    },
  };
}

async function inbox(store, path, user, body, method = 'POST') {
  const server = http.createServer((req, res) => handleInbox(req, res, store, logger).then((done) => { if (!done) { res.statusCode = 404; res.end(); } }));
  await new Promise((r) => server.listen(0, r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(user ? { 'X-User-Id': user } : {}) }, body: method === 'POST' ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  } finally { server.close(); }
}

test('the inbox only shows and changes the caller\'s own notifications', async () => {
  const store = fakeStore();
  const a = await store.add({ user_id: 'hst_1', kind: 'review', title: 'x', body: 'y', link: '/' }, { event_id: 'e1' });
  await store.add({ user_id: 'hst_2', kind: 'review', title: 'x', body: 'y', link: '/' }, { event_id: 'e1' });

  const list = await inbox(store, '/notifications/list', 'hst_1', {});
  assert.strictEqual(list.status, 200);
  assert.strictEqual(list.json.data.items.length, 1);
  assert.strictEqual(list.json.data.unread_count, 1);

  // someone else cannot mark it read
  const other = await inbox(store, '/notifications/markRead', 'hst_2', { ids: [a.notification_id] });
  assert.strictEqual(other.json.data.marked, 0);
  assert.strictEqual(await store.unreadCount('hst_1'), 1);

  const own = await inbox(store, '/notifications/markRead', 'hst_1', { ids: [a.notification_id] });
  assert.strictEqual(own.json.data.marked, 1);
  assert.strictEqual(own.json.data.unread_count, 0);
});

test('mark all read clears the count', async () => {
  const store = fakeStore();
  await store.add({ user_id: 'gst_1', kind: 'booking', title: 'a', body: 'b', link: '/' }, { event_id: 'e1' });
  await store.add({ user_id: 'gst_1', kind: 'booking', title: 'a', body: 'b', link: '/' }, { event_id: 'e2' });
  const res = await inbox(store, '/notifications/markAllRead', 'gst_1', {});
  assert.strictEqual(res.json.data.marked, 2);
  assert.strictEqual(res.json.data.unread_count, 0);
});

test('bad calls are refused', async () => {
  const store = fakeStore();
  assert.strictEqual((await inbox(store, '/notifications/list', null, {})).status, 401);
  assert.strictEqual((await inbox(store, '/notifications/list', 'gst_1', { limit: 500 })).status, 400);
  assert.strictEqual((await inbox(store, '/notifications/list', 'gst_1', { colour: 'red' })).status, 400);
  assert.strictEqual((await inbox(store, '/notifications/markRead', 'gst_1', { ids: [] })).status, 400);
  assert.strictEqual((await inbox(store, '/notifications/list', 'gst_1', {}, 'GET')).status, 405);
  assert.strictEqual((await inbox(null, '/notifications/list', 'gst_1', {})).status, 503);
});

test('handling an event stores the notification once and pushes it to the right person', async () => {
  const store = fakeStore();
  const n = createNotifier({ checkAccount: async () => 'active', store });
  await new Promise((r) => n.server.listen(0, r));
  const open = async (id) => {
    const ws = new WebSocket(`ws://127.0.0.1:${n.server.address().port}/ws?token=${jwt.sign({ sub: id, role: 'host' }, 'test-secret')}`);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ subscribe: [] }));
    const frames = [];
    ws.on('message', (m) => frames.push(JSON.parse(m)));
    return { ws, frames };
  };
  const host = await open('hst_1');
  const stranger = await open('hst_2');
  await new Promise((r) => setTimeout(r, 80));

  const env = ev('review.created', { host_id: 'hst_1', property_id: 'prp_1', rating: 4 });
  await n.handle(env);
  await n.handle(env); // Kafka delivers it twice
  await new Promise((r) => setTimeout(r, 80));

  assert.strictEqual(store.rows.length, 1, 'stored once');
  assert.ok(host.frames.some((f) => f.type === 'notification' && f.payload.title === 'New 4-star review'));
  assert.strictEqual(host.frames.filter((f) => f.type === 'notification').length, 1, 'pushed once');
  assert.strictEqual(stranger.frames.length, 0, 'nobody else hears it');

  host.ws.close(); stranger.ws.close(); n.wss.close(); n.server.close();
});

test('if storing fails the event throws so the consumer retries it', async () => {
  const store = fakeStore();
  store.add = async () => { throw new Error('mongo down'); };
  const n = createNotifier({ checkAccount: async () => 'active', store });
  await assert.rejects(() => n.handle(ev('review.created', { host_id: 'hst_1', rating: 5 })), /mongo down/);
  n.wss.close();
});

test('preferences: everything is on at first, a person can switch off messages, reviews and AI but not bookings', async () => {
  const store = fakeStore();
  const first = await inbox(store, '/notifications/preferences', 'gst_1', {});
  assert.deepStrictEqual(first.json.data, { message: true, review: true, ai: true });
  const set = await inbox(store, '/notifications/preferences/set', 'gst_1', { message: false });
  assert.deepStrictEqual(set.json.data, { message: false, review: true, ai: true });
  assert.strictEqual((await inbox(store, '/notifications/preferences/set', 'gst_1', { booking: false })).status, 400);
  assert.strictEqual((await inbox(store, '/notifications/preferences/set', 'gst_1', { review: 'no' })).status, 400);
  assert.strictEqual((await inbox(store, '/notifications/preferences/set', 'gst_1', {})).status, 400);
  const other = await inbox(store, '/notifications/preferences', 'gst_2', {});
  assert.strictEqual(other.json.data.message, true, 'another person is not affected');
});

test('a kind that is switched off is neither stored nor pushed, bookings always are', async () => {
  const store = fakeStore();
  await store.setPreferences('hst_1', { message: false, review: false });
  const n = createNotifier({ checkAccount: async () => 'active', store });
  await n.handle(ev('message.sent', { receiver_id: 'hst_1', sender_id: 'gst_1' }));
  await n.handle(ev('review.created', { host_id: 'hst_1', rating: 5 }));
  assert.strictEqual(store.rows.length, 0, 'nothing kept for a switched off kind');
  await n.handle(ev('booking.requested', { host_id: 'hst_1', guest_id: 'gst_1' }));
  assert.strictEqual(store.rows.length, 1, 'a booking update cannot be switched off');
  n.wss.close();
});

test('a date change request tells the host; the result tells the right people in plain words', () => {
  const asked = notificationsFor(ev('booking.change_requested', { host_id: 'hst_1', guest_id: 'gst_1', old_check_in: '2027-01-01', old_check_out: '2027-01-03', check_in: '2027-02-01', check_out: '2027-02-03' }));
  assert.deepStrictEqual(asked.map((n) => n.user_id), ['hst_1']);
  assert.match(asked[0].body, /2027-01-01 to 2027-01-03 over to 2027-02-01 to 2027-02-03/);

  const base = { host_id: 'hst_1', guest_id: 'gst_1', previous_check_in: '2027-01-01', previous_check_out: '2027-01-03', check_in: '2027-02-01', check_out: '2027-02-03' };
  const accepted = notificationsFor(ev('booking.changed', { ...base, decision: 'ACCEPTED' }));
  assert.deepStrictEqual(accepted.map((n) => n.user_id).sort(), ['gst_1', 'hst_1']);
  const declined = notificationsFor(ev('booking.changed', { ...base, decision: 'DECLINED', reason: 'Booked by friends' }));
  assert.deepStrictEqual(declined.map((n) => n.user_id), ['gst_1']);
  assert.match(declined[0].body, /original dates.*Booked by friends/);
  const withdrawn = notificationsFor(ev('booking.changed', { ...base, decision: 'CANCELLED' }));
  assert.deepStrictEqual(withdrawn.map((n) => n.user_id), ['hst_1']);
  const refused = notificationsFor(ev('booking.changed', { ...base, decision: 'REJECTED', reason: 'DATE_CONFLICT' }));
  assert.match(refused[0].body, /new dates are no longer available/);
  assert.match(notificationsFor(ev('booking.changed', { ...base, decision: 'EXPIRED', reason: 'NO_HOST_RESPONSE' }))[0].body, /did not answer in time/);
});
