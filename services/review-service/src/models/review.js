// Review data access. Reviews live in MongoDB `reviews` (unique on reservation_id);
// reservations and guest first names are read from MySQL (owned by slices 3 and 1, read only here).
const { getMysql, getMongo } = require('@airbnb/common');

let indexReady = false;

async function col() {
  const reviews = (await getMongo()).collection('reviews');
  if (!indexReady) {
    // Respond, flag and markPublished look reviews up by review_id. The init script only
    // runs on an empty volume, so existing databases get the index here (a no-op if present).
    await reviews.createIndex({ review_id: 1 }, { unique: true });
    indexReady = true;
  }
  return reviews;
}

/** Strip Mongo internals and bookkeeping before a review leaves the service. */
function toApi(doc) {
  if (!doc) return null;
  const { _id, event_published, response_event_published, ...rest } = doc; // eslint-disable-line no-unused-vars
  return rest;
}

async function findReservation(reservationId) {
  const [rows] = await getMysql().query(
    'SELECT reservation_id, property_id, guest_id, host_id, status, check_in, check_out FROM reservations WHERE reservation_id = ?',
    [reservationId],
  );
  return rows[0] || null;
}

/** Insert a new review. Returns { inserted: true } or { inserted: false, existing } if this reservation has one. */
async function insert(doc) {
  const reviews = await col();
  try {
    await reviews.insertOne({ ...doc });
    return { inserted: true };
  } catch (err) {
    if (err.code === 11000) return { inserted: false, existing: await reviews.findOne({ reservation_id: doc.reservation_id }) };
    throw err;
  }
}

async function markPublished(reviewId, field = 'event_published') {
  await (await col()).updateOne({ review_id: reviewId }, { $set: { [field]: true } });
}

async function findById(reviewId) {
  return (await col()).findOne({ review_id: reviewId });
}

// API doc §7: sort is newest | rating_desc | rating_asc; ties go to the newest review.
const SORTS = {
  newest: { created_datetime: -1, review_id: -1 },
  rating_desc: { rating: -1, created_datetime: -1, review_id: -1 },
  rating_asc: { rating: 1, created_datetime: -1, review_id: -1 },
};

/** One page in the requested order, plus the count and average over all of the property's reviews. */
async function listByProperty(propertyId, { page, pageSize, sort = 'newest' }) {
  const reviews = await col();
  const [items, stats] = await Promise.all([
    reviews.find({ property_id: propertyId }).sort(SORTS[sort])
      .skip((page - 1) * pageSize).limit(pageSize).toArray(),
    reviews.aggregate([
      { $match: { property_id: propertyId } },
      { $group: { _id: null, total: { $sum: 1 }, avg: { $avg: '$rating' } } },
    ]).toArray(),
  ]);
  const s = stats[0];
  return { items, review_count: s ? s.total : 0, average_rating: s ? Math.round(s.avg * 100) / 100 : null };
}

/** One page of every review on a host's listings, newest first, plus the totals and how many still wait for a reply. */
async function listByHost(hostId, { page, pageSize, answered = 'all' }) {
  const reviews = await col();
  const filter = { host_id: hostId };
  if (answered === 'yes') filter.response_text = { $ne: null };
  if (answered === 'no') filter.response_text = null;
  const [items, stats, unanswered, matching] = await Promise.all([
    reviews.find(filter).sort(SORTS.newest).skip((page - 1) * pageSize).limit(pageSize).toArray(),
    reviews.aggregate([
      { $match: { host_id: hostId } },
      { $group: { _id: null, total: { $sum: 1 }, avg: { $avg: '$rating' } } },
    ]).toArray(),
    reviews.countDocuments({ host_id: hostId, response_text: null }),
    reviews.countDocuments(filter),
  ]);
  const s = stats[0];
  return { items, matching, review_count: s ? s.total : 0, average_rating: s ? Math.round(s.avg * 100) / 100 : null, unanswered };
}

/** Listing titles for a set of property ids. Best effort: none if MySQL is unavailable. */
async function propertyTitles(propertyIds) {
  const ids = [...new Set(propertyIds)].filter(Boolean);
  if (!ids.length) return new Map();
  try {
    const [rows] = await getMysql().query('SELECT property_id, title FROM properties WHERE property_id IN (?)', [ids]);
    return new Map(rows.map((r) => [r.property_id, r.title]));
  } catch {
    return new Map();
  }
}

/** Set the host's answer only if there is none yet. Returns the updated doc, or null if already answered. */
async function setResponse(reviewId, responseText) {
  // driver v6: returns the document, or null when nothing matched
  return (await col()).findOneAndUpdate(
    { review_id: reviewId, response_text: null },
    { $set: { response_text: responseText, response_datetime: new Date().toISOString(), response_event_published: false } },
    { returnDocument: 'after' },
  );
}

/** First name for each guest id (API doc: guest_first_name). Best effort: none if MySQL is unavailable. */
async function guestFirstNames(guestIds) {
  const ids = [...new Set(guestIds)].filter(Boolean);
  if (!ids.length) return new Map();
  try {
    const [rows] = await getMysql().query('SELECT guest_id, first_name FROM guests WHERE guest_id IN (?)', [ids]);
    return new Map(rows.map((r) => [r.guest_id, r.first_name]));
  } catch {
    return new Map();
  }
}

// What hosts write about guests (a separate collection, so listing ratings are never touched)

let guestIndexReady = false;
async function guestCol() {
  const c = (await getMongo()).collection('guest_reviews');
  if (!guestIndexReady) {
    await c.createIndex({ reservation_id: 1 }, { unique: true });
    await c.createIndex({ review_id: 1 }, { unique: true });
    await c.createIndex({ guest_id: 1, created_datetime: -1 });
    await c.createIndex({ host_id: 1, created_datetime: -1 });
    guestIndexReady = true;
  }
  return c;
}

/** Insert a host's review of a guest. Returns { inserted: true } or { inserted: false, existing } if the stay already has one. */
async function insertGuestReview(doc) {
  const c = await guestCol();
  try {
    await c.insertOne({ ...doc });
    return { inserted: true };
  } catch (err) {
    if (err.code === 11000) return { inserted: false, existing: await c.findOne({ reservation_id: doc.reservation_id }) };
    throw err;
  }
}

async function markGuestReviewPublished(reviewId) {
  await (await guestCol()).updateOne({ review_id: reviewId }, { $set: { event_published: true } });
}

/** One page of what hosts wrote about a guest, newest first, with the count and average over all of it. */
async function listByGuest(guestId, { page, pageSize }) {
  const c = await guestCol();
  const [items, stats] = await Promise.all([
    c.find({ guest_id: guestId }).sort({ created_datetime: -1, review_id: -1 }).skip((page - 1) * pageSize).limit(pageSize).toArray(),
    c.aggregate([{ $match: { guest_id: guestId } }, { $group: { _id: null, total: { $sum: 1 }, avg: { $avg: '$rating' } } }]).toArray(),
  ]);
  const s = stats[0];
  return { items, review_count: s ? s.total : 0, average_rating: s ? Math.round(s.avg * 100) / 100 : null };
}

/** Which of these stays this host already reviewed the guest for. */
async function reviewedByHost(hostId, reservationIds) {
  const rows = await (await guestCol()).find({ host_id: hostId, reservation_id: { $in: reservationIds } }, { projection: { reservation_id: 1 } }).toArray();
  return rows.map((r) => r.reservation_id);
}

/** Host names for a set of host ids. Best effort: none if MySQL is unavailable. */
async function hostNames(hostIds) {
  const ids = [...new Set(hostIds)].filter(Boolean);
  if (!ids.length) return new Map();
  try {
    const [rows] = await getMysql().query('SELECT host_id, name FROM hosts WHERE host_id IN (?)', [ids]);
    return new Map(rows.map((r) => [r.host_id, r.name]));
  } catch {
    return new Map();
  }
}

async function propertyExists(propertyId) {
  const [rows] = await getMysql().query("SELECT status FROM properties WHERE property_id = ?", [propertyId]);
  return rows[0] ? rows[0].status : null;
}

module.exports = {
  toApi, findReservation, insert, markPublished, findById, listByProperty, listByHost, propertyTitles, insertGuestReview, markGuestReviewPublished, listByGuest, reviewedByHost, hostNames, setResponse, guestFirstNames, propertyExists, SORTS,
};
