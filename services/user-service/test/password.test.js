process.env.NODE_ENV = 'test';
process.env.BCRYPT_ROUNDS = '4';
const test = require('node:test');
const assert = require('node:assert');
const { createApp, logger } = require('@airbnb/common');
const { buildRouter } = require('../src/routes');
const { hashPassword, verifyPassword } = require('../src/auth');

// One account of each kind, with a real bcrypt hash, kept in memory.
function fakeAccounts(prefix, id) {
  const state = { hash: null, deleted: false };
  return {
    state,
    async findPasswordHash(x) { return x === id && !state.deleted ? state.hash : null; },
    async setPasswordHash(x, hash) { if (x !== id || state.deleted) return false; state.hash = hash; return true; },
  };
}

async function setup() {
  const guests = fakeAccounts('gst', 'gst_0001');
  const hosts = fakeAccounts('hst', 'hst_0001');
  guests.state.hash = await hashPassword('old-password-1');
  hosts.state.hash = await hashPassword('old-password-2');
  const app = createApp({ name: 'user-test', logger });
  app.use(buildRouter({ bus: { publish: async () => {} }, guests, hosts, revocation: { markRevoked: async () => true } }));
  app.finalize();
  const server = app.listen(0);
  const call = async (body, user) => {
    const headers = { 'Content-Type': 'application/json' };
    if (user) Object.assign(headers, { 'X-User-Id': user.id, 'X-User-Role': user.role });
    const res = await fetch(`http://127.0.0.1:${server.address().port}/auth/password/change`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { guests, hosts, call, close: () => server.close() };
}

const GUEST = { id: 'gst_0001', role: 'guest' };
const HOST = { id: 'hst_0001', role: 'host' };

test('a guest changes their own password and the new one works', async () => {
  const { guests, call, close } = await setup();
  try {
    const res = await call({ current_password: 'old-password-1', new_password: 'brand-new-pass-9' }, GUEST);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.changed, true);
    assert.strictEqual(await verifyPassword('brand-new-pass-9', guests.state.hash), true);
    assert.strictEqual(await verifyPassword('old-password-1', guests.state.hash), false);
  } finally { close(); }
});

test('a host changes their own password, and an admin (a host account) can too', async () => {
  const { hosts, call, close } = await setup();
  try {
    assert.strictEqual((await call({ current_password: 'old-password-2', new_password: 'another-pass-77' }, HOST)).status, 200);
    assert.strictEqual(await verifyPassword('another-pass-77', hosts.state.hash), true);
    const admin = await call({ current_password: 'another-pass-77', new_password: 'admin-pass-1234' }, { id: 'hst_0001', role: 'admin' });
    assert.strictEqual(admin.status, 200);
  } finally { close(); }
});

test('a wrong current password changes nothing', async () => {
  const { guests, call, close } = await setup();
  try {
    const before = guests.state.hash;
    const res = await call({ current_password: 'not-my-password', new_password: 'brand-new-pass-9' }, GUEST);
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error.details[0].field, 'current_password');
    assert.strictEqual(guests.state.hash, before);
  } finally { close(); }
});

test('the new password must be different, long enough and short enough for bcrypt', async () => {
  const { call, close } = await setup();
  try {
    assert.strictEqual((await call({ current_password: 'old-password-1', new_password: 'old-password-1' }, GUEST)).status, 400);
    assert.strictEqual((await call({ current_password: 'old-password-1', new_password: 'short' }, GUEST)).status, 400);
    assert.strictEqual((await call({ current_password: 'old-password-1', new_password: 'x'.repeat(80) }, GUEST)).status, 400);
    assert.strictEqual((await call({ current_password: 'old-password-1', new_password: 'fine-new-pass-1', guest_id: 'gst_9' }, GUEST)).status, 400, 'no account id in the body');
  } finally { close(); }
});

test('no token is refused, and a deleted account cannot change anything', async () => {
  const { guests, call, close } = await setup();
  try {
    assert.strictEqual((await call({ current_password: 'old-password-1', new_password: 'fine-new-pass-1' })).status, 401);
    guests.state.deleted = true;
    assert.strictEqual((await call({ current_password: 'old-password-1', new_password: 'fine-new-pass-1' }, GUEST)).status, 400);
  } finally { close(); }
});
