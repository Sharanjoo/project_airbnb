const test = require('node:test');
const assert = require('node:assert');
const { checkJwtSecret, DEV_SECRET } = require('../src/secrets');

const quiet = () => { const warned = []; return { warned, warn: (m) => warned.push(m) }; };

test('a real secret is fine and says nothing', () => {
  const log = quiet();
  assert.strictEqual(checkJwtSecret('svc', log, { JWT_SECRET: 'a'.repeat(64), NODE_ENV: 'production' }), 'ok');
  assert.strictEqual(log.warned.length, 0);
});

test('the public default only gets a loud warning in development', () => {
  const log = quiet();
  assert.strictEqual(checkJwtSecret('svc', log, { JWT_SECRET: DEV_SECRET, NODE_ENV: 'development' }), 'default');
  assert.strictEqual(checkJwtSecret('svc', log, {}), 'default', 'a missing secret counts as the default');
  assert.strictEqual(log.warned.length, 2);
  assert.match(log.warned[0], /public development default/);
});

test('production refuses to start with the default or no secret', () => {
  assert.throws(() => checkJwtSecret('svc', quiet(), { JWT_SECRET: DEV_SECRET, NODE_ENV: 'production' }), /public development default/);
  assert.throws(() => checkJwtSecret('svc', quiet(), { NODE_ENV: 'production' }), /JWT_SECRET/);
});
