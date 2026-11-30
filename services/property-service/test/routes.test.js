process.env.NODE_ENV = 'test';
// Every endpoint listed in the API doc must exist (anything but 404).
// Keep this list in sync with the doc; add behaviour tests next to it as you implement.
const test = require('node:test');
const assert = require('node:assert');
const { getMysql, getRedis } = require('@airbnb/common');
const app = require('../src/index');

const ENDPOINTS = [
  ['POST', '/properties/create'],
  ['POST', '/properties/get'],
  ['POST', '/properties/update'],
  ['POST', '/properties/delete'],
  ['POST', '/properties/search'],
  ['POST', '/properties/save'],
  ['POST', '/properties/isSaved'],
  ['POST', '/properties/saved'],
  ['POST', '/properties/availability'],
];

test('property-service endpoints from the API doc are all routed', async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.strictEqual(health.status, 200);
    for (const [method, path] of ENDPOINTS) {
      const res = await fetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-User-Id': 'admin_test', 'X-User-Role': 'admin' },
        body: method === 'GET' ? undefined : '{}',
      });
      const body = await res.json();
      assert.ok(body.trace_id, `${method} ${path} response has trace_id`);
      assert.notStrictEqual(res.status, 404, `${method} ${path} is not routed`);
    }
  } finally {
    server.close();
  }
});

test('unknown route returns the common 404 error body', async () => {
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/nope`, { method: 'POST' });
    assert.strictEqual(res.status, 404);
    const body = await res.json();
    assert.strictEqual(body.error.code, 'NOT_FOUND');
  } finally {
    server.close();
  }
});

// Search now really queries MySQL and Redis; close those connections so the test process can exit.
test.after(async () => {
  await getMysql().end().catch(() => {});
  getRedis().disconnect();
});
