process.env.NODE_ENV = 'test';
process.env.BCRYPT_ROUNDS = '4';
const test = require('node:test');
const assert = require('node:assert');
const { createApp, logger } = require('@airbnb/common');
const { buildRouter } = require('../src/routes');
const { hashPassword, verifyPassword } = require('../src/auth');
const { hashToken } = require('../src/models/passwordReset');

function fakeAccounts(idField, id, email) {
  const row = { [idField]: id, email };
  const state = { hash: null };
  return {
    state,
    async findByEmail(e) { return e === email ? { ...row } : null; },
    async setPasswordHash(x, hash) { if (x !== id) return false; state.hash = hash; return true; },
  };
}

// The same rules as the real table: one use, an expiry, a limit per hour, the newest link replaces older ones.
function fakeResets() {
  const rows = new Map();
  const api = {
    rows,
    now: () => Date.now(),
    async issue(type, id) {
      const mine = [...rows.values()].filter((r) => r.type === type && r.id === id);
      if (mine.length >= 5) return null;
      mine.forEach((r) => { r.used = true; });
      const token = `${rows.size}`.padStart(2, '0').repeat(32);
      rows.set(hashToken(token), { type, id, used: false, expires: api.now() + 30 * 60000 });
      return token;
    },
    async consume(token) {
      const r = rows.get(hashToken(token));
      if (!r || r.used || r.expires <= api.now()) return null;
      r.used = true;
      return { account_type: r.type, account_id: r.id };
    },
    async cancelAll(type, id) { rows.forEach((r) => { if (r.type === type && r.id === id) r.used = true; }); },
  };
  return api;
}

async function setup() {
  const guests = fakeAccounts('guest_id', 'gst_0001', 'ana@example.com');
  const hosts = fakeAccounts('host_id', 'hst_0001', 'maya@example.com');
  guests.state.hash = await hashPassword('old-password-1');
  const resets = fakeResets();
  const mails = [];
  const mailer = { async sendMail(m) { mails.push(m); } };
  const app = createApp({ name: 'user-test', logger });
  app.use(buildRouter({ bus: { publish: async () => {} }, guests, hosts, resets, mailer, revocation: { markRevoked: async () => true } }));
  app.finalize();
  const server = app.listen(0);
  const call = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const tokenFrom = (mail) => /token=([0-9a-f]{64})/.exec(mail.text)[1];
  return { guests, hosts, resets, mails, call, tokenFrom, close: () => server.close() };
}

test('forgot: an account gets an email with a link, the answer is the same for an unknown email', async () => {
  const { mails, call, close } = await setup();
  try {
    const known = await call('/auth/password/forgot', { email: 'ana@example.com' });
    const unknown = await call('/auth/password/forgot', { email: 'nobody@example.com' });
    assert.strictEqual(known.status, 202);
    assert.deepStrictEqual(known.body.data, unknown.body.data, 'the same answer either way');
    assert.strictEqual(unknown.status, 202);
    assert.strictEqual(mails.length, 1, 'only the real account is emailed');
    assert.strictEqual(mails[0].to, 'ana@example.com');
    assert.match(mails[0].text, /reset-password\?token=[0-9a-f]{64}/);
  } finally { close(); }
});

test('reset: the link sets a new password and works only once', async () => {
  const { guests, mails, call, tokenFrom, close } = await setup();
  try {
    await call('/auth/password/forgot', { email: 'ana@example.com' });
    const token = tokenFrom(mails[0]);
    const done = await call('/auth/password/reset', { token, new_password: 'brand-new-pass-9' });
    assert.strictEqual(done.status, 200);
    assert.strictEqual(await verifyPassword('brand-new-pass-9', guests.state.hash), true);
    const again = await call('/auth/password/reset', { token, new_password: 'another-pass-123' });
    assert.strictEqual(again.status, 400, 'a link cannot be used twice');
    assert.strictEqual(await verifyPassword('brand-new-pass-9', guests.state.hash), true);
  } finally { close(); }
});

test('reset: an expired link, a made-up token and a weak password are all refused', async () => {
  const { resets, mails, call, tokenFrom, close } = await setup();
  try {
    await call('/auth/password/forgot', { email: 'ana@example.com' });
    const token = tokenFrom(mails[0]);
    assert.strictEqual((await call('/auth/password/reset', { token: 'ab'.repeat(32), new_password: 'brand-new-pass-9' })).status, 400);
    assert.strictEqual((await call('/auth/password/reset', { token, new_password: 'short' })).status, 400);
    const real = Date.now;
    resets.now = () => real() + 31 * 60000;
    assert.strictEqual((await call('/auth/password/reset', { token, new_password: 'brand-new-pass-9' })).status, 400, 'after 30 minutes');
    assert.strictEqual((await call('/auth/password/reset', { token: 'not-hex', new_password: 'brand-new-pass-9' })).status, 400);
  } finally { close(); }
});

test('reset: asking again cancels the older link', async () => {
  const { mails, call, tokenFrom, close } = await setup();
  try {
    await call('/auth/password/forgot', { email: 'ana@example.com' });
    await call('/auth/password/forgot', { email: 'ana@example.com' });
    const [first, second] = mails.map(tokenFrom);
    assert.strictEqual((await call('/auth/password/reset', { token: first, new_password: 'brand-new-pass-9' })).status, 400);
    assert.strictEqual((await call('/auth/password/reset', { token: second, new_password: 'brand-new-pass-9' })).status, 200);
  } finally { close(); }
});

test('forgot: too many requests for one account in an hour send no more email', async () => {
  const { mails, call, close } = await setup();
  try {
    for (let i = 0; i < 8; i++) assert.strictEqual((await call('/auth/password/forgot', { email: 'ana@example.com' })).status, 202);
    assert.strictEqual(mails.length, 5);
  } finally { close(); }
});

test('forgot: a host account works too, and a mail failure does not change the answer', async () => {
  const { hosts, mails, resets, call, tokenFrom, close } = await setup();
  try {
    await call('/auth/password/forgot', { email: 'maya@example.com', role: 'host' });
    const done = await call('/auth/password/reset', { token: tokenFrom(mails[0]), new_password: 'host-new-pass-77' });
    assert.strictEqual(done.status, 200);
    assert.strictEqual(await verifyPassword('host-new-pass-77', hosts.state.hash), true);
    resets.issue = async () => { throw new Error('db down'); };
    const failed = await call('/auth/password/forgot', { email: 'maya@example.com' });
    assert.strictEqual(failed.status, 202);
    assert.deepStrictEqual(failed.body.data, { sent: true });
  } finally { close(); }
});
