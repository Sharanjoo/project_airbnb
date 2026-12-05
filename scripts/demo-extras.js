// Demo for the everyday features of a rental site: the notification centre, reviews with a
// host reply, a host blocking a guest, saved stays, and changing a password.
//
// Needs the stack running: docker compose up -d --build
// Run it with: npm run demo:extras
//
// What it shows, all through the real gateway and Kafka:
//   1. A guest leaves a 5-star review after a completed stay. The host is told right away
//      (a push) and the notification is kept in the inbox, with an unread count.
//   2. The host replies. The guest is told, and the reply shows on the listing for everyone.
//   3. The guest requests a stay: the host gets a "new request" notification. The host approves:
//      the guest gets "booking confirmed".
//   4. The host blocks the guest. The guest can no longer request a stay or start a
//      conversation, and gets one plain message. Unblocking brings it back.
//   5. Saved stays: save, check, list, remove.
//   6. Password change: the old password stops working, the new one works.
//   7. The host reviews the guest, who is told and can read it; hosts see a guest's rating.
//   8. Notification choices: messages can be switched off (booking updates cannot).
//   9. Forgot password: a single-use link is emailed (simulated, read from the outbox), it resets
//      the password once, and the same link fails the second time.
//  11. Listing photos: the host adds pictures (only real JPEG, PNG and WebP, at most ten), the first is
//      the cover shown in search, anyone can read a picture, only the host can change them.
//  10. Changing dates: the guest asks to move a confirmed stay, the host accepts, the nights move;
//      a declined request and a withdrawn request leave the stay as it was.
// Nothing is left behind: the demo guest, its stay, review, notifications and messages are removed.
const { randomUUID } = require('crypto');
const path = require('path');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');
const { getMysql, getMongo } = require('@airbnb/common');

try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* .env is optional when the variables are already set */ }
if (!process.env.JWT_SECRET) {
  console.error('JWT_SECRET is not set. Copy .env.example to .env first (see the README quick start).');
  process.exit(1);
}

const GATEWAY = process.env.GATEWAY_URL || 'http://localhost:8080';
const NOTIFY = process.env.NOTIFY_URL || 'ws://localhost:8009/ws';
const JWT_SECRET = process.env.JWT_SECRET;
const PROPERTY = 'prp_0002';
const HOST = 'hst_0001';
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const EMAIL = `extras.${Date.now()}@demo.invalid`;
const OLD_PASSWORD = 'demo-old-password-1';
const NEW_PASSWORD = 'demo-new-password-2';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const step = (text) => console.log(`\n${text}`);
const check = (condition, text) => { console.log(`  ${condition ? 'ok  ' : 'FAIL'}  ${text}`); if (!condition) failed++; };
const hostToken = jwt.sign({ sub: HOST, role: 'host' }, JWT_SECRET, { expiresIn: '15m' });

let waitedForLimit = 0;
async function api(service, route, token, body = {}, headers = {}) {
  // The gateway limits log in routes (20 a minute) and everything else (100 a minute) per person. This
  // demo makes more calls than that, so when it is told to slow down it waits for the allowance to reset.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${GATEWAY}/api/v1/${service}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 4) {
      const seconds = Math.min(65, Number(res.headers.get('ratelimit-reset')) || 10);
      waitedForLimit += seconds;
      console.log(`        (rate limit reached on ${route}, waiting ${seconds} s for the allowance to reset)`);
      await sleep(seconds * 1000 + 300);
      continue;
    }
    const json = await res.json().catch(() => ({}));
    return { status: res.status, data: json.data, error: json.error };
  }
}

/** Wait until a frame of this kind arrives on a socket, or give up after a few seconds. */
async function waitFrame(frames, test, seconds = 8) {
  for (const until = Date.now() + seconds * 1000; Date.now() < until; await sleep(100)) {
    const hit = frames.find(test);
    if (hit) return hit;
  }
  return null;
}

async function open(token, channels = []) {
  const ws = new WebSocket(`${NOTIFY}?token=${token}`);
  const frames = [];
  ws.on('message', (m) => frames.push(JSON.parse(m)));
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  ws.send(JSON.stringify({ subscribe: channels }));
  await sleep(300);
  return { ws, frames };
}

async function main() {
  const db = getMysql();
  const q = async (sql, params) => (await db.query(sql, params))[0];
  const mongo = await getMongo();
  let guestId = null;
  const reservationIds = [];
  const sockets = [];

  const cleanup = async () => {
    sockets.forEach((s) => s.ws.close());
    if (!guestId) return;
    const threads = await mongo.collection('threads').find({ guest_id: guestId }, { projection: { _id: 1 } }).toArray();
    await mongo.collection('messages').deleteMany({ thread_id: { $in: threads.map((t) => t._id) } });
    await mongo.collection('threads').deleteMany({ guest_id: guestId });
    // Everything this demo caused shares a trace id with the review or the stays. The host's
    // notifications carry those trace ids too, so they are found and removed the same way.
    const reviewDocs = [
      ...await mongo.collection('reviews').find({ guest_id: guestId }, { projection: { review_id: 1, trace_id: 1 } }).toArray(),
      ...await mongo.collection('guest_reviews').find({ guest_id: guestId }, { projection: { review_id: 1, trace_id: 1 } }).toArray(),
    ];
    const events = await mongo.collection('events').find({ $or: [{ 'payload.guest_id': guestId }, { 'payload.review_id': { $in: reviewDocs.map((r) => r.review_id) } }] }, { projection: { event_id: 1, trace_id: 1 } }).toArray();
    const traceIds = [...new Set([...events.map((e) => e.trace_id), ...reviewDocs.map((r) => r.trace_id)])];
    await mongo.collection('notifications').deleteMany({ $or: [{ user_id: guestId }, { trace_id: { $in: traceIds } }] });
    await mongo.collection('reviews').deleteMany({ guest_id: guestId });
    await mongo.collection('guest_reviews').deleteMany({ guest_id: guestId });
    if (events.length) {
      await q('DELETE FROM processed_events WHERE event_id IN (?)', [events.map((e) => e.event_id)]);
      await mongo.collection('events').deleteMany({ event_id: { $in: events.map((e) => e.event_id) } });
    }
    if (traceIds.length) await mongo.collection('traces').deleteMany({ trace_id: { $in: traceIds } });
    const ids = reservationIds.length ? reservationIds : ['none'];
    await mongo.collection('notification_preferences').deleteMany({ user_id: guestId });
    await mongo.collection('outbox_emails').deleteMany({ to: EMAIL });
    await q('DELETE FROM property_photos WHERE property_id = ?', [PROPERTY]);
    await q('DELETE FROM password_resets WHERE account_type = ? AND account_id = ?', ['guest', guestId]);
    await q('DELETE FROM host_blocked_guests WHERE guest_id = ?', [guestId]);
    await q('DELETE FROM saved_properties WHERE guest_id = ?', [guestId]);
    await q('DELETE FROM reservation_status_history WHERE reservation_id IN (?)', [ids]);
    await q('DELETE FROM reservations WHERE guest_id = ?', [guestId]); // nights cascade
    await q('DELETE FROM idempotency_keys WHERE actor_id = ? AND created_at > NOW() - INTERVAL 1 HOUR', [guestId]);
    await q('DELETE FROM guests WHERE guest_id = ?', [guestId]);
  };

  try {
    step('Setup: a new guest signs up and logs in through the API');
    const signup = await api('user', '/guests/create', null, { first_name: 'Demo', last_name: 'Extras', email: EMAIL, password: OLD_PASSWORD });
    check(signup.status === 201, `sign-up answered ${signup.status}`);
    guestId = signup.data?.guest_id;
    let login = await api('user', '/auth/login', null, { email: EMAIL, password: OLD_PASSWORD, role: 'guest' });
    check(login.status === 200 && login.data?.token, 'the guest can log in');
    let guestToken = login.data.token;

    const hostSocket = await open(hostToken, [`user:${HOST}`]);
    const guestSocket = await open(guestToken, [`user:${guestId}`]);
    sockets.push(hostSocket, guestSocket);
    check(hostSocket.ws.readyState === WebSocket.OPEN && guestSocket.ws.readyState === WebSocket.OPEN, 'the host and the guest are both connected for live updates');

    const hostInbox = async (body = {}) => (await api('notification', '/notifications/list', hostToken, body)).data;
    const hostBefore = (await hostInbox()).unread_count;

    step('Step 1: a completed stay, then a 5-star review');
    const stayId = `res_${randomUUID().replace(/-/g, '')}`;
    reservationIds.push(stayId);
    await q(`INSERT INTO reservations (reservation_id, property_id, guest_id, host_id, check_in, check_out, guest_count, price_breakdown,
      total_price, booking_datetime, status, trace_id) VALUES (?, ?, ?, ?, ?, ?, 2, ?, 300, ?, 'COMPLETED', ?)`,
    [stayId, PROPERTY, guestId, HOST, day(-12), day(-10), JSON.stringify({ nights: 2, nightly_price: 100, subtotal: 200, cleaning_fee: 40, service_fee: 30, taxes: 30, total: 300, currency: 'USD' }),
      `${day(-20)} 10:00:00`, randomUUID()]);
    const review = await api('review', '/reviews/create', guestToken, {
      reservation_id: stayId, rating: 5, review_text: 'Quiet, clean and exactly as described. demo-extras',
      sub_ratings: { cleanliness: 5, accuracy: 5, communication: 5, location: 4, value: 5 },
    });
    check(review.status === 201, `the review was created (${review.status})`);
    const push = await waitFrame(hostSocket.frames, (f) => f.type === 'notification' && /5-star review/.test(f.payload?.title || ''));
    check(Boolean(push), 'the host got a live notification: "New 5-star review"');
    const afterReview = await hostInbox();
    check(afterReview.unread_count === hostBefore + 1, `the inbox kept it and the unread count went ${hostBefore} to ${afterReview.unread_count}`);
    const note = afterReview.items.find((n) => /5-star review/.test(n.title));
    check(note && note.link === '/host/reviews' && note.read_at === null, 'it is unread and points to the host reviews page');
    const guestInbox = (await api('notification', '/notifications/list', guestToken, {})).data;
    check(!guestInbox.items.some((n) => /5-star review/.test(n.title)), 'the guest does not see the host\'s notification');
    const marked = await api('notification', '/notifications/markRead', hostToken, { ids: [note.notification_id] });
    check(marked.data?.marked === 1 && marked.data.unread_count === hostBefore, 'the host marks it read and the count drops');
    const stranger = await api('notification', '/notifications/markRead', guestToken, { ids: [note.notification_id] });
    check(stranger.data?.marked === 0, 'a guest cannot mark the host\'s notification');
    const twice = await api('review', '/reviews/create', guestToken, { reservation_id: stayId, rating: 4, review_text: 'A second review of the same stay should be refused.' });
    check(twice.status === 409, `a second review of the same stay is refused (${twice.status})`);

    step('Step 2: the host replies');
    const mine = await api('review', '/reviews/byHost', hostToken, { answered: 'no' });
    const mineReview = mine.data?.items.find((r) => r.guest_id === guestId);
    check(Boolean(mineReview) && mine.data.unanswered >= 1, `the host sees the review waiting for a reply (${mine.data?.unanswered} waiting)`);
    const reply = await api('review', '/reviews/respond', hostToken, { review_id: mineReview.review_id, response_text: 'Thank you, you are welcome back any time!' });
    check(reply.status === 200, 'the host replied');
    const replied = await waitFrame(guestSocket.frames, (f) => f.type === 'notification' && /replied/.test(f.payload?.title || ''));
    check(Boolean(replied), 'the guest got a live notification: "The host replied to your review"');
    const publicView = await api('review', '/reviews/byProperty', null, { property_id: PROPERTY });
    const shown = publicView.data?.items.find((r) => r.review_id === mineReview.review_id);
    check(shown?.response_text === 'Thank you, you are welcome back any time!' && !('guest_id' in shown), 'the listing shows the review with the host\'s reply and no guest id');
    const again = await api('review', '/reviews/respond', hostToken, { review_id: mineReview.review_id, response_text: 'Another reply' });
    check(again.status === 409, `a second reply is refused (${again.status})`);

    step('Step 3: a booking request notifies the host, an approval notifies the guest');
    const book = (headers = {}) => api('booking', '/bookings/request', guestToken, { property_id: PROPERTY, check_in: day(40), check_out: day(42), guest_count: 2, guest_message: 'demo-extras' }, { 'Idempotency-Key': randomUUID(), ...headers });
    const req = await book();
    check(req.status === 202, `the request was accepted (${req.status})`);
    reservationIds.push(req.data?.reservation_id);
    const requested = await waitFrame(hostSocket.frames, (f) => f.type === 'notification' && f.payload?.title === 'New booking request' && f.trace_id);
    check(Boolean(requested), 'the host got a live notification: "New booking request"');
    for (let i = 0; i < 40; i++) {
      const [r] = await q('SELECT status FROM reservations WHERE reservation_id = ?', [req.data.reservation_id]);
      if (r?.status === 'REQUESTED') break;
      await sleep(250);
    }
    const approve = await api('booking', '/bookings/approve', hostToken, { reservation_id: req.data.reservation_id }, { 'Idempotency-Key': randomUUID() });
    check(approve.status === 202 || approve.status === 200, `the host approved (${approve.status})`);
    const confirmed = await waitFrame(guestSocket.frames, (f) => f.type === 'notification' && f.payload?.title === 'Booking confirmed');
    check(Boolean(confirmed), 'the guest got a live notification: "Booking confirmed"');
    const gInbox = (await api('notification', '/notifications/list', guestToken, {})).data;
    check(gInbox.items.some((n) => n.title === 'Booking confirmed') && gInbox.unread_count >= 2, `the guest\'s inbox holds both (${gInbox.unread_count} unread)`);
    const all = await api('notification', '/notifications/markAllRead', guestToken, {});
    check(all.data?.unread_count === 0, 'mark all read clears the guest\'s count');

    step('Step 4: the host blocks the guest');
    const blocked = await api('booking', '/blocks/add', hostToken, { guest_id: guestId, reason: 'demo-extras' });
    check(blocked.status === 201, `the host blocked the guest (${blocked.status})`);
    const refused = await book();
    check(refused.status === 403 && refused.error?.code === 'GUEST_BLOCKED', `a booking request is refused (${refused.status} ${refused.error?.code})`);
    const talk = await api('messaging', '/threads/open', guestToken, { property_id: PROPERTY });
    check(talk.status === 403 && talk.error?.code === 'GUEST_BLOCKED', `starting a conversation is refused (${talk.status} ${talk.error?.code})`);
    const list = await api('booking', '/blocks/list', hostToken, {});
    check(list.data?.items.some((b) => b.guest_id === guestId), 'the host sees the guest in the blocked list');
    const guestTriesBlock = await api('booking', '/blocks/add', guestToken, { guest_id: 'gst_0001' });
    check(guestTriesBlock.status === 403, 'a guest cannot block anyone');
    const lifted = await api('booking', '/blocks/remove', hostToken, { guest_id: guestId });
    check(lifted.data?.was_blocked === true, 'the host lifted the block');
    const talkAgain = await api('messaging', '/threads/open', guestToken, { property_id: PROPERTY });
    check(talkAgain.status === 201 || talkAgain.status === 200, `the guest can start a conversation again (${talkAgain.status})`);

    step('Step 5: saved stays');
    const save = await api('property', '/properties/save', guestToken, { property_id: PROPERTY, saved: true });
    check(save.data?.saved === true, 'saved the listing');
    check((await api('property', '/properties/isSaved', guestToken, { property_id: PROPERTY })).data?.saved === true, 'the heart is filled after a reload');
    const savedList = await api('property', '/properties/saved', guestToken, {});
    check(savedList.data?.total === 1 && savedList.data.items[0].property_id === PROPERTY, 'the saved list shows it');
    await api('property', '/properties/save', guestToken, { property_id: PROPERTY, saved: false });
    check((await api('property', '/properties/saved', guestToken, {})).data?.total === 0, 'removing it empties the list');

    step('Step 6: change the password');
    const wrong = await api('user', '/auth/password/change', guestToken, { current_password: 'not-the-password', new_password: NEW_PASSWORD });
    check(wrong.status === 400, `a wrong current password is refused (${wrong.status})`);
    const changed = await api('user', '/auth/password/change', guestToken, { current_password: OLD_PASSWORD, new_password: NEW_PASSWORD });
    check(changed.status === 200, 'the password was changed');
    const oldLogin = await api('user', '/auth/login', null, { email: EMAIL, password: OLD_PASSWORD, role: 'guest' });
    check(oldLogin.status === 401, 'the old password no longer works');
    login = await api('user', '/auth/login', null, { email: EMAIL, password: NEW_PASSWORD, role: 'guest' });
    check(login.status === 200, 'the new password works');
    guestToken = login.data?.token || guestToken;


    step('Step 7: the host reviews the guest');
    const reviewGuest = await api('review', '/guestReviews/create', hostToken, { reservation_id: stayId, rating: 5, review_text: 'Polite, tidy and easy to talk to. demo-extras' });
    check(reviewGuest.status === 201, `the host reviewed the guest (${reviewGuest.status})`);
    const told = await waitFrame(guestSocket.frames, (f) => f.type === 'notification' && f.payload?.title === 'Your host reviewed you');
    check(Boolean(told), 'the guest got a live notification: "Your host reviewed you"');
    const ownRating = await api('review', '/guestReviews/byGuest', guestToken, {});
    check(ownRating.data?.review_count === 1 && ownRating.data.average_rating === 5, 'the guest reads their rating (5 from 1 review)');
    const hostSeesRating = await api('review', '/guestReviews/byGuest', hostToken, { guest_id: guestId });
    check(hostSeesRating.data?.review_count === 1, 'a host can see the guest\'s rating before answering a request');
    check((await api('review', '/guestReviews/create', hostToken, { reservation_id: stayId, rating: 4, review_text: 'A second review of the same stay.' })).status === 409, 'a second review of the same stay is refused');
    check((await api('review', '/guestReviews/create', guestToken, { reservation_id: stayId, rating: 5, review_text: 'A guest cannot review a guest.' })).status === 403, 'a guest cannot write a guest review');
    check(!(await api('review', '/reviews/byProperty', null, { property_id: PROPERTY })).data.items.some((r) => r.review_text.includes('Polite, tidy')), 'it never appears among the listing\'s reviews');

    step('Step 8: notification choices');
    const before = await api('notification', '/notifications/preferences', guestToken, {});
    check(before.data?.message === true && before.data.review === true, 'everything is on at first');
    const off = await api('notification', '/notifications/preferences/set', guestToken, { message: false });
    check(off.data?.message === false, 'messages switched off');
    check((await api('notification', '/notifications/preferences/set', guestToken, { booking: false })).status === 400, 'booking updates cannot be switched off');
    const threadId = talkAgain.data?.thread_id;
    const hostSays = (text) => api('messaging', '/messages/send', hostToken, { thread_id: threadId, message_text: text, client_message_id: randomUUID() });
    check((await hostSays('Hello, first message (demo-extras)')).status === 201, 'the host wrote to the guest');
    await sleep(2000);
    const quiet = (await api('notification', '/notifications/list', guestToken, { limit: 50 })).data;
    check(!quiet.items.some((n) => n.kind === 'message'), 'no message notification was kept while messages are off');
    await api('notification', '/notifications/preferences/set', guestToken, { message: true });
    await hostSays('Hello again (demo-extras)');
    const loud = await waitFrame(guestSocket.frames, (f) => f.type === 'notification' && f.payload?.kind === 'message');
    check(Boolean(loud), 'switched back on, the next message notifies the guest');

    step('Step 9: forgot password');
    const unknown = await api('user', '/auth/password/forgot', null, { email: `nobody.${Date.now()}@demo.invalid` });
    const known = await api('user', '/auth/password/forgot', null, { email: EMAIL, role: 'guest' });
    check(unknown.status === 202 && known.status === 202 && JSON.stringify(unknown.data) === JSON.stringify(known.data), 'the answer is the same for a known and an unknown email');
    let mail = null;
    for (let i = 0; i < 30 && !mail; i++) { mail = await mongo.collection('outbox_emails').findOne({ to: EMAIL, kind: 'password_reset' }); if (!mail) await sleep(200); }
    check(Boolean(mail), 'the email was queued (simulated), only for the real account');
    const token = mail && /token=([0-9a-f]{64})/.exec(mail.text)?.[1];
    check(Boolean(token), 'the email holds a reset link with a token');
    const THIRD = 'demo-third-password-3';
    check((await api('user', '/auth/password/reset', null, { token, new_password: 'short' })).status === 400, 'a weak password is refused and the link is not used up');
    const reset = await api('user', '/auth/password/reset', null, { token, new_password: THIRD });
    check(reset.status === 200, 'the link reset the password');
    check((await api('user', '/auth/password/reset', null, { token, new_password: 'demo-fourth-password-4' })).status === 400, 'the same link fails the second time');
    check((await api('user', '/auth/login', null, { email: EMAIL, password: NEW_PASSWORD, role: 'guest' })).status === 401, 'the earlier password no longer works');
    login = await api('user', '/auth/login', null, { email: EMAIL, password: THIRD, role: 'guest' });
    check(login.status === 200, 'the new password works');
    guestToken = login.data?.token || guestToken;

    step('Step 10: changing the dates of a confirmed stay');
    const stayRes = req.data.reservation_id;
    const ask = (from, to) => api('booking', '/bookings/change/request', guestToken, { reservation_id: stayRes, check_in: day(from), check_out: day(to) }, { 'Idempotency-Key': randomUUID() });
    const moved = await ask(50, 52);
    check(moved.status === 202, `the guest asked to move the stay (${moved.status})`);
    const heard = await waitFrame(hostSocket.frames, (f) => f.type === 'notification' && f.payload?.title === 'Date change requested');
    check(Boolean(heard), 'the host got a live notification: "Date change requested"');
    let pendingList = null;
    for (let i = 0; i < 30 && !pendingList?.length; i++) { pendingList = (await api('booking', '/bookings/change/pending', hostToken, { property_id: PROPERTY })).data?.items.filter((c) => c.reservation_id === stayRes); if (!pendingList?.length) await sleep(250); }
    check(pendingList?.length === 1 && pendingList[0].new_check_in === day(50), 'the host sees the open request');
    check((await ask(60, 62)).status === 409, 'a second request while one is open is refused');
    const accept = await api('booking', '/bookings/change/decide', hostToken, { change_id: pendingList[0].change_id, decision: 'approve' }, { 'Idempotency-Key': randomUUID() });
    check(accept.status === 202, 'the host accepted');
    const done = await waitFrame(guestSocket.frames, (f) => f.type === 'notification' && f.payload?.title === 'New dates confirmed');
    check(Boolean(done), 'the guest got a live notification: "New dates confirmed"');
    const [stayNow] = await q('SELECT check_in, check_out FROM reservations WHERE reservation_id = ?', [stayRes]);
    check(stayNow.check_in === day(50) && stayNow.check_out === day(52), 'the stay now has the new dates');
    const heldNights = (await q('SELECT night FROM reservation_nights WHERE reservation_id = ? ORDER BY night', [stayRes])).map((n) => n.night);
    check(JSON.stringify(heldNights) === JSON.stringify([day(50), day(51)]), 'it holds exactly the new nights, none of the old ones');

    const second = await ask(60, 62);
    let second_id = second.data?.change_id;
    for (let i = 0; i < 30; i++) { const r = (await api('booking', '/bookings/change/byReservation', guestToken, { reservation_id: stayRes })).data?.items.find((c) => c.change_id === second_id); if (r) break; await sleep(250); }
    await api('booking', '/bookings/change/decide', hostToken, { change_id: second_id, decision: 'decline', reason: 'Booked by friends (demo-extras)' }, { 'Idempotency-Key': randomUUID() });
    const declinedNote = await waitFrame(guestSocket.frames, (f) => f.type === 'notification' && f.payload?.title === 'Date change declined');
    check(Boolean(declinedNote), 'a declined request tells the guest, the reason included');
    const [afterDecline] = await q('SELECT check_in FROM reservations WHERE reservation_id = ?', [stayRes]);
    check(afterDecline.check_in === day(50), 'the stay kept its dates');

    const third = await ask(70, 72);
    for (let i = 0; i < 30; i++) { const r = (await api('booking', '/bookings/change/byReservation', guestToken, { reservation_id: stayRes })).data?.items.find((c) => c.change_id === third.data?.change_id); if (r) break; await sleep(250); }
    const withdraw = await api('booking', '/bookings/change/decide', guestToken, { change_id: third.data?.change_id, decision: 'cancel' }, { 'Idempotency-Key': randomUUID() });
    check(withdraw.status === 202, 'the guest withdrew a request');
    check(Boolean(await waitFrame(hostSocket.frames, (f) => f.type === 'notification' && f.payload?.title === 'Date change withdrawn')), 'the host is told it was withdrawn');
    const [afterWithdraw] = await q('SELECT check_in FROM reservations WHERE reservation_id = ?', [stayRes]);
    check(afterWithdraw.check_in === day(50), 'the stay kept its dates');

    step('Step 11: listing photos');
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    const pngUrl = `data:image/png;base64,${PNG}`;
    const jpegUrl = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64')}`;
    const addPhoto = (image, token = hostToken) => api('property', '/properties/photos/add', token, { property_id: PROPERTY, image });
    const photoA = await addPhoto(pngUrl);
    check(photoA.status === 201 && photoA.data?.position === 0, `the host added a photo, it is the cover (${photoA.status} ${photoA.error?.code || ''} ${photoA.error?.message || ''})`);
    const photoB = await addPhoto(jpegUrl);
    check(photoB.status === 201 && photoB.data?.position === 1, 'a second photo goes after it');
    const listingNow = await api('property', '/properties/get', null, { property_id: PROPERTY });
    check(listingNow.data?.photos.length === 2, 'the listing page gets both photos');
    // Filter on the listing's own price so it is on the first page even with the 10,000-listing dataset
    const price = listingNow.data.nightly_price;
    const searchedNow = await api('property', '/properties/search', null, { location: { city: listingNow.data.address.city }, price_min: price, price_max: price, page_size: 50 });
    const card = searchedNow.data?.items.find((i) => i.property_id === PROPERTY);
    check(card?.cover_photo_url === photoA.data.url, 'the search card shows the cover (the cached search was cleared)');
    const imgRes = await fetch(`${GATEWAY}${photoA.data.url}`);
    check(imgRes.status === 200 && imgRes.headers.get('content-type') === 'image/png', 'anyone can read the picture without a login, as the right type');
    check(imgRes.headers.get('x-content-type-options') === 'nosniff' && /immutable/.test(imgRes.headers.get('cache-control') || ''), 'it is never sniffed or run as something else, and it can be cached');
    check(Buffer.from(await imgRes.arrayBuffer()).equals(Buffer.from(PNG, 'base64')), 'the bytes are exactly what was uploaded');
    check((await fetch(`${GATEWAY}${photoA.data.url}`, { headers: { 'If-None-Match': `"${photoA.data.url.split('/').pop()}"` } })).status === 304, 'a repeat visit gets 304 Not Modified');
    const reorderedNow = await api('property', '/properties/photos/reorder', hostToken, { property_id: PROPERTY, photo_ids: [photoB.data.photo_id, photoA.data.photo_id] });
    check(reorderedNow.data?.photos[0].photo_id === photoB.data.photo_id, 'making the second photo the cover moves it first');
    check((await addPhoto(`data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}`)).status === 400, 'SVG is refused (it can carry scripts)');
    check((await addPhoto(`data:image/jpeg;base64,${PNG}`)).status === 400, 'a PNG pretending to be a JPEG is refused');
    check((await addPhoto(`data:image/png;base64,${Buffer.from('plain text, not an image').toString('base64')}`)).status === 400, 'a text file renamed to an image is refused');
    check((await addPhoto(pngUrl, guestToken)).status === 403, 'a guest cannot add photos to a listing');
    check((await addPhoto(pngUrl, null)).status === 401, 'nobody without a login can add photos');
    const otherHost = jwt.sign({ sub: 'hst_0002', role: 'host' }, JWT_SECRET, { expiresIn: '5m' });
    check((await addPhoto(pngUrl, otherHost)).status === 403, 'another host cannot add photos to this listing');
    for (let i = 0; i < 8; i++) await addPhoto(pngUrl);
    const eleventh = await addPhoto(pngUrl);
    check(eleventh.status === 409 && eleventh.error?.code === 'PHOTO_LIMIT', 'the eleventh photo is refused: ten is the limit');
    const photosLeft = await api('property', '/properties/photos/list', hostToken, { property_id: PROPERTY });
    for (const p of photosLeft.data.photos) await api('property', '/properties/photos/remove', hostToken, { property_id: PROPERTY, photo_id: p.photo_id });
    check((await api('property', '/properties/photos/list', hostToken, { property_id: PROPERTY })).data?.photos.length === 0, 'removing the photos leaves the listing as it was');
    check((await fetch(`${GATEWAY}${photoA.data.url}`)).status === 404, 'a removed photo is gone');

    step('Step 12: the host\'s own notifications are private');
    const hostSees = await hostInbox({ limit: 50 });
    check(hostSees.items.every((n) => n.user_id === HOST), 'the host only sees notifications addressed to the host');
  } finally {
    await cleanup().catch((e) => console.error('cleanup problem:', e.message));
  }

  console.log(failed === 0 ? '\nAll checks passed.' : `\n${failed} check(s) failed.`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(1); });
