// The inbox over HTTP. The API gateway checks the token and forwards the user in the
// X-User-Id header, like it does for every other service; a call without it is refused.
//
//   POST /notifications/list         { limit?, unread_only?, before? }  returns items, unread_count, has_more
//   POST /notifications/markRead     { ids: [notification_id, ...] }    returns marked, unread_count
//   POST /notifications/markAllRead  {}                                 returns marked, unread_count
//   POST /notifications/preferences  {}                                 returns { message, review, ai }
//   POST /notifications/preferences/set  { message?, review?, ai? }     returns the full set
//
// Only the caller's own notifications are ever read or changed.
const MAX_BODY = 16 * 1024;
const MAX_IDS = 100;

class ApiProblem extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function send(res, status, traceId, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  if (traceId) res.setHeader('X-Trace-Id', traceId);
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new ApiProblem(413, 'VALIDATION_ERROR', 'Request body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        return resolve(parsed);
      } catch {
        return reject(new ApiProblem(400, 'VALIDATION_ERROR', 'Request body must be a JSON object.'));
      }
    });
    req.on('error', reject);
  });
}

const ROUTES = {
  '/notifications/list': async (user, body, store) => {
    const allowed = ['limit', 'unread_only', 'before'];
    for (const k of Object.keys(body)) if (!allowed.includes(k)) throw new ApiProblem(400, 'VALIDATION_ERROR', `Unknown field: ${k}`);
    if (body.limit !== undefined && (!Number.isInteger(body.limit) || body.limit < 1 || body.limit > 50)) {
      throw new ApiProblem(400, 'VALIDATION_ERROR', 'limit must be a whole number from 1 to 50.');
    }
    if (body.before !== undefined && (typeof body.before !== 'string' || Number.isNaN(Date.parse(body.before)))) {
      throw new ApiProblem(400, 'VALIDATION_ERROR', 'before must be a timestamp.');
    }
    const page = await store.list(user, { limit: body.limit, unreadOnly: body.unread_only === true, before: body.before });
    return { ...page, unread_count: await store.unreadCount(user) };
  },

  '/notifications/markRead': async (user, body, store) => {
    const { ids } = body;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS || !ids.every((x) => typeof x === 'string' && x)) {
      throw new ApiProblem(400, 'VALIDATION_ERROR', `ids must be a list of 1 to ${MAX_IDS} notification ids.`);
    }
    const marked = await store.markRead(user, ids);
    return { marked, unread_count: await store.unreadCount(user) };
  },

  '/notifications/preferences': async (user, body, store) => {
    if (Object.keys(body).length) throw new ApiProblem(400, 'VALIDATION_ERROR', 'This call takes no fields.');
    return store.getPreferences(user);
  },

  '/notifications/preferences/set': async (user, body, store) => {
    const allowed = ['message', 'review', 'ai'];
    const keys = Object.keys(body);
    if (!keys.length) throw new ApiProblem(400, 'VALIDATION_ERROR', 'Send at least one of: message, review, ai.');
    for (const k of keys) {
      if (!allowed.includes(k)) throw new ApiProblem(400, 'VALIDATION_ERROR', `Unknown field: ${k}. Booking updates cannot be switched off.`);
      if (typeof body[k] !== 'boolean') throw new ApiProblem(400, 'VALIDATION_ERROR', `${k} must be true or false.`);
    }
    return store.setPreferences(user, body);
  },

  '/notifications/markAllRead': async (user, body, store) => {
    const marked = await store.markAllRead(user);
    return { marked, unread_count: 0 };
  },
};

/**
 * Handle one HTTP request. Returns true when the request was an inbox call (and has been
 * answered), false when it is not one of ours.
 */
async function handleInbox(req, res, store, logger) {
  const path = (req.url || '').split('?')[0];
  const route = ROUTES[path];
  if (!route) return false;
  const traceId = req.headers['x-trace-id'];
  try {
    if (req.method !== 'POST') throw new ApiProblem(405, 'VALIDATION_ERROR', 'Use POST.');
    const user = req.headers['x-user-id'];
    if (!user) throw new ApiProblem(401, 'UNAUTHENTICATED', 'Missing or invalid token.');
    if (!store) throw new ApiProblem(503, 'DEPENDENCY_UNAVAILABLE', 'The inbox is not available.');
    const body = await readBody(req);
    const data = await route(String(user), body, store);
    send(res, 200, traceId, { data, trace_id: traceId });
  } catch (err) {
    if (err instanceof ApiProblem) {
      send(res, err.status, traceId, { error: { code: err.code, message: err.message, details: [], retryable: false }, trace_id: traceId });
    } else {
      logger.error('inbox call failed', { trace_id: traceId, error: err.message });
      send(res, 503, traceId, { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'MongoDB is unavailable.', details: [], retryable: true }, trace_id: traceId });
    }
  }
  return true;
}

module.exports = { handleInbox, ROUTES };
