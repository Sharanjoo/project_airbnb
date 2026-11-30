import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeNotifications, markIdsRead, markAllAsRead, countUnread, badgeText, ago, safeLink,
} from '../src/components/notifications.js';
import { backoffDelay } from '../src/api/useLiveUpdates.js';

const n = (id, at, read = null) => ({ notification_id: id, created_at: at, read_at: read, title: id });

test('merging keeps newest first and one entry per notification', () => {
  const list = mergeNotifications([n('a', '2026-11-29T10:00:00Z'), n('b', '2026-11-29T11:00:00Z')], [n('c', '2026-11-29T12:00:00Z'), n('a', '2026-11-29T10:00:00Z')]);
  assert.deepEqual(list.map((x) => x.notification_id), ['c', 'b', 'a']);
});

test('a repeat of a notification that is already read stays read', () => {
  const list = mergeNotifications([n('a', '2026-11-29T10:00:00Z', 'now')], [n('a', '2026-11-29T10:00:00Z', null)]);
  assert.equal(list[0].read_at, 'now');
});

test('marking read changes only the named ones, and counting follows', () => {
  const list = [n('a', '1'), n('b', '2'), n('c', '3', 'x')];
  assert.equal(countUnread(list), 2);
  const after = markIdsRead(list, ['a', 'c'], 'T');
  assert.equal(after[0].read_at, 'T');
  assert.equal(after[1].read_at, null);
  assert.equal(after[2].read_at, 'x', 'an already read one keeps its time');
  assert.equal(countUnread(markAllAsRead(list)), 0);
});

test('the bell badge is empty at zero and stops at 9+', () => {
  assert.equal(badgeText(0), '');
  assert.equal(badgeText(3), '3');
  assert.equal(badgeText(9), '9');
  assert.equal(badgeText(10), '9+');
  assert.equal(badgeText(250), '9+');
});

test('time labels', () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  assert.equal(ago('2026-11-29T11:59:50Z', now), 'just now');
  assert.equal(ago('2026-11-29T11:55:00Z', now), '5 min ago');
  assert.equal(ago('2026-11-29T09:00:00Z', now), '3 h ago');
  assert.equal(ago('2026-11-28T12:00:00Z', now), '1 day ago');
  assert.equal(ago('2026-11-26T12:00:00Z', now), '3 days ago');
});

test('only links inside the app are followed', () => {
  assert.equal(safeLink('/host/reviews'), '/host/reviews');
  assert.equal(safeLink('/properties/prp_1'), '/properties/prp_1');
  assert.equal(safeLink('https://evil.example'), null);
  assert.equal(safeLink('//evil.example'), null);
  assert.equal(safeLink('javascript:alert(1)'), null);
  assert.equal(safeLink(undefined), null);
});

test('reconnect waits longer each time, never more than 30 seconds', () => {
  const none = () => 0;
  const full = () => 1;
  assert.equal(backoffDelay(0, none), 500);
  assert.equal(backoffDelay(0, full), 1000);
  assert.ok(backoffDelay(3, none) > backoffDelay(1, none));
  assert.equal(backoffDelay(20, full), 30000);
  assert.ok(backoffDelay(20, none) >= 15000);
});
