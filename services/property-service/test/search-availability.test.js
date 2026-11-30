process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const { createApp, logger } = require('@airbnb/common');
const { buildRouter } = require('../src/routes');
const { toApi } = require('../src/models/property');
const { AvailabilityConflict } = require('../src/models/availability');
const { toSql, toMongo, boundingBox } = require('../src/search/filters');
const { searchKey, canonical } = require('../src/cache');

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const HOST = { 'X-User-Id': 'hst_0001', 'X-User-Role': 'host' };
const OTHER_HOST = { 'X-User-Id': 'hst_0002', 'X-User-Role': 'host' };
const GUEST = { 'X-User-Id': 'gst_0001', 'X-User-Role': 'guest' };

// ---------------------------------------------------------------- fakes
const PROPERTY = {
  property_id: 'prp_1', host_id: 'hst_0001', title: 'Loft', status: 'active', nightly_price: '189.00', version: 1,
};

// In-memory photos with the same rules as the real table: positions 0..n-1, a limit of ten, the cover first.
function fakePhotos(calls) {
  const rows = []; // { photo_id, property_id, position, content_type, size_bytes, data }
  let n = 0;
  const forProperty = (pid) => rows.filter((r) => r.property_id === pid).sort((a, b) => a.position - b.position);
  const renumber = (pid) => forProperty(pid).forEach((r, i) => { r.position = i; });
  calls.photoRows = rows;
  return {
    async list(pid) { return forProperty(pid).map(({ data, ...meta }) => meta); },
    async covers(ids) { return new Map(rows.filter((r) => ids.includes(r.property_id) && r.position === 0).map((r) => [r.property_id, r.photo_id])); },
    async add(pid, { contentType, data }) {
      if (forProperty(pid).length >= 10) return { added: false, reason: 'LIMIT' };
      const photo = { photo_id: `pho_${++n}`, property_id: pid, position: forProperty(pid).length, content_type: contentType, size_bytes: data.length, data };
      rows.push(photo);
      return { added: true, photo: { photo_id: photo.photo_id, position: photo.position, content_type: contentType, size_bytes: data.length } };
    },
    async findData(id) { return rows.find((r) => r.photo_id === id) || null; },
    async remove(pid, id) {
      const i = rows.findIndex((r) => r.property_id === pid && r.photo_id === id);
      if (i < 0) return false;
      rows.splice(i, 1);
      renumber(pid);
      return true;
    },
    async reorder(pid, ids) {
      const mine = forProperty(pid);
      if (mine.length !== ids.length || !ids.every((id) => mine.some((r) => r.photo_id === id))) return false;
      ids.forEach((id, i) => { mine.find((r) => r.photo_id === id).position = i; });
      return true;
    },
  };
}

function deps(over = {}) {
  const calls = { search: [], saved: [], published: [], invalidated: [], blocks: [] };
  const d = {
    calls,
    bus: { publish: async (topic, env, key) => calls.published.push({ topic, env, key }) },
    repo: {
      toApi,
      findByIdAnyStatus: async (id) => (id === 'prp_1' ? { ...PROPERTY } : id === 'prp_gone' ? { ...PROPERTY, property_id: id, status: 'deleted' } : null),
    },
    strategies: {
      mysql: async (f, opts) => { calls.search.push({ strategy: 'mysql', f, opts }); return { items: [{ property_id: 'prp_1' }], total: 1, page: f.page, page_size: f.page_size }; },
      mongo: async (f, opts) => { calls.search.push({ strategy: 'mongo', f, opts }); return { items: [], total: 0, page: f.page, page_size: f.page_size }; },
    },
    cache: {
      cachedSearch: async (strategy, body, compute, { bypass }) => ({ result: await compute(), cache: bypass ? 'BYPASS' : 'MISS' }),
      cachedCalendar: async (id, compute) => ({ result: await compute(), cache: 'MISS' }),
      invalidateProperty: async (id) => { calls.invalidated.push(id); return true; },
    },
    saved: {
      setSaved: async (guest, id, saved) => { calls.saved.push({ guest, id, saved }); return true; },
      isSaved: async (guest, id) => guest === 'gst_0001' && id === 'prp_1',
      listSaved: async (guest, { page, pageSize }) => (guest === 'gst_0001'
        ? { rows: [{ property_id: 'prp_1', title: 'Loft', nightly_price: '189.00', rating: '4.70', review_count: 58, status: 'active', saved_at: '2026-11-29 10:00:00.000' }], total: 1, seen: { page, pageSize } }
        : { rows: [], total: 0 }),
    },
    photos: fakePhotos(calls),
    availability: {
      AvailabilityConflict,
      getCalendar: async (id, from, to) => ({ property_id: id, from, to, availability_version: 3, unavailable: [] }),
      blockDates: async (id, version, start, end) => {
        if (version !== 3) throw new AvailabilityConflict('version', 'Availability changed since you read it.', { currentVersion: 3 });
        if (start === day(60)) throw new AvailabilityConflict('booked', `${start} to ${end} is booked.`);
        calls.blocks.push({ id, start, end });
        return { availability_id: 'avl_1', property_id: id, start_date: start, end_date: end, status: 'blocked', source: 'host', availability_version: 4 };
      },
      unblock: async (id, availabilityId, version) => {
        if (availabilityId !== 'avl_1') throw new AvailabilityConflict('not_found', 'Block not found.');
        return { availability_id: availabilityId, property_id: id, start_date: day(30), end_date: day(32), status: 'open', source: 'host', availability_version: version + 1 };
      },
    },
    ...over,
  };
  return d;
}

async function withServer(fn, over) {
  const d = deps(over);
  const app = createApp({ name: 'property-test', logger });
  app.use(buildRouter(d));
  app.finalize();
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, headers = {}, method = 'POST') => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: method === 'POST' ? JSON.stringify(body) : undefined,
    });
    const raw = Buffer.from(await res.arrayBuffer());
    let parsed = null;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { /* an image, or an empty 304 */ }
    return { status: res.status, body: parsed, raw, headers: res.headers };
  };
  try {
    await fn({ call, calls: d.calls });
  } finally {
    server.close();
  }
}

// ---------------------------------------------------------------- search
test('search: defaults applied, mysql strategy, response reports strategy/cache/took_ms', () => withServer(async ({ call, calls }) => {
  const r = await call('/properties/search', { location: { city: 'San Jose' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.strategy, 'mysql');
  assert.strictEqual(r.body.data.cache, 'MISS');
  assert.strictEqual(r.headers.get('x-cache'), 'MISS');
  assert.ok(typeof r.body.data.took_ms === 'number');
  assert.deepStrictEqual(calls.search[0].f, { location: { city: 'San Jose' }, sort: 'price_asc', page: 1, page_size: 20 });
}));

test('search: X-Search-Strategy picks the strategy; unknown strategy -> 400', () => withServer(async ({ call, calls }) => {
  assert.strictEqual((await call('/properties/search', {}, { 'X-Search-Strategy': 'mongo' })).body.data.strategy, 'mongo');
  assert.strictEqual(calls.search[0].strategy, 'mongo');
  assert.strictEqual((await call('/properties/search', {}, { 'X-Search-Strategy': 'elastic' })).status, 400);
}));

test('search: X-Cache-Mode bypass skips the cache', () => withServer(async ({ call }) => {
  const r = await call('/properties/search', {}, { 'X-Cache-Mode': 'bypass' });
  assert.strictEqual(r.body.data.cache, 'BYPASS');
}));

test('search: date and price rules', () => withServer(async ({ call }) => {
  assert.strictEqual((await call('/properties/search', { check_in: day(10) })).status, 400); // both dates needed
  assert.strictEqual((await call('/properties/search', { check_in: day(10), check_out: day(10) })).status, 400);
  assert.strictEqual((await call('/properties/search', { check_in: day(-3), check_out: day(-1) })).status, 400); // past
  assert.strictEqual((await call('/properties/search', { check_in: day(10), check_out: day(50) })).status, 400); // > 30 nights
  assert.strictEqual((await call('/properties/search', { price_min: 300, price_max: 100 })).status, 400);
  assert.strictEqual((await call('/properties/search', { amenities: ['wifi', 'wifi'] })).status, 400);
  assert.strictEqual((await call('/properties/search', { check_in: day(10), check_out: day(12), guests: 2 })).status, 200);
}));

test('search: a host listing their own properties gets the owner view, never cached', () => withServer(async ({ call, calls }) => {
  const own = await call('/properties/search', { host_id: 'hst_0001' }, HOST);
  assert.strictEqual(own.body.data.cache, 'BYPASS');
  assert.strictEqual(calls.search[0].opts.ownerView, true);
  await call('/properties/search', { host_id: 'hst_0001' }, OTHER_HOST);
  assert.strictEqual(calls.search[1].opts.ownerView, false); // someone else only sees active listings
}));

test('search: publishes one property.searched event for the geo report, keyed by city', () => withServer(async ({ call, calls }) => {
  const r = await call('/properties/search', { location: { city: 'San Jose' }, check_in: day(10), check_out: day(12), guests: 2 });
  assert.strictEqual(r.status, 200);
  await new Promise((done) => setImmediate(done)); // the publish is fire and forget
  const sent = calls.published.filter((p) => p.topic === 'property.searched');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].key, 'San Jose');
  const { payload, entity, actor_type: actorType } = sent[0].env;
  assert.strictEqual(entity.entity_type, 'search');
  assert.strictEqual(actorType, 'system'); // anonymous search
  assert.deepStrictEqual({ ...payload, search_id: undefined }, {
    search_id: undefined, city: 'San Jose', check_in: day(10), check_out: day(12), guests: 2, result_count: 1, strategy: 'mysql', cache: 'MISS',
  });
  await call('/properties/search', {});
  await new Promise((done) => setImmediate(done));
  const anywhere = calls.published.filter((p) => p.topic === 'property.searched')[1];
  assert.strictEqual(anywhere.key, 'any');
  assert.strictEqual(anywhere.env.payload.city, null);
}));

test('search: a host listing their own properties is not counted as a search', () => withServer(async ({ call, calls }) => {
  await call('/properties/search', { host_id: 'hst_0001' }, HOST);
  await new Promise((done) => setImmediate(done));
  assert.strictEqual(calls.published.filter((p) => p.topic === 'property.searched').length, 0);
}));

test('search: Kafka down never fails or slows the search', () => withServer(async ({ call }) => {
  const r = await call('/properties/search', { location: { city: 'Napa' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.total, 1);
}, { bus: { publish: () => new Promise((resolve, reject) => setTimeout(() => reject(new Error('broker down')), 5000).unref()) } }));

test('search: a strategy failure becomes 503 DEPENDENCY_UNAVAILABLE', () => withServer(async ({ call }) => {
  const r = await call('/properties/search', {}, { 'X-Search-Strategy': 'mongo' });
  assert.strictEqual(r.status, 503);
  assert.match(r.body.error.message, /MongoDB/);
}, { strategies: { mongo: async () => { throw new Error('no mongo'); }, mysql: async () => ({}) } }));

// ---------------------------------------------------------------- save
test('save: guest saves -> property.saved published; host token -> 403; deleted -> 410', () => withServer(async ({ call, calls }) => {
  const r = await call('/properties/save', { property_id: 'prp_1', saved: true }, GUEST);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.data, { property_id: 'prp_1', saved: true, changed: true });
  assert.strictEqual(calls.published[0].topic, 'property.saved');
  assert.deepStrictEqual(calls.published[0].env.payload, { property_id: 'prp_1', guest_id: 'gst_0001', saved: true });
  assert.strictEqual((await call('/properties/save', { property_id: 'prp_1', saved: true }, HOST)).status, 403);
  assert.strictEqual((await call('/properties/save', { property_id: 'prp_gone', saved: true }, GUEST)).status, 410);
  assert.strictEqual((await call('/properties/save', { property_id: 'prp_x', saved: true }, GUEST)).status, 404);
}));

test('save: no change (already saved) -> nothing published', () => withServer(async ({ call, calls }) => {
  const r = await call('/properties/save', { property_id: 'prp_1', saved: true }, GUEST);
  assert.strictEqual(r.body.data.changed, false);
  assert.strictEqual(calls.published.length, 0);
}, { saved: { setSaved: async () => false } }));

// ---------------------------------------------------------------- availability
test('availability get: default 90-day window, any signed-in user', () => withServer(async ({ call }) => {
  const r = await call('/properties/availability', { property_id: 'prp_1' }, GUEST);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.availability_version, 3);
  assert.strictEqual(r.body.data.cache, 'MISS');
  assert.strictEqual(r.body.data.to, day(90));
}));

test('availability block: owner succeeds, cache invalidated, availability.changed published', () => withServer(async ({ call, calls }) => {
  const r = await call('/properties/availability',
    { property_id: 'prp_1', action: 'block', start_date: day(30), end_date: day(32), expected_version: 3 }, HOST);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.data.availability_version, 4);
  assert.deepStrictEqual(calls.invalidated, ['prp_1']);
  const ev = calls.published.find((p) => p.topic === 'availability.changed');
  assert.strictEqual(ev.env.payload.status, 'blocked');
  assert.strictEqual(ev.env.payload.availability_version, 4);
}));

test('availability block: stale version -> 409 VERSION_CONFLICT, booked dates -> 409 DATE_CONFLICT', () => withServer(async ({ call, calls }) => {
  const stale = await call('/properties/availability',
    { property_id: 'prp_1', action: 'block', start_date: day(30), end_date: day(32), expected_version: 2 }, HOST);
  assert.strictEqual(stale.status, 409);
  assert.strictEqual(stale.body.error.code, 'VERSION_CONFLICT');
  assert.match(stale.body.error.details[0].issue, /current version is 3/);
  const booked = await call('/properties/availability',
    { property_id: 'prp_1', action: 'block', start_date: day(60), end_date: day(62), expected_version: 3 }, HOST);
  assert.strictEqual(booked.status, 409);
  assert.strictEqual(booked.body.error.code, 'DATE_CONFLICT');
  assert.strictEqual(calls.invalidated.length, 0); // nothing changed, nothing invalidated
}));

test('availability block: validation and permissions', () => withServer(async ({ call }) => {
  const body = { property_id: 'prp_1', action: 'block', start_date: day(30), end_date: day(32), expected_version: 3 };
  assert.strictEqual((await call('/properties/availability', { ...body, expected_version: undefined }, HOST)).status, 400);
  assert.strictEqual((await call('/properties/availability', { ...body, end_date: day(29) }, HOST)).status, 400);
  assert.strictEqual((await call('/properties/availability', { ...body, start_date: day(-2) }, HOST)).status, 400);
  assert.strictEqual((await call('/properties/availability', body, GUEST)).status, 403);
  assert.strictEqual((await call('/properties/availability', body, OTHER_HOST)).status, 403);
  assert.strictEqual((await call('/properties/availability', body)).status, 401);
}));

test('availability unblock: works, unknown block -> 404', () => withServer(async ({ call }) => {
  const ok = await call('/properties/availability', { property_id: 'prp_1', action: 'unblock', availability_id: 'avl_1', expected_version: 4 }, HOST);
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.data.status, 'open');
  const missing = await call('/properties/availability', { property_id: 'prp_1', action: 'unblock', availability_id: 'avl_9', expected_version: 4 }, HOST);
  assert.strictEqual(missing.status, 404);
}));

// ---------------------------------------------------------------- query builders and cache keys
test('toSql: every filter becomes a parameterised condition', () => {
  const q = toSql({
    location: { city: 'San Jose' }, guests: 2, price_min: 50, price_max: 250, property_types: ['condo', 'cabin'],
    amenities: ['parking', 'kitchen'], pet_friendly: true, min_rating: 4.5, check_in: '2027-01-10', check_out: '2027-01-12',
    sort: 'rating_desc',
  });
  assert.match(q.where, /p.status = 'active'/);
  assert.match(q.where, /p.city = \?/);
  assert.match(q.where, /p.property_type IN \(\?, \?\)/);
  assert.match(q.where, /JSON_CONTAINS/);
  assert.match(q.where, /NOT EXISTS \(SELECT 1 FROM reservation_nights/);
  assert.match(q.where, /NOT EXISTS \(SELECT 1 FROM availability_blocks/);
  assert.deepStrictEqual(q.params, ['San Jose', 2, 50, 250, 'condo', 'cabin', '["parking","kitchen"]', 1, 4.5,
    '2027-01-10', '2027-01-12', '2027-01-12', '2027-01-10']);
  assert.match(q.orderBy, /p.rating DESC/);
  assert.ok(!/San Jose/.test(q.where), 'values never go into the SQL text');
});

test('toSql: owner view includes inactive listings, public view does not', () => {
  assert.match(toSql({ host_id: 'h' }, { ownerView: true }).where, /p.status <> 'deleted'/);
  assert.match(toSql({ host_id: 'h' }).where, /p.status = 'active'/);
});

test('toMongo: same filters as a Mongo query', () => {
  const { query, sort } = toMongo({ location: { city: 'Napa' }, guests: 4, price_max: 300, amenities: ['pool'], min_rating: 4, sort: 'price_desc' });
  assert.deepStrictEqual(query, {
    status: 'active', city: 'Napa', capacity: { $gte: 4 }, nightly_price: { $lte: 300 }, amenities: { $all: ['pool'] }, rating: { $gte: 4 },
  });
  assert.deepStrictEqual(sort, { nightly_price: -1, _id: 1 });
});

test('boundingBox: about 10 km each way near San Jose', () => {
  const b = boundingBox(37.33, -121.89, 10);
  assert.ok(Math.abs(b.maxLat - b.minLat - 0.18) < 0.01);
  assert.ok(b.maxLng - b.minLng > b.maxLat - b.minLat); // longitude degrees are shorter
});

test('cache key: same filters in any key order -> same key; version and strategy change it', () => {
  const a = { location: { city: 'San Jose' }, guests: 2, sort: 'price_asc' };
  const b = { sort: 'price_asc', guests: 2, location: { city: 'San Jose' } };
  assert.strictEqual(canonical(a), canonical(b));
  assert.strictEqual(searchKey(5, 'mysql', a), searchKey(5, 'mysql', b));
  assert.notStrictEqual(searchKey(5, 'mysql', a), searchKey(6, 'mysql', a));
  assert.notStrictEqual(searchKey(5, 'mysql', a), searchKey(5, 'mongo', a));
  assert.match(searchKey(5, 'mysql', a), /^search:5:mysql:[0-9a-f]{64}$/);
});

// Saved list
test('isSaved: tells a guest whether a listing is saved; hosts and anonymous callers are refused', () => withServer(async ({ call }) => {
  const yes = await call('/properties/isSaved', { property_id: 'prp_1' }, GUEST);
  assert.strictEqual(yes.status, 200);
  assert.deepStrictEqual(yes.body.data, { property_id: 'prp_1', saved: true });
  const no = await call('/properties/isSaved', { property_id: 'prp_other' }, GUEST);
  assert.strictEqual(no.body.data.saved, false);
  assert.strictEqual((await call('/properties/isSaved', { property_id: 'prp_1' }, HOST)).status, 403);
  assert.strictEqual((await call('/properties/isSaved', { property_id: 'prp_1' })).status, 401);
  assert.strictEqual((await call('/properties/isSaved', {}, GUEST)).status, 400);
}));

test('saved: a guest gets their own list with numbers as numbers; another guest sees none; hosts are refused', () => withServer(async ({ call }) => {
  const mine = await call('/properties/saved', {}, GUEST);
  assert.strictEqual(mine.status, 200);
  assert.strictEqual(mine.body.data.total, 1);
  assert.strictEqual(mine.body.data.items[0].nightly_price, 189);
  assert.strictEqual(mine.body.data.items[0].rating, 4.7);
  assert.strictEqual(mine.body.data.page, 1);
  assert.strictEqual(mine.body.data.page_size, 20);
  const other = await call('/properties/saved', {}, { 'X-User-Id': 'gst_0002', 'X-User-Role': 'guest' });
  assert.strictEqual(other.body.data.total, 0);
  assert.strictEqual((await call('/properties/saved', {}, HOST)).status, 403);
  assert.strictEqual((await call('/properties/saved', { page_size: 500 }, GUEST)).status, 400);
}));

// Photos
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const png = `data:image/png;base64,${PNG_B64}`;
const jpeg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]).toString('base64')}`;

test('photos: the host adds a photo, it becomes the cover, the listing and the search show it, a property.updated event is published', () => withServer(async ({ call, calls }) => {
  const added = await call('/properties/photos/add', { property_id: 'prp_1', image: png }, HOST);
  assert.strictEqual(added.status, 201);
  assert.strictEqual(added.body.data.position, 0);
  assert.match(added.body.data.url, /^\/api\/v1\/property\/photos\/pho_/);
  assert.deepStrictEqual(calls.invalidated, ['prp_1'], 'cached searches are cleared, they show the cover');
  assert.strictEqual(calls.published.at(-1).topic, 'property.updated');
  assert.deepStrictEqual(calls.published.at(-1).env.payload.changed_fields, ['photos']);

  const detail = await call('/properties/get', { property_id: 'prp_1' });
  assert.strictEqual(detail.body.data.photos.length, 1);
  const found = await call('/properties/search', {});
  assert.strictEqual(found.body.data.items[0].cover_photo_url, added.body.data.url);
}));

test('photos: the host reads their own photo list without it counting as a listing view', () => withServer(async ({ call, calls }) => {
  await call('/properties/photos/add', { property_id: 'prp_1', image: png }, HOST);
  const before = calls.published.filter((p) => p.topic === 'property.viewed').length;
  const list = await call('/properties/photos/list', { property_id: 'prp_1' }, HOST);
  assert.strictEqual(list.body.data.photos.length, 1);
  assert.strictEqual(calls.published.filter((p) => p.topic === 'property.viewed').length, before, 'no view event');
  assert.strictEqual((await call('/properties/photos/list', { property_id: 'prp_1' }, OTHER_HOST)).status, 403);
  assert.strictEqual((await call('/properties/photos/list', { property_id: 'prp_1' }, GUEST)).status, 403);
}));

test('photos: only the host of the listing can change them, and guests and visitors cannot', () => withServer(async ({ call }) => {
  assert.strictEqual((await call('/properties/photos/add', { property_id: 'prp_1', image: png }, OTHER_HOST)).status, 403);
  assert.strictEqual((await call('/properties/photos/add', { property_id: 'prp_1', image: png }, GUEST)).status, 403);
  assert.strictEqual((await call('/properties/photos/add', { property_id: 'prp_1', image: png })).status, 401);
  assert.strictEqual((await call('/properties/photos/add', { property_id: 'prp_x', image: png }, HOST)).status, 404);
  assert.strictEqual((await call('/properties/photos/add', { property_id: 'prp_gone', image: png }, HOST)).status, 410);
}));

test('photos: only real JPEG, PNG and WebP are accepted, not SVG, not a mislabelled file, not a huge one', () => withServer(async ({ call, calls }) => {
  const bad = async (image) => (await call('/properties/photos/add', { property_id: 'prp_1', image }, HOST));
  const svg = await bad(`data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}`);
  assert.strictEqual(svg.status, 400);
  const lie = await bad(`data:image/jpeg;base64,${PNG_B64}`); // a PNG that says it is a JPEG
  assert.strictEqual(lie.status, 400);
  assert.match(lie.body.error.details[0].issue, /not really JPEG/);
  assert.strictEqual((await bad('not a data url')).status, 400);
  assert.strictEqual((await bad(`data:image/png;base64,${Buffer.from('plain text, not an image').toString('base64')}`)).status, 400);
  const big = await bad(`data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(666000)]).toString('base64')}`);
  assert.strictEqual(big.status, 400);
  assert.match(big.body.error.details[0].issue, /too large/, 'just over the limit gets a clear message');
  const huge = await bad(`data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(900 * 1024)]).toString('base64')}`);
  assert.strictEqual(huge.status, 413, 'far over the limit is stopped by the body size limit with a clear 413');
  assert.strictEqual(huge.body.error.code, 'PAYLOAD_TOO_LARGE');
  assert.strictEqual(calls.photoRows.length, 0, 'nothing was stored');
  assert.strictEqual((await call('/properties/photos/add', { property_id: 'prp_1', image: jpeg }, HOST)).status, 201, 'a real JPEG works');
}));

test('photos: at most ten per listing', () => withServer(async ({ call }) => {
  for (let i = 0; i < 10; i++) assert.strictEqual((await call('/properties/photos/add', { property_id: 'prp_1', image: png }, HOST)).status, 201);
  const eleventh = await call('/properties/photos/add', { property_id: 'prp_1', image: png }, HOST);
  assert.strictEqual(eleventh.status, 409);
  assert.strictEqual(eleventh.body.error.code, 'PHOTO_LIMIT');
}));

test('photos: reorder makes the chosen one the cover, remove closes the gap and the cover follows', () => withServer(async ({ call }) => {
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await call('/properties/photos/add', { property_id: 'prp_1', image: png }, HOST)).body.data.photo_id);
  const order = [ids[2], ids[0], ids[1]];
  const re = await call('/properties/photos/reorder', { property_id: 'prp_1', photo_ids: order }, HOST);
  assert.deepStrictEqual(re.body.data.photos.map((p) => p.photo_id), order);
  assert.strictEqual((await call('/properties/search', {})).body.data.items[0].cover_photo_url.endsWith(ids[2]), true);

  assert.strictEqual((await call('/properties/photos/reorder', { property_id: 'prp_1', photo_ids: [ids[0]] }, HOST)).status, 400, 'must name every photo');
  assert.strictEqual((await call('/properties/photos/reorder', { property_id: 'prp_1', photo_ids: [ids[0], ids[0], ids[1]] }, HOST)).status, 400, 'each photo once');
  assert.strictEqual((await call('/properties/photos/reorder', { property_id: 'prp_1', photo_ids: order }, OTHER_HOST)).status, 403);

  const gone = await call('/properties/photos/remove', { property_id: 'prp_1', photo_id: ids[2] }, HOST);
  assert.deepStrictEqual(gone.body.data.photos.map((p) => [p.photo_id, p.position]), [[ids[0], 0], [ids[1], 1]]);
  assert.strictEqual((await call('/properties/photos/remove', { property_id: 'prp_1', photo_id: ids[2] }, HOST)).status, 404, 'already gone');
  assert.strictEqual((await call('/properties/photos/remove', { property_id: 'prp_1', photo_id: ids[0] }, OTHER_HOST)).status, 403);
}));

test('photos: the image is public, cached for good, never sniffed or run, and a repeat gets 304', () => withServer(async ({ call }) => {
  const added = (await call('/properties/photos/add', { property_id: 'prp_1', image: png }, HOST)).body.data;
  const id = added.photo_id;
  const res = await call(`/photos/${id}`, undefined, {}, 'GET');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'image/png');
  assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('cache-control'), /immutable/);
  assert.match(res.headers.get('content-security-policy'), /sandbox/);
  assert.deepStrictEqual(res.raw, Buffer.from(PNG_B64, 'base64'), 'the exact bytes that were uploaded');
  const again = await call(`/photos/${id}`, undefined, { 'If-None-Match': `"${id}"` }, 'GET');
  assert.strictEqual(again.status, 304);
  assert.strictEqual((await call('/photos/pho_nope', undefined, {}, 'GET')).status, 404);
  assert.strictEqual((await call('/photos/..%2F..%2Fetc', undefined, {}, 'GET')).status, 404);
}));
