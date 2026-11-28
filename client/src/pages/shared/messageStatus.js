// Delivery status of your own messages on the Messages page (slice 1).
// The API sends delivery_status: sent -> delivered (the receiver's client fetched it) -> read.
// An older API without the field still works from read_at.

const LABELS = { sent: 'Sent', delivered: 'Delivered', read: 'Read' };

/** 'sent' | 'delivered' | 'read' */
export function deliveryStatus(m) {
  if (LABELS[m.delivery_status]) return m.delivery_status;
  return m.read_at ? 'read' : 'sent';
}

export const statusLabel = (m) => LABELS[deliveryStatus(m)];

/**
 * True while your latest message in the conversation has not been read yet. There is no
 * push for receipts, so the open conversation refreshes now and then until it is.
 */
export function awaitingReceipt(messages, me) {
  const mine = messages.filter((m) => m.sender_id === me);
  return mine.length > 0 && deliveryStatus(mine[mine.length - 1]) !== 'read';
}
