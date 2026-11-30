import test from 'node:test';
import assert from 'node:assert/strict';
import { awaitingReceipt, deliveryStatus, statusLabel } from '../src/pages/shared/messageStatus.js';

test('statusLabel: the three API states', () => {
  assert.equal(statusLabel({ delivery_status: 'sent', read_at: null }), 'Sent');
  assert.equal(statusLabel({ delivery_status: 'delivered', read_at: null }), 'Delivered');
  assert.equal(statusLabel({ delivery_status: 'read', read_at: '2030-01-01T00:00:00.000Z' }), 'Read');
});

test('deliveryStatus: an API without delivery_status falls back to read_at; unknown values too', () => {
  assert.equal(deliveryStatus({ read_at: null }), 'sent');
  assert.equal(deliveryStatus({ read_at: '2030-01-01T00:00:00.000Z' }), 'read');
  assert.equal(deliveryStatus({ delivery_status: 'bogus', read_at: null }), 'sent');
});

test('awaitingReceipt: only while my latest message is unread', () => {
  const me = 'gst_1';
  const mine = (s) => ({ sender_id: me, delivery_status: s });
  const theirs = { sender_id: 'hst_1', delivery_status: 'delivered' };
  assert.equal(awaitingReceipt([], me), false);
  assert.equal(awaitingReceipt([theirs], me), false, 'nothing of mine');
  assert.equal(awaitingReceipt([mine('sent')], me), true);
  assert.equal(awaitingReceipt([mine('delivered'), theirs], me), true, 'their reply does not make mine read');
  assert.equal(awaitingReceipt([mine('sent'), mine('read')], me), false, 'the latest one decides');
});
