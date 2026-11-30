process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret';
// Basic protections at the front door: security headers on every answer, and a much lower limit
// on log in and password routes than on the rest of the API.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');

const upstream = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ path: req.url }));
});

function loadGateway(env) {
  Object.assign(process.env, env);
  delete require.cache[require.resolve('../src/index')];
  return require('../src/index').createGateway;
}
const post = (base, path) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

test.after(() => upstream.close());

test('every answer carries the security headers', async (t) => {
  await new Promise((r) => upstream.listen(0, r));
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const createGateway = loadGateway({ USER_SERVICE_URL: target, AUTH_RATE_LIMIT_PER_MIN: '10', RATE_LIMIT_PER_MIN: '1000' });
  const gw = createGateway({ accounts: { check: async () => 'active' } }).listen(0);
  const base = `http://127.0.0.1:${gw.address().port}`;
  t.after(() => gw.close());

  for (const res of [await post(base, '/api/v1/user/auth/login'), await post(base, '/api/v1/nope/x'), await fetch(`${base}/health`)]) {
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(res.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(res.headers.get('referrer-policy'), 'no-referrer');
  }
});

test('log in, password reset and password change are limited to a few tries a minute, the rest of the API is not', async (t) => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const createGateway = loadGateway({ USER_SERVICE_URL: target, PROPERTY_SERVICE_URL: target, AUTH_RATE_LIMIT_PER_MIN: '5', RATE_LIMIT_PER_MIN: '1000' });
  const gw = createGateway({ accounts: { check: async () => 'active' } }).listen(0);
  const base = `http://127.0.0.1:${gw.address().port}`;
  t.after(() => gw.close());

  const answers = [];
  for (let i = 0; i < 8; i++) answers.push((await post(base, '/api/v1/user/auth/login')).status);
  assert.deepStrictEqual(answers.slice(0, 5).filter((s) => s === 429), [], 'the first five tries get through');
  assert.deepStrictEqual(answers.slice(5), [429, 429, 429], 'then it stops');
  const limited = await post(base, '/api/v1/user/auth/password/forgot');
  assert.strictEqual(limited.status, 429, 'the reset routes share the same small allowance');
  assert.strictEqual((await limited.json()).error.code, 'RATE_LIMITED');
  // other routes are untouched by the login limit
  const search = await post(base, '/api/v1/property/properties/search');
  assert.notStrictEqual(search.status, 429);
});

test('a listing photo can be read without a login and does not use up the allowance, but changing photos needs a login', async (t) => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const createGateway = loadGateway({ PROPERTY_SERVICE_URL: target, RATE_LIMIT_PER_MIN: '10', AUTH_RATE_LIMIT_PER_MIN: '10' });
  const gw = createGateway({ accounts: { check: async () => 'active' } }).listen(0);
  const base = `http://127.0.0.1:${gw.address().port}`;
  t.after(() => gw.close());

  // more reads than the allowance of 10 a minute: every one gets through
  for (let i = 0; i < 12; i++) {
    const res = await fetch(`${base}/api/v1/property/photos/pho_abc123`);
    assert.strictEqual(res.status, 200, `image read ${i + 1}`);
  }
  assert.strictEqual((await post(base, '/api/v1/property/properties/photos/add')).status, 401, 'adding a photo needs a login');
  assert.strictEqual((await post(base, '/api/v1/property/photos/pho_abc123')).status, 401, 'only reading (GET) is public');
  assert.strictEqual((await fetch(`${base}/api/v1/property/photos/..%2Fsecret`)).status, 401, 'only a real photo id is public');
  assert.strictEqual((await fetch(`${base}/api/v1/property/photos/pho_abc123/extra`)).status, 401);
});
