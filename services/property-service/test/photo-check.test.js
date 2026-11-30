const test = require('node:test');
const assert = require('node:assert');
const { decodeImage, MAX_BYTES } = require('../src/photoCheck');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(20)]);

test('real JPEG, PNG and WebP are accepted with the type they are', () => {
  assert.strictEqual(decodeImage(`data:image/png;base64,${PNG}`).contentType, 'image/png');
  assert.strictEqual(decodeImage(`data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]).toString('base64')}`).contentType, 'image/jpeg');
  assert.strictEqual(decodeImage(`data:image/webp;base64,${webp.toString('base64')}`).contentType, 'image/webp');
});

test('the declared type has to match the bytes', () => {
  assert.match(decodeImage(`data:image/jpeg;base64,${PNG}`).error, /not really JPEG/);
  assert.match(decodeImage(`data:image/webp;base64,${PNG}`).error, /not really WEBP/);
  assert.match(decodeImage(`data:image/png;base64,${Buffer.from('<?php echo 1; ?>').toString('base64')}`).error, /not really PNG/);
});

test('anything else is refused: SVG, GIF, HTML, other schemes, plain text, empty', () => {
  for (const bad of [
    `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>').toString('base64')}`,
    `data:image/gif;base64,${Buffer.from('GIF89a').toString('base64')}`,
    `data:text/html;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`,
    'javascript:alert(1)', 'http://example.com/a.png', 'hello', '', undefined, 'data:image/png;base64,',
  ]) assert.ok(decodeImage(bad).error, `refused: ${String(bad).slice(0, 40)}`);
});

test('the size limit', () => {
  const ok = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(MAX_BYTES - 3)]);
  assert.ok(decodeImage(`data:image/jpeg;base64,${ok.toString('base64')}`).data);
  const tooBig = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(MAX_BYTES)]);
  assert.match(decodeImage(`data:image/jpeg;base64,${tooBig.toString('base64')}`).error, /too large/);
});
