// The notification inbox.
//
// A pushed event is a live banner and then it is gone. The inbox keeps what a person
// should be told, so they can open it later: who it is for, a short title and line of
// text, and the page it points to. One event can make a notification for one person or
// for two (a cancelled stay tells both the guest and the host).
//
// Stored in MongoDB `notifications`. The pair (user_id, event_id) is unique, so an event
// that Kafka delivers twice is stored once. Nothing here holds message text: a new
// message only says that a message arrived.
const { getMongo, TOPICS } = require('@airbnb/common');

const MAX_PAGE = 50;

// What a person can switch off. Booking updates are not on the list: a confirmed or cancelled
// stay always reaches you, like on Airbnb.
const OPTIONAL_KINDS = ['message', 'review', 'ai'];
const DEFAULT_PREFERENCES = Object.freeze({ message: true, review: true, ai: true });

/** Should a notification of this kind be kept and pushed, given the person's choices? */
const isEnabled = (kind, prefs) => !OPTIONAL_KINDS.includes(kind) || prefs[kind] !== false;

const dates = (p) => (p.check_in && p.check_out ? `${p.check_in} to ${p.check_out}` : 'your dates');

const REJECT_TEXT = {
  DATE_CONFLICT: 'Those dates are no longer available.',
  GUEST_DELETED: 'The request could not be completed.',
  GUEST_BLOCKED: 'The host is not able to host this stay.',
  NO_HOST_RESPONSE: 'The host did not answer in time.',
};

const CHANGE_TEXT = {
  DATE_CONFLICT: 'The new dates are no longer available.',
  NOT_CONFIRMED: 'The stay is no longer confirmed.',
  NO_HOST_RESPONSE: 'The host did not answer in time.',
};

function rejectedBody(p) {
  if (p.reason && REJECT_TEXT[p.reason]) return REJECT_TEXT[p.reason];
  if (p.new_status === 'EXPIRED') return 'The host did not answer in time.';
  if (p.reason) return `The host declined: ${p.reason}`;
  return 'The host declined the request.';
}

function stars(n) {
  const rating = Number(n);
  return Number.isFinite(rating) ? `${rating}-star` : 'new';
}

/**
 * The notifications one event should create: a list of
 * { user_id, kind, title, body, link }. Events nobody needs to hear about make none.
 */
function notificationsFor(env) {
  const p = env.payload || {};
  const out = [];
  const add = (user_id, kind, title, body, link) => { if (user_id) out.push({ user_id, kind, title, body, link }); };

  switch (env.event_type) {
    case TOPICS.BOOKING_REQUESTED:
      add(p.host_id, 'booking', 'New booking request', `A guest asked to stay ${dates(p)}.`, '/host/requests');
      break;
    case TOPICS.BOOKING_CONFIRMED:
      add(p.guest_id, 'booking', 'Booking confirmed', `Your stay ${dates(p)} is confirmed.`, '/bookings');
      add(p.host_id, 'booking', 'Booking confirmed', `The stay ${dates(p)} is confirmed.`, '/host/requests');
      break;
    case TOPICS.BOOKING_REJECTED:
      add(p.guest_id, 'booking', 'Request not accepted', rejectedBody(p), '/bookings');
      break;
    case TOPICS.BOOKING_CANCELLED:
      add(p.guest_id, 'booking', 'Booking cancelled', `The stay ${dates(p)} was cancelled.`, '/bookings');
      add(p.host_id, 'booking', 'Booking cancelled', `The stay ${dates(p)} was cancelled.`, '/host/requests');
      break;
    case TOPICS.BOOKING_COMPLETED:
      add(p.guest_id, 'review', 'How was your stay?', 'Your stay is complete. You can leave a review.', '/bookings');
      add(p.host_id, 'booking', 'Stay completed', `The stay ${dates(p)} is complete.`, '/host/requests');
      break;
    case TOPICS.BOOKING_CHANGE_REQUESTED:
      add(p.host_id, 'booking', 'Date change requested', `A guest asked to move ${p.old_check_in} to ${p.old_check_out} over to ${p.check_in} to ${p.check_out}.`, '/host/requests');
      break;
    case TOPICS.BOOKING_CHANGED:
      if (p.decision === 'ACCEPTED') {
        add(p.guest_id, 'booking', 'New dates confirmed', `Your stay now runs ${p.check_in} to ${p.check_out}.`, '/bookings');
        add(p.host_id, 'booking', 'Dates changed', `The stay moved to ${p.check_in} to ${p.check_out}.`, '/host/requests');
      } else if (p.decision === 'DECLINED') {
        add(p.guest_id, 'booking', 'Date change declined', `The host kept your original dates, ${p.previous_check_in} to ${p.previous_check_out}.${p.reason ? ` Reason: ${p.reason}` : ''}`, '/bookings');
      } else if (p.decision === 'CANCELLED') {
        add(p.host_id, 'booking', 'Date change withdrawn', 'The guest withdrew their request. The original dates stay.', '/host/requests');
      } else {
        add(p.guest_id, 'booking', 'Date change not made', `${CHANGE_TEXT[p.reason] || 'The change could not be made.'} Your original dates stay.`, '/bookings');
      }
      break;
    case TOPICS.MESSAGE_SENT:
      add(p.receiver_id, 'message', 'New message', 'You have a new message.', '/messages');
      break;
    case TOPICS.REVIEW_CREATED:
      if (p.review_type === 'guest') {
        // a host's review of a guest: the guest is told, the listing is not involved
        add(p.guest_id, 'review', 'Your host reviewed you', 'A host left a review about your stay. You can read it in your account.', '/account');
        break;
      }
      add(p.host_id, 'review', `New ${stars(p.rating)} review`, 'A guest reviewed one of your listings.', '/host/reviews');
      break;
    case TOPICS.REVIEW_RESPONDED:
      add(p.guest_id, 'review', 'The host replied to your review', 'Open the listing to read the reply.', p.property_id ? `/properties/${p.property_id}` : '/bookings');
      break;
    case TOPICS.AI_RESULTS:
      add(p.user_id, 'ai', 'Your recommendation is ready', 'The agents finished. Open AI match to review the result.', '/ai');
      break;
    default:
      break;
  }
  return out;
}

let indexReady = false;
async function col(getDb) {
  const c = (await getDb()).collection('notifications');
  if (!indexReady) {
    // The init script only runs on an empty volume, so existing databases get the
    // indexes here (a no-op when they are already there).
    await c.createIndex({ user_id: 1, event_id: 1 }, { unique: true });
    await c.createIndex({ user_id: 1, created_at: -1 });
    await c.createIndex({ user_id: 1, read_at: 1 });
    indexReady = true;
  }
  return c;
}

const toApi = (doc) => {
  if (!doc) return null;
  const { _id, ...rest } = doc; // eslint-disable-line no-unused-vars
  return rest;
};

let prefIndexReady = false;
async function prefCol(getDb) {
  const c = (await getDb()).collection('notification_preferences');
  if (!prefIndexReady) {
    await c.createIndex({ user_id: 1 }, { unique: true });
    prefIndexReady = true;
  }
  return c;
}

/** Data access for the inbox. getDb is injectable so tests can use a fake. */
function createStore({ getDb = getMongo, newId } = {}) {
  const idOf = newId || (() => `ntf_${require('crypto').randomUUID().replace(/-/g, '')}`);
  return {
    /** Store one notification. Returns the stored document, or null if this event was already stored for the user. */
    async add(n, env) {
      const doc = {
        notification_id: idOf(),
        user_id: n.user_id,
        event_id: env.event_id,
        event_type: env.event_type,
        trace_id: env.trace_id,
        kind: n.kind,
        title: n.title,
        body: n.body,
        link: n.link,
        created_at: new Date().toISOString(),
        read_at: null,
      };
      try {
        await (await col(getDb)).insertOne({ ...doc });
        return doc;
      } catch (err) {
        if (err.code === 11000) return null;
        throw err;
      }
    },

    async list(userId, { limit = 20, unreadOnly = false, before = null } = {}) {
      const filter = { user_id: userId };
      if (unreadOnly) filter.read_at = null;
      if (before) filter.created_at = { $lt: before };
      const size = Math.min(Math.max(Number(limit) || 20, 1), MAX_PAGE);
      const c = await col(getDb);
      const rows = await c.find(filter).sort({ created_at: -1, notification_id: -1 }).limit(size + 1).toArray();
      const more = rows.length > size;
      const items = rows.slice(0, size).map(toApi);
      return { items, has_more: more, next_before: more ? items[items.length - 1].created_at : null };
    },

    async unreadCount(userId) {
      return (await col(getDb)).countDocuments({ user_id: userId, read_at: null });
    },

    /** Mark the given ids read, only for this user. Returns how many changed. */
    async markRead(userId, ids) {
      const r = await (await col(getDb)).updateMany(
        { user_id: userId, notification_id: { $in: ids }, read_at: null },
        { $set: { read_at: new Date().toISOString() } },
      );
      return r.modifiedCount;
    },

    /** The person's choices, with everything on unless they turned it off. */
    async getPreferences(userId) {
      const doc = await (await prefCol(getDb)).findOne({ user_id: userId });
      return { ...DEFAULT_PREFERENCES, ...((doc && doc.kinds) || {}) };
    },

    /** Save choices for the optional kinds only, and return the full set. */
    async setPreferences(userId, changes) {
      const kinds = {};
      for (const k of OPTIONAL_KINDS) if (typeof changes[k] === 'boolean') kinds[`kinds.${k}`] = changes[k];
      if (Object.keys(kinds).length) {
        await (await prefCol(getDb)).updateOne(
          { user_id: userId },
          { $set: { ...kinds, updated_at: new Date().toISOString() }, $setOnInsert: { user_id: userId } },
          { upsert: true },
        );
      }
      return this.getPreferences(userId);
    },

    async markAllRead(userId) {
      const r = await (await col(getDb)).updateMany(
        { user_id: userId, read_at: null },
        { $set: { read_at: new Date().toISOString() } },
      );
      return r.modifiedCount;
    },
  };
}

module.exports = { notificationsFor, createStore, isEnabled, OPTIONAL_KINDS, DEFAULT_PREFERENCES, MAX_PAGE };
