// Review Service (API doc §7). Owner: Slice 4. Data in MongoDB reviews.
//
//   POST /reviews/create      guest, own COMPLETED stay, one review per reservation -> review.created
//   POST /reviews/get         public
//   POST /reviews/byProperty  public, sort newest | rating_desc | rating_asc, with average_rating and review_count
//   POST /reviews/byHost      the host, or an admin for any host: every review on that host's listings, with the guest id
//   POST /guestReviews/create     the host of a COMPLETED stay writes about the guest, once   and then review.created (review_type guest)
//   POST /guestReviews/byGuest    a guest (their own), any host, or an admin: what hosts wrote about a guest
//   POST /guestReviews/reviewed   the host: which of these stays already have a review of the guest
//   POST /reviews/respond     host of that listing, once                            -> review.responded
//
// The property rating is not computed here: property-worker (slice 2) consumes
// review.created and recomputes rating and review_count from this collection,
// so every review carries property_id and rating.
//
// Shapes, limits and error codes follow API doc §7 and the examples in §13.5.
// Public views (get, byProperty) never include guest_id or reservation_id, only guest_first_name.
const express = require('express');
const Joi = require('joi');
const {
  asyncHandler, validateBody, requireRole, ok, Errors, AppError, createEnvelope, newId, TOPICS, logger,
} = require('@airbnb/common');
const defaultRepo = require('./models/review');

const subRating = Joi.number().integer().min(1).max(5);
const createSchema = Joi.object({
  reservation_id: Joi.string().required(),
  rating: Joi.number().integer().min(1).max(5).required(),
  review_text: Joi.string().trim().min(20).max(3000).required(),
  sub_ratings: Joi.object({
    cleanliness: subRating, accuracy: subRating, communication: subRating, location: subRating, value: subRating,
  }),
});
const getSchema = Joi.object({ review_id: Joi.string().required() });
const byPropertySchema = Joi.object({
  property_id: Joi.string().required(),
  sort: Joi.string().valid('newest', 'rating_desc', 'rating_asc').default('newest'),
  page: Joi.number().integer().min(1).default(1),
  page_size: Joi.number().integer().min(1).max(100).default(20), // API doc §1 pagination
});
const byHostSchema = Joi.object({
  host_id: Joi.string(), // admins only; a host always sees their own
  answered: Joi.string().valid('all', 'yes', 'no').default('all'),
  page: Joi.number().integer().min(1).default(1),
  page_size: Joi.number().integer().min(1).max(100).default(20),
});
const guestReviewCreateSchema = Joi.object({
  reservation_id: Joi.string().required(),
  rating: Joi.number().integer().min(1).max(5).required(),
  review_text: Joi.string().trim().min(10).max(1000).required(),
});
const byGuestSchema = Joi.object({
  guest_id: Joi.string(), // a guest always sees their own; hosts and admins name the guest
  page: Joi.number().integer().min(1).default(1),
  page_size: Joi.number().integer().min(1).max(50).default(10),
});
const reviewedSchema = Joi.object({ reservation_ids: Joi.array().items(Joi.string()).min(1).max(50).required() });
const respondSchema = Joi.object({
  review_id: Joi.string().required(),
  response_text: Joi.string().trim().min(1).max(1000).required(),
});

/** Run a data call; anything that is not one of our errors means the database is unavailable. */
async function db(what, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error('database call failed', { what, error: err.message });
    throw Errors.dependency(what);
  }
}

function publicView(review, names) {
  if (!review) return null;
  const { guest_id, reservation_id, ...rest } = review; // eslint-disable-line no-unused-vars
  return { ...rest, guest_first_name: names.get(guest_id) || null };
}

function buildRouter({ bus, repo = defaultRepo }) {
  const r = express.Router();

  r.post('/reviews/create', requireRole('guest'), validateBody(createSchema), asyncHandler(async (req, res) => {
    const { reservation_id, rating, review_text, sub_ratings } = req.body;
    const resv = await db('MySQL', () => repo.findReservation(reservation_id));
    if (!resv) throw Errors.notFound('Reservation');
    if (resv.guest_id !== req.user.id) throw Errors.forbidden('Only the guest on this reservation can review it.');
    if (resv.status !== 'COMPLETED') throw Errors.businessRule('You can review a stay after checkout.');

    const doc = {
      review_id: newId('rev'),
      reservation_id,
      property_id: resv.property_id,
      host_id: resv.host_id,
      guest_id: resv.guest_id,
      rating,
      review_text,
      sub_ratings: sub_ratings || null,
      created_datetime: new Date().toISOString(),
      response_text: null,
      response_datetime: null,
      trace_id: req.traceId,
      event_published: false,
    };
    const result = await db('MongoDB', () => repo.insert(doc));
    let review = doc;
    if (!result.inserted) {
      if (result.existing.event_published) {
        throw Errors.conflict('ALREADY_REVIEWED', 'This reservation already has a review.');
      }
      // An earlier attempt saved the review but could not announce it (Kafka was down): finish that job now.
      review = result.existing;
    }

    const env = createEnvelope({
      eventType: TOPICS.REVIEW_CREATED,
      traceId: req.traceId,
      actorId: req.user.id,
      actorType: 'guest',
      entityType: 'review',
      entityId: review.review_id,
      idempotencyKey: `review.created:${review.review_id}`,
      // API doc §10 payload
      payload: {
        review_id: review.review_id,
        reservation_id: review.reservation_id,
        property_id: review.property_id,
        host_id: review.host_id,
        rating: review.rating,
      },
    });
    try {
      await bus.publish(TOPICS.REVIEW_CREATED, env, review.property_id); // keyed by property, like booking events
    } catch (err) {
      logger.error('event publish failed', { topic: TOPICS.REVIEW_CREATED, trace_id: req.traceId, review_id: review.review_id, error: err.message });
      // The review is saved; retrying the same request publishes it without creating a second one.
      throw Errors.dependency('Kafka');
    }
    await db('MongoDB', () => repo.markPublished(review.review_id));
    return ok(res, repo.toApi({ ...review, event_published: true }), result.inserted ? 201 : 200);
  }));

  r.post('/reviews/get', validateBody(getSchema), asyncHandler(async (req, res) => {
    const review = await db('MongoDB', () => repo.findById(req.body.review_id));
    if (!review) throw Errors.notFound('Review');
    const names = await repo.guestFirstNames([review.guest_id]);
    return ok(res, publicView(repo.toApi(review), names));
  }));

  r.post('/reviews/byProperty', validateBody(byPropertySchema), asyncHandler(async (req, res) => {
    const { property_id, sort, page, page_size } = req.body;
    const status = await db('MySQL', () => repo.propertyExists(property_id));
    if (!status) throw Errors.notFound('Property');
    const { items, review_count, average_rating } = await db('MongoDB', () => repo.listByProperty(property_id, { page, pageSize: page_size, sort }));
    const names = await repo.guestFirstNames(items.map((x) => x.guest_id));
    return ok(res, {
      average_rating,
      review_count,
      sort,
      items: items.map((x) => publicView(repo.toApi(x), names)),
      page,
      page_size,
      total: review_count,
    });
  }));

  r.post('/reviews/byHost', requireRole('host'), validateBody(byHostSchema), asyncHandler(async (req, res) => {
    const { host_id, answered, page, page_size } = req.body;
    if (host_id && req.user.role !== 'admin' && host_id !== req.user.id) throw Errors.forbidden();
    const hostId = host_id || req.user.id;
    const { items, matching, review_count, average_rating, unanswered } = await db('MongoDB', () => repo.listByHost(hostId, { page, pageSize: page_size, answered }));
    const names = await repo.guestFirstNames(items.map((x) => x.guest_id));
    const titles = await repo.propertyTitles(items.map((x) => x.property_id));
    return ok(res, {
      average_rating,
      review_count,
      unanswered,
      items: items.map((x) => ({
        ...repo.toApi(x),
        guest_first_name: names.get(x.guest_id) || null,
        property_title: titles.get(x.property_id) || null,
      })),
      page,
      page_size,
      total: matching, // how many match the filter, so paging works on every tab
    });
  }));

  // Hosts reviewing guests. The review is kept apart from listing reviews, so a guest's
  //      reputation never changes a listing's rating.
  r.post('/guestReviews/create', requireRole('host'), validateBody(guestReviewCreateSchema), asyncHandler(async (req, res) => {
    const { reservation_id, rating, review_text } = req.body;
    const resv = await db('MySQL', () => repo.findReservation(reservation_id));
    if (!resv) throw Errors.notFound('Reservation');
    if (resv.host_id !== req.user.id) throw Errors.forbidden('Only the host of this stay can review the guest.');
    if (resv.status !== 'COMPLETED') throw Errors.businessRule('You can review a guest after the stay is over.');

    const doc = {
      review_id: newId('grv'),
      reservation_id,
      property_id: resv.property_id,
      host_id: resv.host_id,
      guest_id: resv.guest_id,
      rating,
      review_text,
      created_datetime: new Date().toISOString(),
      trace_id: req.traceId,
      event_published: false,
    };
    const result = await db('MongoDB', () => repo.insertGuestReview(doc));
    let review = doc;
    if (!result.inserted) {
      if (result.existing.event_published) throw Errors.conflict('ALREADY_REVIEWED', 'You already reviewed the guest for this stay.');
      review = result.existing; // saved earlier but never announced: finish that job
    }
    const env = createEnvelope({
      eventType: TOPICS.REVIEW_CREATED,
      traceId: req.traceId,
      actorId: req.user.id,
      actorType: 'host',
      entityType: 'review',
      entityId: review.review_id,
      idempotencyKey: `review.created:${review.review_id}`,
      payload: {
        review_id: review.review_id,
        reservation_id: review.reservation_id,
        property_id: review.property_id,
        host_id: review.host_id,
        guest_id: review.guest_id,
        rating: review.rating,
        review_type: 'guest', // a host's review of a guest, not of the listing
      },
    });
    try {
      await bus.publish(TOPICS.REVIEW_CREATED, env, review.property_id);
    } catch (err) {
      logger.error('event publish failed', { topic: TOPICS.REVIEW_CREATED, trace_id: req.traceId, review_id: review.review_id, error: err.message });
      throw Errors.dependency('Kafka'); // saved, so the same request again publishes it without a second review
    }
    await db('MongoDB', () => repo.markGuestReviewPublished(review.review_id));
    const { event_published, ...visible } = review; // eslint-disable-line no-unused-vars
    return ok(res, visible, result.inserted ? 201 : 200);
  }));

  r.post('/guestReviews/byGuest', requireRole('guest', 'host'), validateBody(byGuestSchema), asyncHandler(async (req, res) => {
    const { page, page_size } = req.body;
    const guestId = req.body.guest_id || (req.user.role === 'guest' ? req.user.id : null);
    if (!guestId) throw Errors.validation([{ field: 'guest_id', issue: 'is required' }]);
    if (req.user.role === 'guest' && guestId !== req.user.id) throw Errors.forbidden('You can only see reviews about yourself.');
    const { items, review_count, average_rating } = await db('MongoDB', () => repo.listByGuest(guestId, { page, pageSize: page_size }));
    const names = await repo.hostNames(items.map((x) => x.host_id));
    return ok(res, {
      guest_id: guestId,
      average_rating,
      review_count,
      items: items.map((x) => ({
        review_id: x.review_id, rating: x.rating, review_text: x.review_text, created_datetime: x.created_datetime,
        host_name: names.get(x.host_id) || null,
      })),
      page,
      page_size,
      total: review_count,
    });
  }));

  r.post('/guestReviews/reviewed', requireRole('host'), validateBody(reviewedSchema), asyncHandler(async (req, res) => {
    const ids = await db('MongoDB', () => repo.reviewedByHost(req.user.id, req.body.reservation_ids));
    return ok(res, { reviewed: ids });
  }));

  r.post('/reviews/respond', requireRole('host'), validateBody(respondSchema), asyncHandler(async (req, res) => {
    const { review_id, response_text } = req.body;
    const review = await db('MongoDB', () => repo.findById(review_id));
    if (!review) throw Errors.notFound('Review');
    if (review.host_id !== req.user.id) throw Errors.forbidden('Only the host of this listing can respond.');
    const answered = () => Errors.conflict('INVALID_STATE_TRANSITION', 'This review already has a response.');
    if (review.response_text) throw answered();

    const updated = await db('MongoDB', () => repo.setResponse(review_id, response_text));
    if (!updated) throw answered(); // another request answered first

    const env = createEnvelope({
      eventType: TOPICS.REVIEW_RESPONDED,
      traceId: req.traceId,
      actorId: req.user.id,
      actorType: 'host',
      entityType: 'review',
      entityId: review_id,
      idempotencyKey: `review.responded:${review_id}`,
      // API doc §10 payload, plus the guest so the notification centre can tell them
      payload: { review_id, property_id: review.property_id, host_id: review.host_id, guest_id: review.guest_id },
    });
    try {
      await bus.publish(TOPICS.REVIEW_RESPONDED, env, review.property_id);
      await db('MongoDB', () => repo.markPublished(review_id, 'response_event_published'));
    } catch (err) {
      // Nothing depends on this event for correctness; the answer is saved and visible.
      logger.error('event publish failed', { topic: TOPICS.REVIEW_RESPONDED, trace_id: req.traceId, review_id, error: err.message });
    }
    return ok(res, repo.toApi(updated));
  }));

  return r;
}

module.exports = { buildRouter };
