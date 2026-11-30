process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const { createApp, logger, validateEnvelope } = require('@airbnb/common');
const { buildRouter } = require('../src/routes');
const { toApi } = require('../src/models/review');

// ---------------------------------------------------------------- fakes
// In-memory repo with the same interface as src/models/review.js.
function fakeRepo({ reservations = [], mongoDown = false } = {}) {
  const resv = new Map(reservations.map((x) => [x.reservation_id, x]));
  const docs = new Map(); // review_id -> doc
  const down = () => { if (mongoDown) throw new Error('mongo down'); };
  return {
    docs,
    toApi,
    async findReservation(id) { return resv.get(id) || null; },
    async insert(doc) {
      down();
      const existing = [...docs.values()].find((d) => d.reservation_id === doc.reservation_id);
      if (existing) return { inserted: false, existing: { ...existing } };
      docs.set(doc.review_id, { ...doc });
      return { inserted: true };
    },
    async markPublished(id, field = 'event_published') { docs.get(id)[field] = true; },
    async findById(id) { down(); return docs.has(id) ? { ...docs.get(id) } : null; },
    async listByProperty(pid, { page, pageSize, sort }) {
      const newest = (a, b) => b.created_datetime.localeCompare(a.created_datetime);
      const order = { newest, rating_desc: (a, b) => b.rating - a.rating || newest(a, b), rating_asc: (a, b) => a.rating - b.rating || newest(a, b) };
      const all = [...docs.values()].filter((d) => d.property_id === pid).sort(order[sort]);
      const avg = all.length ? Math.round((all.reduce((s, d) => s + d.rating, 0) / all.length) * 100) / 100 : null;
      return { items: all.slice((page - 1) * pageSize, page * pageSize), review_count: all.length, average_rating: avg };
    },
    async listByHost(hid, { page, pageSize, answered }) {
      const all = [...docs.values()].filter((d) => d.host_id === hid);
      const shown = all
        .filter((d) => (answered === 'yes' ? d.response_text : answered === 'no' ? !d.response_text : true))
        .sort((a, b) => b.created_datetime.localeCompare(a.created_datetime));
      const avg = all.length ? Math.round((all.reduce((t, d) => t + d.rating, 0) / all.length) * 100) / 100 : null;
      return {
        items: shown.slice((page - 1) * pageSize, page * pageSize),
        matching: shown.length,
        review_count: all.length,
        average_rating: avg,
        unanswered: all.filter((d) => !d.response_text).length,
      };
    },
    async propertyTitles(ids) { return new Map(ids.map((id) => [id, 'Loft'])); },
    guestDocs: new Map(),
    async insertGuestReview(doc) {
      const existing = [...this.guestDocs.values()].find((d) => d.reservation_id === doc.reservation_id);
      if (existing) return { inserted: false, existing: { ...existing } };
      this.guestDocs.set(doc.review_id, { ...doc });
      return { inserted: true };
    },
    async markGuestReviewPublished(id) { this.guestDocs.get(id).event_published = true; },
    async listByGuest(gid, { page, pageSize }) {
      const all = [...this.guestDocs.values()].filter((d) => d.guest_id === gid).sort((a, b) => b.created_datetime.localeCompare(a.created_datetime));
      const avg = all.length ? Math.round((all.reduce((t, d) => t + d.rating, 0) / all.length) * 100) / 100 : null;
      return { items: all.slice((page - 1) * pageSize, page * pageSize), review_count: all.length, average_rating: avg };
    },
    async reviewedByHost(hid, ids) { return [...this.guestDocs.values()].filter((d) => d.host_id === hid && ids.includes(d.reservation_id)).map((d) => d.reservation_id); },
    async hostNames(ids) { return new Map(ids.map((id) => [id, 'Maya'])); },
    async setResponse(id, text) {
      const d = docs.get(id);
      if (!d || d.response_text) return null;
      d.response_text = text;
      d.response_datetime = new Date().toISOString();
      return { ...d };
    },
    async guestFirstNames(ids) { return new Map(ids.map((id) => [id, 'Ana'])); },
    async propertyExists(pid) { return pid === 'prp_1' ? 'active' : null; },
  };
}

function fakeBus({ fail = false } = {}) {
  const sent = [];
  const bus = {
    sent,
    fail,
    publish: async (topic, env, key) => {
      if (bus.fail) throw new Error('broker down');
      const check = validateEnvelope(env, topic);
      if (!check.valid) throw new Error(check.errors.join('; '));
      sent.push({ topic, env, key });
    },
  };
  return bus;
}

async function start(deps) {
  const app = createApp({ name: 'review-test', logger });
  app.use(buildRouter(deps));
  app.finalize();
  const server = app.listen(0);
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

const GUEST = { 'X-User-Id': 'gst_1', 'X-User-Role': 'guest' };
const OTHER_GUEST = { 'X-User-Id': 'gst_2', 'X-User-Role': 'guest' };
const HOST = { 'X-User-Id': 'hst_1', 'X-User-Role': 'host' };
const OTHER_HOST = { 'X-User-Id': 'hst_2', 'X-User-Role': 'host' };

const call = async (base, path, body, headers = {}) => {
  const res = await fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const RESERVATIONS = [
  { reservation_id: 'res_done', property_id: 'prp_1', guest_id: 'gst_1', host_id: 'hst_1', status: 'COMPLETED' },
  { reservation_id: 'res_done2', property_id: 'prp_1', guest_id: 'gst_2', host_id: 'hst_1', status: 'COMPLETED' },
  { reservation_id: 'res_upcoming', property_id: 'prp_1', guest_id: 'gst_1', host_id: 'hst_1', status: 'CONFIRMED' },
];

const review = (over = {}) => ({
  reservation_id: 'res_done',
  rating: 4,
  review_text: 'Lovely place, quiet street and a great kitchen.',
  sub_ratings: { cleanliness: 5, accuracy: 4, communication: 5, location: 4, value: 4 },
  ...over,
});

async function withService(opts, fn) {
  const repo = fakeRepo({ reservations: RESERVATIONS, ...opts.repo });
  const bus = fakeBus(opts.bus);
  const { server, base } = await start({ repo, bus });
  try {
    await fn({ base, repo, bus });
  } finally {
    server.close();
  }
}

// ---------------------------------------------------------------- create
test('create: guest reviews a completed stay -> 201, stored with property_id + rating, review.created published', () =>
  withService({}, async ({ base, repo, bus }) => {
    const { status, body } = await call(base, '/reviews/create', review(), { ...GUEST, 'X-Trace-Id': '7d3f8a2e-4b1c-4e9a-9f6d-2c8b1a0e5f37' });
    assert.strictEqual(status, 201);
    assert.match(body.data.review_id, /^rev_/);
    assert.strictEqual(body.data.property_id, 'prp_1');
    assert.strictEqual(body.data.rating, 4);
    assert.strictEqual(body.data.response_text, null);
    assert.strictEqual(body.data.guest_id, 'gst_1');
    assert.strictEqual(body.data.host_id, 'hst_1');
    assert.strictEqual('_id' in body.data, false);

    const stored = repo.docs.get(body.data.review_id);
    assert.strictEqual(stored.property_id, 'prp_1');
    assert.strictEqual(stored.host_id, 'hst_1');
    assert.strictEqual(stored.rating, 4);
    assert.strictEqual(stored.event_published, true);

    assert.strictEqual(bus.sent.length, 1);
    const { topic, env, key } = bus.sent[0];
    assert.strictEqual(topic, 'review.created');
    assert.strictEqual(key, 'prp_1');
    assert.strictEqual(env.trace_id, '7d3f8a2e-4b1c-4e9a-9f6d-2c8b1a0e5f37');
    assert.strictEqual(env.actor_id, 'gst_1');
    // exactly the API doc §10 payload
    assert.deepStrictEqual(env.payload, {
      review_id: body.data.review_id, reservation_id: 'res_done', property_id: 'prp_1', host_id: 'hst_1', rating: 4,
    });
  }));

test('create: second review of the same stay -> 409 ALREADY_REVIEWED, nothing new published', () =>
  withService({}, async ({ base, bus }) => {
    await call(base, '/reviews/create', review(), GUEST);
    const { status, body } = await call(base, '/reviews/create', review({ rating: 1 }), GUEST);
    assert.strictEqual(status, 409);
    assert.strictEqual(body.error.code, 'ALREADY_REVIEWED');
    assert.strictEqual(body.error.message, 'This reservation already has a review.');
    assert.strictEqual(bus.sent.length, 1);
  }));

test('create: stay not completed yet -> 422', () =>
  withService({}, async ({ base, bus }) => {
    const { status, body } = await call(base, '/reviews/create', review({ reservation_id: 'res_upcoming' }), GUEST);
    assert.strictEqual(status, 422);
    assert.strictEqual(body.error.code, 'BUSINESS_RULE_VIOLATION');
    assert.strictEqual(body.error.message, 'You can review a stay after checkout.');
    assert.strictEqual(bus.sent.length, 0);
  }));

test('create: someone else\'s stay -> 403, unknown reservation -> 404', () =>
  withService({}, async ({ base, bus }) => {
    const other = await call(base, '/reviews/create', review(), OTHER_GUEST);
    assert.strictEqual(other.status, 403);
    assert.strictEqual(other.body.error.code, 'FORBIDDEN');
    const unknown = await call(base, '/reviews/create', review({ reservation_id: 'res_nope' }), GUEST);
    assert.strictEqual(unknown.status, 404);
    assert.strictEqual(bus.sent.length, 0);
  }));

test('create: validation and roles', () =>
  withService({}, async ({ base }) => {
    const short = await call(base, '/reviews/create', review({ review_text: 'too short' }), GUEST);
    assert.strictEqual(short.status, 400);
    assert.strictEqual(short.body.error.details[0].field, 'review_text');
    const badRating = await call(base, '/reviews/create', review({ rating: 6 }), GUEST);
    assert.strictEqual(badRating.status, 400);
    const extra = await call(base, '/reviews/create', review({ property_id: 'prp_9' }), GUEST);
    assert.strictEqual(extra.status, 400);
    const host = await call(base, '/reviews/create', review(), HOST);
    assert.strictEqual(host.status, 403);
    const anon = await call(base, '/reviews/create', review());
    assert.strictEqual(anon.status, 401);
  }));

test('create: Kafka down -> 503 retryable; the retry publishes the saved review without a duplicate', () =>
  withService({ bus: { fail: true } }, async ({ base, repo, bus }) => {
    const first = await call(base, '/reviews/create', review(), GUEST);
    assert.strictEqual(first.status, 503);
    assert.strictEqual(first.body.error.retryable, true);
    assert.strictEqual(repo.docs.size, 1);

    bus.fail = false;
    const retry = await call(base, '/reviews/create', review(), GUEST);
    assert.strictEqual(retry.status, 200);
    assert.strictEqual(repo.docs.size, 1);
    assert.strictEqual(bus.sent.length, 1);
    assert.strictEqual(bus.sent[0].env.payload.review_id, retry.body.data.review_id);

    const again = await call(base, '/reviews/create', review(), GUEST);
    assert.strictEqual(again.status, 409);
  }));

test('create: MongoDB down -> 503 DEPENDENCY_UNAVAILABLE', () =>
  withService({ repo: { mongoDown: true } }, async ({ base }) => {
    const { status, body } = await call(base, '/reviews/create', review(), GUEST);
    assert.strictEqual(status, 503);
    assert.strictEqual(body.error.code, 'DEPENDENCY_UNAVAILABLE');
  }));

// ---------------------------------------------------------------- get / byProperty
test('get: public, guest_first_name only (no guest_id or reservation_id); unknown -> 404', () =>
  withService({}, async ({ base }) => {
    const created = await call(base, '/reviews/create', review(), GUEST);
    const { status, body } = await call(base, '/reviews/get', { review_id: created.body.data.review_id });
    assert.strictEqual(status, 200);
    assert.strictEqual(body.data.rating, 4);
    assert.strictEqual(body.data.guest_first_name, 'Ana');
    assert.strictEqual(body.data.response_text, null);
    assert.strictEqual('guest_id' in body.data, false);
    assert.strictEqual('reservation_id' in body.data, false);
    assert.strictEqual('event_published' in body.data, false);

    const missing = await call(base, '/reviews/get', { review_id: 'rev_nope' });
    assert.strictEqual(missing.status, 404);
  }));

test('byProperty: newest first by default, paged, with average_rating and review_count; unknown property -> 404', () =>
  withService({}, async ({ base }) => {
    await call(base, '/reviews/create', review({ rating: 5 }), GUEST);
    await new Promise((r) => setTimeout(r, 5));
    await call(base, '/reviews/create', review({ reservation_id: 'res_done2', rating: 2 }), OTHER_GUEST);

    const { status, body } = await call(base, '/reviews/byProperty', { property_id: 'prp_1', page_size: 1 });
    assert.strictEqual(status, 200);
    assert.strictEqual(body.data.total, 2);
    assert.strictEqual(body.data.review_count, 2);
    assert.strictEqual(body.data.sort, 'newest');
    assert.strictEqual(body.data.page, 1);
    assert.strictEqual(body.data.page_size, 1);
    assert.strictEqual(body.data.average_rating, 3.5);
    assert.strictEqual(body.data.items.length, 1);
    assert.strictEqual(body.data.items[0].rating, 2); // newest
    assert.strictEqual('guest_id' in body.data.items[0], false);
    assert.strictEqual(body.data.items[0].guest_first_name, 'Ana');

    const page2 = await call(base, '/reviews/byProperty', { property_id: 'prp_1', page: 2, page_size: 1 });
    assert.strictEqual(page2.body.data.items[0].rating, 5);

    const unknown = await call(base, '/reviews/byProperty', { property_id: 'prp_nope' });
    assert.strictEqual(unknown.status, 404);
    const tooBig = await call(base, '/reviews/byProperty', { property_id: 'prp_1', page_size: 101 });
    assert.strictEqual(tooBig.status, 400);
    const badSort = await call(base, '/reviews/byProperty', { property_id: 'prp_1', sort: 'oldest' });
    assert.strictEqual(badSort.status, 400);
  }));

test('byProperty: rating_desc / rating_asc order; default page_size is 20', () =>
  withService({}, async ({ base }) => {
    await call(base, '/reviews/create', review({ rating: 2 }), GUEST);
    await new Promise((r) => setTimeout(r, 5));
    await call(base, '/reviews/create', review({ reservation_id: 'res_done2', rating: 5 }), OTHER_GUEST);

    const desc = await call(base, '/reviews/byProperty', { property_id: 'prp_1', sort: 'rating_desc' });
    assert.deepStrictEqual(desc.body.data.items.map((x) => x.rating), [5, 2]);
    assert.strictEqual(desc.body.data.page_size, 20);
    const asc = await call(base, '/reviews/byProperty', { property_id: 'prp_1', sort: 'rating_asc' });
    assert.deepStrictEqual(asc.body.data.items.map((x) => x.rating), [2, 5]);
  }));

// ---------------------------------------------------------------- respond
test('respond: listing host answers once -> 200, review.responded published', () =>
  withService({}, async ({ base, bus }) => {
    const created = await call(base, '/reviews/create', review(), GUEST);
    const id = created.body.data.review_id;
    const { status, body } = await call(base, '/reviews/respond', { review_id: id, response_text: 'Thanks for staying!' }, HOST);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.data.response_text, 'Thanks for staying!');
    assert.ok(body.data.response_datetime.endsWith('Z'));
    const ev = bus.sent.find((s) => s.topic === 'review.responded');
    assert.ok(ev);
    assert.strictEqual(ev.env.actor_type, 'host');
    // API doc §10 payload, plus the guest so the notification centre can tell them
    assert.deepStrictEqual(ev.env.payload, { review_id: id, property_id: 'prp_1', host_id: 'hst_1', guest_id: 'gst_1' });

    const twice = await call(base, '/reviews/respond', { review_id: id, response_text: 'Again' }, HOST);
    assert.strictEqual(twice.status, 409);
    assert.strictEqual(twice.body.error.code, 'INVALID_STATE_TRANSITION');
  }));

test('respond: another host -> 403, guest -> 403, unknown review -> 404, empty or over 1000 characters -> 400', () =>
  withService({}, async ({ base }) => {
    const created = await call(base, '/reviews/create', review(), GUEST);
    const id = created.body.data.review_id;
    assert.strictEqual((await call(base, '/reviews/respond', { review_id: id, response_text: 'Hi' }, OTHER_HOST)).status, 403);
    assert.strictEqual((await call(base, '/reviews/respond', { review_id: id, response_text: 'Hi' }, GUEST)).status, 403);
    assert.strictEqual((await call(base, '/reviews/respond', { review_id: 'rev_nope', response_text: 'Hi' }, HOST)).status, 404);
    assert.strictEqual((await call(base, '/reviews/respond', { review_id: id, response_text: '   ' }, HOST)).status, 400);
    assert.strictEqual((await call(base, '/reviews/respond', { review_id: id, response_text: 'x'.repeat(1001) }, HOST)).status, 400);
    assert.strictEqual((await call(base, '/reviews/respond', { review_id: id, response_text: 'x'.repeat(1000) }, HOST)).status, 200);
  }));

test('respond: Kafka down still saves the answer -> 200', () =>
  withService({}, async ({ base, bus, repo }) => {
    const created = await call(base, '/reviews/create', review(), GUEST);
    bus.fail = true;
    const { status } = await call(base, '/reviews/respond', { review_id: created.body.data.review_id, response_text: 'Thank you!' }, HOST);
    assert.strictEqual(status, 200);
    assert.strictEqual(repo.docs.get(created.body.data.review_id).response_text, 'Thank you!');
  }));

// Reviews for a host
test('byHost: a host sees every review on their listings with the guest id, the title and what still needs a reply', () =>
  withService({}, async ({ base }) => {
    const created = await call(base, '/reviews/create', review(), GUEST);
    const id = created.body.data.review_id;

    const first = await call(base, '/reviews/byHost', {}, HOST);
    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.body.data.review_count, 1);
    assert.strictEqual(first.body.data.unanswered, 1);
    assert.strictEqual(first.body.data.items[0].guest_id, 'gst_1');
    assert.strictEqual(first.body.data.items[0].property_title, 'Loft');
    assert.strictEqual(first.body.data.items[0].guest_first_name, 'Ana');

    await call(base, '/reviews/respond', { review_id: id, response_text: 'Thanks for staying!' }, HOST);
    const after = await call(base, '/reviews/byHost', {}, HOST);
    assert.strictEqual(after.body.data.unanswered, 0);
    const waiting = await call(base, '/reviews/byHost', { answered: 'no' }, HOST);
    assert.strictEqual(waiting.body.data.items.length, 0);
    assert.strictEqual(waiting.body.data.total, 0, 'the total follows the filter, so paging works on every tab');
    assert.strictEqual((await call(base, '/reviews/byHost', { answered: 'yes' }, HOST)).body.data.total, 1);
    const done = await call(base, '/reviews/byHost', { answered: 'yes' }, HOST);
    assert.strictEqual(done.body.data.items.length, 1);
  }));

test('byHost: another host sees none of it, guests are refused, a host cannot ask for someone else', () =>
  withService({}, async ({ base }) => {
    await call(base, '/reviews/create', review(), GUEST);
    const other = await call(base, '/reviews/byHost', {}, OTHER_HOST);
    assert.strictEqual(other.body.data.review_count, 0);
    assert.strictEqual((await call(base, '/reviews/byHost', {}, GUEST)).status, 403);
    assert.strictEqual((await call(base, '/reviews/byHost', { host_id: 'hst_1' }, OTHER_HOST)).status, 403);
    assert.strictEqual((await call(base, '/reviews/byHost', {}, {})).status, 401);
    assert.strictEqual((await call(base, '/reviews/byHost', { answered: 'maybe' }, HOST)).status, 400);
  }));

// Hosts reviewing guests
const guestReview = (over = {}) => ({ reservation_id: 'res_done', rating: 4, review_text: 'Polite, tidy and left the place clean.', ...over });

test('guest review: the host of a completed stay reviews the guest, and the guest is announced on review.created', () =>
  withService({}, async ({ base, repo, bus }) => {
    const { status, body } = await call(base, '/guestReviews/create', guestReview(), HOST);
    assert.strictEqual(status, 201);
    assert.match(body.data.review_id, /^grv_/);
    assert.strictEqual(body.data.guest_id, 'gst_1');
    assert.strictEqual('event_published' in body.data, false);
    assert.strictEqual(repo.guestDocs.size, 1);
    assert.strictEqual(repo.docs.size, 0, 'a guest review never lands in the listing reviews');

    const ev = bus.sent.find((s) => s.topic === 'review.created');
    assert.strictEqual(ev.env.actor_type, 'host');
    assert.strictEqual(ev.env.payload.review_type, 'guest');
    assert.strictEqual(ev.env.payload.guest_id, 'gst_1');
    assert.strictEqual(ev.env.payload.host_id, 'hst_1');
  }));

test('guest review: once per stay, only the host of that stay, only after it is over, validated', () =>
  withService({}, async ({ base }) => {
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview(), HOST)).status, 201);
    const twice = await call(base, '/guestReviews/create', guestReview(), HOST);
    assert.strictEqual(twice.status, 409);
    assert.strictEqual(twice.body.error.code, 'ALREADY_REVIEWED');
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview(), OTHER_HOST)).status, 403);
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview(), GUEST)).status, 403, 'a guest cannot review a guest');
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview({ reservation_id: 'res_nope' }), HOST)).status, 404);
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview({ rating: 6 }), HOST)).status, 400);
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview({ review_text: 'short' }), HOST)).status, 400);
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview(), {})).status, 401);
  }));

test('guest review: a stay that is not completed yet is refused', () =>
  withService({}, async ({ base }) => {
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview({ reservation_id: 'res_upcoming' }), HOST)).status, 422);
  }));

test('guest review: Kafka down keeps the review, and the same request again announces it without a second one', () =>
  withService({}, async ({ base, repo, bus }) => {
    bus.fail = true;
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview(), HOST)).status, 503);
    assert.strictEqual(repo.guestDocs.size, 1);
    bus.fail = false;
    assert.strictEqual((await call(base, '/guestReviews/create', guestReview(), HOST)).status, 200);
    assert.strictEqual(repo.guestDocs.size, 1);
    assert.strictEqual(bus.sent.filter((s) => s.topic === 'review.created').length, 1);
  }));

test('byGuest: a guest reads what hosts wrote about them, a host reads any guest, a guest cannot read another guest', () =>
  withService({}, async ({ base }) => {
    await call(base, '/guestReviews/create', guestReview({ rating: 5 }), HOST);
    const own = await call(base, '/guestReviews/byGuest', {}, GUEST);
    assert.strictEqual(own.status, 200);
    assert.strictEqual(own.body.data.review_count, 1);
    assert.strictEqual(own.body.data.average_rating, 5);
    assert.strictEqual(own.body.data.items[0].host_name, 'Maya');
    assert.strictEqual('host_id' in own.body.data.items[0], false);
    const asHost = await call(base, '/guestReviews/byGuest', { guest_id: 'gst_1' }, OTHER_HOST);
    assert.strictEqual(asHost.body.data.review_count, 1);
    assert.strictEqual((await call(base, '/guestReviews/byGuest', { guest_id: 'gst_1' }, OTHER_GUEST)).status, 403);
    assert.strictEqual((await call(base, '/guestReviews/byGuest', {}, HOST)).status, 400, 'a host has to say which guest');
  }));

test('reviewed: a host learns which of their stays already have a guest review', () =>
  withService({}, async ({ base }) => {
    await call(base, '/guestReviews/create', guestReview(), HOST);
    const mine = await call(base, '/guestReviews/reviewed', { reservation_ids: ['res_done', 'res_other'] }, HOST);
    assert.deepStrictEqual(mine.body.data.reviewed, ['res_done']);
    const other = await call(base, '/guestReviews/reviewed', { reservation_ids: ['res_done'] }, OTHER_HOST);
    assert.deepStrictEqual(other.body.data.reviewed, []);
    assert.strictEqual((await call(base, '/guestReviews/reviewed', { reservation_ids: [] }, HOST)).status, 400);
  }));
