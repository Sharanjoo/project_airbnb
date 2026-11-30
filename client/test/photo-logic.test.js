import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_PHOTOS, fitWithin, checkFile, roomFor, moveToFront, dataUrlBytes, pickQuality, QUALITIES, TARGET_BYTES,
} from '../src/components/photoLogic.js';

test('a big picture is scaled down to 1600 on the long side, keeping its shape, and a small one is left alone', () => {
  assert.deepEqual(fitWithin(4000, 3000), { width: 1600, height: 1200 });
  assert.deepEqual(fitWithin(3000, 4000), { width: 1200, height: 1600 });
  assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 });
  assert.deepEqual(fitWithin(1600, 1600), { width: 1600, height: 1600 });
  assert.deepEqual(fitWithin(10000, 1), { width: 1600, height: 1 }, 'never a zero side');
});

test('only JPEG, PNG and WebP files are taken, and only while there is room', () => {
  const file = (type, size = 1000, name = 'a') => ({ type, size, name });
  assert.equal(checkFile(file('image/jpeg'), 0), null);
  assert.equal(checkFile(file('image/png'), 9), null);
  assert.equal(checkFile(file('image/webp'), 3), null);
  assert.match(checkFile(file('image/png'), MAX_PHOTOS), /at most 10/);
  assert.match(checkFile(file('image/svg+xml', 10, 'logo.svg'), 0), /logo.svg is not a JPEG, PNG or WebP/);
  assert.match(checkFile(file('image/gif'), 0), /not a JPEG/);
  assert.match(checkFile(file('application/pdf'), 0), /not a JPEG/);
  assert.match(checkFile(file('image/jpeg', 30 * 1024 * 1024, 'huge.jpg'), 0), /too big/);
});

test('when several files are picked, only as many as fit are taken', () => {
  const files = ['a', 'b', 'c', 'd'];
  assert.deepEqual(roomFor(8, files), { accepted: ['a', 'b'], skipped: ['c', 'd'] });
  assert.deepEqual(roomFor(0, files), { accepted: files, skipped: [] });
  assert.deepEqual(roomFor(10, files), { accepted: [], skipped: files });
});

test('making a photo the cover moves it to the front and keeps the order of the rest', () => {
  assert.deepEqual(moveToFront(['a', 'b', 'c', 'd'], 'c'), ['c', 'a', 'b', 'd']);
  assert.deepEqual(moveToFront(['a', 'b'], 'a'), ['a', 'b']);
  assert.deepEqual(moveToFront(['a', 'b'], 'zzz'), ['a', 'b']);
});

test('the size of a data URL is the size of the picture inside it', () => {
  const bytes = Buffer.from('hello world!!'); // 13 bytes, base64 has padding
  assert.equal(dataUrlBytes(`data:image/png;base64,${bytes.toString('base64')}`), 13);
  assert.equal(dataUrlBytes(`data:image/png;base64,${Buffer.alloc(300).toString('base64')}`), 300);
});

test('shrinking picks the best quality that is small enough, and the smallest if none is', () => {
  assert.equal(pickQuality(() => 1000), QUALITIES[0]);
  assert.equal(pickQuality((q) => (q <= 0.65 ? TARGET_BYTES : TARGET_BYTES + 1)), 0.65);
  assert.equal(pickQuality(() => TARGET_BYTES * 3), QUALITIES.at(-1));
});
