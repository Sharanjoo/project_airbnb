// Booking service API (API doc section 5). This is the slice 3 file.
// The API checks the request, publishes an event and answers 202.
// The booking worker (worker.js) picks the event up and writes to MySQL.
const express = require('express');
const Joi = require('joi');
const {
  asyncHandler, validateBody, requireRole, Errors, AppError, createEnvelope, TOPICS,
} = require('@airbnb/common');
const defaultRepo = require('./models/booking');
const { priceBreakdown, nightsBetween } = require('./pricing');
const { guestMayCancel, GUEST_CANCEL_WINDOW_HOURS } = require('./policy');

const DATE = /^\d{4}-\d{2}-\d{2}$/; // stay dates are plain YYYY-MM-DD (API doc section 1)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const requestSchema = Joi.object({
  property_id: Joi.string().required(),
  check_in: Joi.string().pattern(DATE).required(),
  check_out: Joi.string().pattern(DATE).required(),
  guest_count: Joi.number().integer().min(1).max(16).required(),
  guest_message: Joi.string().max(1000).allow(''),
});

const STATUSES = ['REQUESTED', 'CONFIRMED', 'DECLINED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'COMPLETED'];
const pagination = {
  page: Joi.number().integer().min(1).default(1),
  page_size: Joi.number().integer().min(1).max(100).default(20),
};
const statusFilter = Joi.array().items(Joi.string().valid(...STATUSES));

const getSchema = Joi.object({ reservation_id: Joi.string().required() });
const changeRequestSchema = Joi.object({
  reservation_id: Joi.string().required(),
  check_in: Joi.string().pattern(DATE).required(),
  check_out: Joi.string().pattern(DATE).required(),
});
const changeDecisionSchema = Joi.object({
  change_id: Joi.string().required(),
  decision: Joi.string().valid('approve', 'decline', 'cancel').required(),
  reason: Joi.string().trim().min(1).max(500),
}).when(Joi.object({ decision: 'decline' }).unknown(), { then: Joi.object({ reason: Joi.required() }) });
const changeByReservationSchema = Joi.object({ reservation_id: Joi.string().required() });
const changePendingSchema = Joi.object({ property_id: Joi.string().required() });
const blockSchema = Joi.object({ guest_id: Joi.string().max(64).required(), reason: Joi.string().trim().max(255) });
const unblockSchema = Joi.object({ guest_id: Joi.string().max(64).required() });
const approveSchema = Joi.object({ reservation_id: Joi.string().required() });
const declineSchema = Joi.object({ reservation_id: Joi.string().required(), reason: Joi.string().trim().min(1).max(500).required() });
const cancelSchema = Joi.object({
  reservation_id: Joi.string().required(),
  cancellation_reason: Joi.string().trim().min(1).max(500).required(),
});
const byPropertySchema = Joi.object({
  property_id: Joi.string().required(),
  status: statusFilter,
  from: Joi.string().pattern(DATE),
  to: Joi.string().pattern(DATE),
  ...pagination,
});
const byGuestSchema = Joi.object({ guest_id: Joi.string().required(), status: statusFilter, ...pagination });

/** Turns a reservation row and its history into the response shape from the API doc. */
function shapeReservation(row, history, toIso) {
  return {
    reservation_id: row.reservation_id,
    property_id: row.property_id,
    guest_id: row.guest_id,
    host_id: row.host_id,
    check_in: row.check_in,
    check_out: row.check_out,
    guest_count: row.guest_count,
    price_breakdown: row.price_breakdown,
    booking_datetime: toIso(row.booking_datetime),
    status: row.status,
    cancellation_reason: row.cancellation_reason,
    guest_message: row.guest_message,
    status_history: history,
  };
}

function requireIdempotencyKey(req, res, next) {
  const key = req.get('Idempotency-Key');
  if (!key || !UUID.test(key)) {
    return next(Errors.validation([{ field: 'Idempotency-Key', issue: 'header is required and must be a UUID' }]));
  }
  req.idempotencyKey = key;
  next();
}

function buildRouter({ bus, repo = defaultRepo }) {
  const r = express.Router();

  // Two calls count as the same request when the route and the body match.
  const fingerprint = (req) => ({ path: req.path, body: req.body });

  /** Same key and same request returns the first answer. Same key with a different request returns 409. */
  async function replayIfSeen(req, res) {
    const previous = await repo.findIdempotentResponse(req.idempotencyKey);
    if (!previous) return false;
    // A key belongs to the person who first used it. Someone else sending it gets a conflict,
    // never the first person's answer.
    const sameOwner = !previous.actor_id || previous.actor_id === req.user.id;
    if (!sameOwner || previous.request_hash !== defaultRepo.hashBody(fingerprint(req))) {
      throw Errors.conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request.', [
        { field: 'Idempotency-Key', issue: 'reused with a different body or endpoint' },
      ]);
    }
    res.status(previous.response_status).json(previous.response_body);
    return true;
  }

  async function mustFindReservation(id) {
    const row = await repo.findReservation(id);
    if (!row) throw Errors.notFound('Reservation');
    return row;
  }

  function assertState(row, allowed, verb) {
    if (!allowed.includes(row.status)) {
      throw Errors.conflict('INVALID_STATE_TRANSITION', `Cannot ${verb} a ${row.status} reservation.`);
    }
  }

  /** Publishes the event for the worker, saves the answer and replies 202. */
  async function accept(req, res, { topic, row, payload, status }) {
    const role = req.user.role;
    const env = createEnvelope({
      eventType: topic,
      traceId: req.traceId,
      actorId: req.user.id,
      actorType: role === 'admin' ? 'admin' : role,
      entityType: 'reservation',
      entityId: row.reservation_id,
      idempotencyKey: req.idempotencyKey,
      payload,
    });
    try {
      await bus.publish(topic, env, row.property_id); // the property id is the key, so one property's events stay in order
    } catch (err) {
      throw Errors.dependency('Kafka');
    }
    const body = { data: { reservation_id: row.reservation_id, status }, trace_id: req.traceId };
    await repo.saveIdempotentResponse(req.idempotencyKey, fingerprint(req), 202, body, req.user.id);
    return res.status(202).json(body);
  }

  const assertOwningHost = (req, row) => {
    if (req.user.role !== 'admin' && row.host_id !== req.user.id) throw Errors.forbidden();
  };

  r.post(
    '/bookings/request',
    requireRole('guest'),
    requireIdempotencyKey,
    validateBody(requestSchema),
    asyncHandler(async (req, res) => {
      const { property_id, check_in, check_out, guest_count, guest_message } = req.body;

      // A retry with the same key returns the original answer, even after midnight UTC.
      if (await replayIfSeen(req, res)) return;

      const today = new Date().toISOString().slice(0, 10); // the doc says check_in must be today or later (UTC)
      if (check_in < today) throw Errors.validation([{ field: 'check_in', issue: 'must be today or later' }]);
      const nights = nightsBetween(check_in, check_out);
      if (!Number.isInteger(nights) || nights < 1 || nights > 30) throw Errors.validation([{ field: 'check_out', issue: 'stay must be 1 to 30 nights' }]);

      const property = await repo.findPropertyForBooking(property_id);
      if (!property) throw Errors.notFound('Property');
      if (property.status !== 'active') throw Errors.gone();
      if (guest_count > property.capacity) throw Errors.businessRule(`Property sleeps at most ${property.capacity}.`);

      // A host can block a guest. The answer is the same for every blocked guest and says nothing more.
      if (await repo.isGuestBlocked(property.host_id, req.user.id)) {
        throw new AppError(403, 'GUEST_BLOCKED', 'This host is not accepting requests from you.');
      }

      // Same guest, property and dates while still active returns 409 (API doc section 2).
      // A repeat with the same key was already answered above.
      const duplicate = await repo.findActiveDuplicate(req.user.id, property_id, check_in, check_out);
      if (duplicate) {
        throw Errors.conflict('DUPLICATE_BOOKING', 'You already have an active request for this property and these dates.', [
          { field: 'check_in', issue: `same stay as reservation ${duplicate.reservation_id}` },
        ]);
      }

      // Built from the Idempotency-Key, so two calls with the same key get the same
      // reservation id and the worker only applies it once.
      const reservationId = `res_${req.idempotencyKey.replace(/-/g, '')}`;
      const env = createEnvelope({
        eventType: TOPICS.BOOKING_REQUESTED,
        traceId: req.traceId,
        actorId: req.user.id,
        actorType: 'guest',
        entityType: 'reservation',
        entityId: reservationId,
        idempotencyKey: req.idempotencyKey,
        payload: {
          reservation_id: reservationId,
          property_id,
          guest_id: req.user.id,
          host_id: property.host_id,
          check_in,
          check_out,
          guest_count,
          guest_message: guest_message || null,
          price_breakdown: priceBreakdown(property, nights),
        },
      });

      try {
        await bus.publish(TOPICS.BOOKING_REQUESTED, env, property_id); // the property id is the key, so one property's events stay in order
      } catch (err) {
        throw Errors.dependency('Kafka');
      }

      const body = { data: { reservation_id: reservationId, status: 'PENDING' }, trace_id: req.traceId };
      await repo.saveIdempotentResponse(req.idempotencyKey, fingerprint(req), 202, body, req.user.id);
      return res.status(202).json(body);
    }),
  );

  // Changing the dates of a confirmed stay. The guest asks, the host accepts or declines, and only
  // an accepted change touches the booking and its nights (the worker does that in one transaction).
  const changeView = (c, extra = {}) => {
    const breakdown = typeof c.price_breakdown === 'string' ? JSON.parse(c.price_breakdown) : c.price_breakdown;
    const status = c.status === 'PENDING' && !Number(c.fresh ?? 1) ? 'EXPIRED' : c.status;
    return {
      change_id: c.change_id,
      reservation_id: c.reservation_id,
      status,
      old_check_in: c.old_check_in, old_check_out: c.old_check_out,
      new_check_in: c.new_check_in, new_check_out: c.new_check_out,
      new_total: breakdown ? breakdown.total : null,
      reason: c.reason,
      requested_at: repo.toIso(c.created_at),
      decided_at: c.decided_at ? repo.toIso(c.decided_at) : null,
      ...extra,
    };
  };

  r.post(
    '/bookings/change/request',
    requireRole('guest'),
    requireIdempotencyKey,
    validateBody(changeRequestSchema),
    asyncHandler(async (req, res) => {
      const { reservation_id, check_in, check_out } = req.body;
      if (await replayIfSeen(req, res)) return;

      const row = await mustFindReservation(reservation_id);
      if (row.guest_id !== req.user.id) throw Errors.forbidden();
      if (row.status !== 'CONFIRMED') throw Errors.conflict('INVALID_STATE_TRANSITION', `Only a confirmed stay can be moved, this one is ${row.status}.`);
      const today = new Date().toISOString().slice(0, 10);
      if (row.check_in <= today) throw Errors.businessRule('The stay has already started, so the dates can no longer be changed.');
      if (check_in < today) throw Errors.validation([{ field: 'check_in', issue: 'must be today or later' }]);
      const nights = nightsBetween(check_in, check_out);
      if (!Number.isInteger(nights) || nights < 1 || nights > 30) throw Errors.validation([{ field: 'check_out', issue: 'stay must be 1 to 30 nights' }]);
      if (check_in === row.check_in && check_out === row.check_out) throw Errors.validation([{ field: 'check_in', issue: 'these are already the dates of the stay' }]);

      const property = await repo.findPropertyForBooking(row.property_id);
      if (!property) throw Errors.notFound('Property');
      if (property.status !== 'active') throw Errors.gone();
      if (await repo.isGuestBlocked(row.host_id, req.user.id)) throw new AppError(403, 'GUEST_BLOCKED', 'This host is not accepting requests from you.');
      if (await repo.freshPendingChange(reservation_id)) {
        throw Errors.conflict('CHANGE_PENDING', 'You already asked to change this stay. Withdraw that request first, or wait for the host.');
      }

      const changeId = `chg_${req.idempotencyKey.replace(/-/g, '')}`;
      const env = createEnvelope({
        eventType: TOPICS.BOOKING_CHANGE_REQUESTED,
        traceId: req.traceId,
        actorId: req.user.id,
        actorType: 'guest',
        entityType: 'reservation',
        entityId: reservation_id,
        idempotencyKey: req.idempotencyKey,
        payload: {
          change_id: changeId,
          reservation_id,
          property_id: row.property_id,
          guest_id: row.guest_id,
          host_id: row.host_id,
          old_check_in: row.check_in,
          old_check_out: row.check_out,
          check_in,
          check_out,
          price_breakdown: priceBreakdown(property, nights),
        },
      });
      try {
        await bus.publish(TOPICS.BOOKING_CHANGE_REQUESTED, env, row.property_id);
      } catch (err) {
        throw Errors.dependency('Kafka');
      }
      const body = { data: { change_id: changeId, reservation_id, status: 'PENDING' }, trace_id: req.traceId };
      await repo.saveIdempotentResponse(req.idempotencyKey, fingerprint(req), 202, body, req.user.id);
      return res.status(202).json(body);
    }),
  );

  r.post(
    '/bookings/change/decide',
    requireRole('guest', 'host'),
    requireIdempotencyKey,
    validateBody(changeDecisionSchema),
    asyncHandler(async (req, res) => {
      const { change_id, decision, reason } = req.body;
      if (await replayIfSeen(req, res)) return;

      const change = await repo.findChange(change_id);
      if (!change) throw Errors.notFound('Change request'); // the worker may still be saving it; the page tries again
      const row = await mustFindReservation(change.reservation_id);
      if (decision === 'cancel') {
        if (req.user.role !== 'admin' && row.guest_id !== req.user.id) throw Errors.forbidden();
      } else {
        assertOwningHost(req, row);
      }
      if (change.status !== 'PENDING') throw Errors.conflict('INVALID_STATE_TRANSITION', `This request was already ${change.status.toLowerCase()}.`);
      if (!Number(change.fresh)) throw Errors.conflict('INVALID_STATE_TRANSITION', 'This request expired because it was not answered within 24 hours.');
      if (decision === 'approve') {
        assertState(row, ['CONFIRMED'], 'move');
        const today = new Date().toISOString().slice(0, 10);
        if (row.check_in <= today) throw Errors.businessRule('The stay has already started, so the dates can no longer be changed.');
      }

      const env = createEnvelope({
        eventType: TOPICS.BOOKING_CHANGE_DECIDED,
        traceId: req.traceId,
        actorId: req.user.id,
        actorType: req.user.role === 'admin' ? 'admin' : req.user.role,
        entityType: 'reservation',
        entityId: row.reservation_id,
        idempotencyKey: req.idempotencyKey,
        payload: {
          change_id,
          reservation_id: row.reservation_id,
          property_id: row.property_id,
          guest_id: row.guest_id,
          host_id: row.host_id,
          decision: { approve: 'APPROVED', decline: 'DECLINED', cancel: 'CANCELLED' }[decision],
          reason: reason || null,
          decided_by: req.user.id,
        },
      });
      try {
        await bus.publish(TOPICS.BOOKING_CHANGE_DECIDED, env, row.property_id);
      } catch (err) {
        throw Errors.dependency('Kafka');
      }
      const body = { data: { change_id, reservation_id: row.reservation_id, status: 'PENDING' }, trace_id: req.traceId };
      await repo.saveIdempotentResponse(req.idempotencyKey, fingerprint(req), 202, body, req.user.id);
      return res.status(202).json(body);
    }),
  );

  // The change requests of one stay, newest first. For the guest and the host on it.
  r.post(
    '/bookings/change/byReservation',
    requireRole('guest', 'host'),
    validateBody(changeByReservationSchema),
    asyncHandler(async (req, res) => {
      const row = await mustFindReservation(req.body.reservation_id);
      if (req.user.role !== 'admin' && row.guest_id !== req.user.id && row.host_id !== req.user.id) throw Errors.notFound('Reservation');
      const items = (await repo.listChanges(row.reservation_id)).map((c) => changeView(c));
      return res.status(200).json({ data: { items, total: items.length }, trace_id: req.traceId });
    }),
  );

  // Open requests on one listing, for its host.
  r.post(
    '/bookings/change/pending',
    requireRole('host'),
    validateBody(changePendingSchema),
    asyncHandler(async (req, res) => {
      const property = await repo.findPropertyOwner(req.body.property_id);
      if (!property) throw Errors.notFound('Property');
      if (req.user.role !== 'admin' && property.host_id !== req.user.id) throw Errors.forbidden();
      const items = (await repo.pendingChangesForProperty(req.body.property_id)).map((c) => changeView(c, {
        guest_id: c.guest_id, guest_count: c.guest_count, old_total: Number(c.old_total),
      }));
      return res.status(200).json({ data: { items, total: items.length }, trace_id: req.traceId });
    }),
  );

  // A host blocks or unblocks a guest (a block stops new requests and new messages;
  //      stays that are already confirmed are left alone)
  r.post('/blocks/add', requireRole('host'), validateBody(blockSchema), asyncHandler(async (req, res) => {
    const { guest_id, reason } = req.body;
    if (guest_id === req.user.id) throw Errors.validation([{ field: 'guest_id', issue: 'you cannot block yourself' }]);
    const guest = await repo.findGuest(guest_id);
    if (!guest || guest.is_deleted) throw Errors.notFound('Guest');
    const created = await repo.addBlock(req.user.id, guest_id, reason);
    return res.status(created ? 201 : 200).json({ data: { guest_id, blocked: true, already_blocked: !created }, trace_id: req.traceId });
  }));

  r.post('/blocks/remove', requireRole('host'), validateBody(unblockSchema), asyncHandler(async (req, res) => {
    const removed = await repo.removeBlock(req.user.id, req.body.guest_id);
    return res.status(200).json({ data: { guest_id: req.body.guest_id, blocked: false, was_blocked: removed }, trace_id: req.traceId });
  }));

  r.post('/blocks/list', requireRole('host'), validateBody(Joi.object({})), asyncHandler(async (req, res) => {
    const rows = await repo.listBlocks(req.user.id);
    const items = rows.map((b) => ({
      guest_id: b.guest_id,
      guest_name: `${b.first_name}${b.last_initial ? ` ${b.last_initial}.` : ''}`,
      reason: b.reason,
      blocked_at: b.created_at,
    }));
    return res.status(200).json({ data: { items, total: items.length }, trace_id: req.traceId });
  }));

  const reply = (req, res, data) => res.status(200).json({ data, trace_id: req.traceId });

  // For the guest or host on the booking (or an admin). Before the worker writes the row,
  // the Idempotency-Key record lets us answer PENDING so the client can keep checking.
  r.post(
    '/bookings/get',
    requireRole('guest', 'host'),
    validateBody(getSchema),
    asyncHandler(async (req, res) => {
      const row = await repo.findReservation(req.body.reservation_id);
      if (!row) {
        // Accepted but not written by the worker yet. Only the guest who asked can see it.
        const pending = await repo.findPendingReservation(req.body.reservation_id);
        if (!pending) throw Errors.notFound('Reservation');
        if (req.user.role !== 'admin' && pending.owner_id !== req.user.id) throw Errors.forbidden();
        return reply(req, res, { reservation_id: pending.reservation_id, status: pending.status });
      }
      const { id, role } = req.user;
      if (role !== 'admin' && row.guest_id !== id && row.host_id !== id) throw Errors.forbidden();
      const history = await repo.listStatusHistory(row.reservation_id);
      return reply(req, res, shapeReservation(row, history, repo.toIso));
    }),
  );

  // Owning host only: reservations for one of their properties.
  r.post(
    '/bookings/byProperty',
    requireRole('host'),
    validateBody(byPropertySchema),
    asyncHandler(async (req, res) => {
      const { property_id, status, from, to, page, page_size } = req.body;
      if (from && to && to < from) throw Errors.validation([{ field: 'to', issue: 'must not be before from' }]);
      const property = await repo.findPropertyOwner(property_id);
      if (!property) throw Errors.notFound('Property');
      if (req.user.role !== 'admin' && property.host_id !== req.user.id) throw Errors.forbidden();

      const { rows, total } = await repo.listByProperty({ propertyId: property_id, statuses: status, from, to, page, pageSize: page_size });
      return reply(req, res, {
        items: rows.map((x) => ({
          reservation_id: x.reservation_id, guest_id: x.guest_id, check_in: x.check_in, check_out: x.check_out,
          guest_count: x.guest_count, total: Number(x.total_price), status: x.status, booking_datetime: repo.toIso(x.booking_datetime),
        })),
        page, page_size, total,
      });
    }),
  );

  // Guests can only ask for their own stays. Includes review prompts.
  r.post(
    '/bookings/byGuest',
    requireRole('guest'),
    validateBody(byGuestSchema),
    asyncHandler(async (req, res) => {
      const { guest_id, status, page, page_size } = req.body;
      if (req.user.role !== 'admin' && guest_id !== req.user.id) throw Errors.forbidden();

      const { rows, total } = await repo.listByGuest({ guestId: guest_id, statuses: status, page, pageSize: page_size });
      const reviewed = await repo.reviewedReservationIds(rows.filter((x) => x.status === 'COMPLETED').map((x) => x.reservation_id));
      const names = await repo.propertySummaries([...new Set(rows.map((x) => x.property_id))]);
      return reply(req, res, {
        items: rows.map((x) => {
          // property_title and city are extra fields on top of the API doc, so the trips page can show names
          const item = {
            reservation_id: x.reservation_id, property_id: x.property_id, check_in: x.check_in, check_out: x.check_out,
            status: x.status, total: Number(x.total_price),
            property_title: names.get(x.property_id)?.title ?? null, city: names.get(x.property_id)?.city ?? null,
          };
          if (x.status === 'COMPLETED') item.review_due = !reviewed.has(x.reservation_id);
          return item;
        }),
        page, page_size, total,
      });
    }),
  );
  // Host approves a pending request. The worker confirms it and publishes booking.confirmed.
  r.post(
    '/bookings/approve',
    requireRole('host'),
    requireIdempotencyKey,
    validateBody(approveSchema),
    asyncHandler(async (req, res) => {
      if (await replayIfSeen(req, res)) return;
      const row = await mustFindReservation(req.body.reservation_id);
      assertOwningHost(req, row);
      assertState(row, ['REQUESTED'], 'approve');
      return accept(req, res, {
        topic: TOPICS.BOOKING_APPROVED, row, status: 'APPROVING',
        payload: { reservation_id: row.reservation_id, host_id: row.host_id, requested_by: req.user.id },
      });
    }),
  );

  // Host declines a pending request. The worker releases the nights.
  r.post(
    '/bookings/decline',
    requireRole('host'),
    requireIdempotencyKey,
    validateBody(declineSchema),
    asyncHandler(async (req, res) => {
      if (await replayIfSeen(req, res)) return;
      const row = await mustFindReservation(req.body.reservation_id);
      assertOwningHost(req, row);
      assertState(row, ['REQUESTED'], 'decline');
      return accept(req, res, {
        topic: TOPICS.BOOKING_DECLINED, row, status: 'DECLINING',
        payload: { reservation_id: row.reservation_id, host_id: row.host_id, requested_by: req.user.id, reason: req.body.reason },
      });
    }),
  );

  // The guest on the booking or its host. A guest cannot cancel within 24 hours of check-in (see policy.js).
  r.post(
    '/bookings/cancel',
    requireRole('guest', 'host'),
    requireIdempotencyKey,
    validateBody(cancelSchema),
    asyncHandler(async (req, res) => {
      if (await replayIfSeen(req, res)) return;
      const row = await mustFindReservation(req.body.reservation_id);
      const { id, role } = req.user;
      if (role !== 'admin' && row.guest_id !== id && row.host_id !== id) throw Errors.forbidden();
      assertState(row, ['REQUESTED', 'CONFIRMED'], 'cancel');
      if (role === 'guest' && !guestMayCancel(row.check_in)) {
        throw Errors.businessRule(`Guests cannot cancel within ${GUEST_CANCEL_WINDOW_HOURS} hours of check-in.`); // same text as the API doc example
      }
      return accept(req, res, {
        topic: TOPICS.BOOKING_CANCEL_REQUESTED, row, status: 'CANCELLING',
        payload: { reservation_id: row.reservation_id, requested_by: id, cancellation_reason: req.body.cancellation_reason },
      });
    }),
  );

  return r;
}

module.exports = { buildRouter };
