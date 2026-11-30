# Slice 1: messaging

Owner: Farzaan. Covers the six messaging endpoints, the conversation that a booking
request opens, `message.sent`, and the Messages page. Each section gives the chosen
design, a rejected alternative and the trade-off, as section 13.13 of the spec requires.

## What is built

| Piece | Where |
| --- | --- |
| Six endpoints | `services/messaging-service/src/routes.js` |
| MongoDB data access (threads, messages) | `src/models/threads.js`, `src/models/messages.js` |
| Read-only MySQL lookups (listing, reservation, display names) | `src/models/directory.js` |
| `message.sent` publishing, shared by the API and the worker | `src/delivery.js` |
| Messaging worker (`messaging-cg`, `booking.requested`) | `src/worker.js` |
| Messages page | `client/src/pages/shared/Messages.jsx`, `Messages.css` |
| End-to-end check | `scripts/smoke-messaging.js` (`npm run smoke:messaging`) |

No schema changes: the collections and indexes in `infra/mongo/init/001_init.js` are
used as they are. The API doc is not in the repo, so request and response shapes
follow the route stubs, the existing `sendSchema` and the repo conventions
(`{ data, trace_id }`, `{ items, page, page_size, total }`). They are listed below
so they can be checked against the doc. `delivery_status` follows the API doc (§6).

## Endpoints

All need a guest or host token (the gateway already treats `/api/v1/messaging/*` as protected).

| Endpoint | Body | Answer |
| --- | --- | --- |
| `POST /threads/open` | `{ property_id }` (guest asking about a listing) **or** `{ reservation_id }` (guest or host of that booking) | The thread, `201` if created, `200` if it existed |
| `POST /threads/get` | `{ thread_id }` | The thread |
| `POST /threads/byUser` | `{ page?, page_size? ≤ 50, user_id? }` (`user_id` must be the caller) | `{ items, page, page_size, total }`, most recent message first |
| `POST /messages/list` | `{ thread_id, before?, limit? ≤ 100 }` | `{ items (oldest → newest), has_more, next_before }`; marks the caller's incoming messages in the page delivered |
| `POST /messages/send` | `{ thread_id, message_text ≤ 2000, client_message_id? ≤ 64 }` | The message, `201` new, `200` if that `client_message_id` was already sent |
| `POST /messages/markRead` | `{ thread_id, up_to_message_id? }` | `{ thread_id, marked_read, unread_count }` |

A thread as returned: `thread_id, guest_id, host_id, property_id, reservation_ids, created_at, last_message { message_id, sender_id, preview, timestamp } | null`, plus, for the caller, `property_title`, `counterpart { user_id, name }` and `unread_count`. Guests appear as "First L.", hosts by name; no email or phone.

A message: `message_id, thread_id, sender_id, receiver_id, message_text, timestamp, delivery_status ('sent' | 'delivered' | 'read'), delivered_at | null, read_at | null, client_message_id | null, reservation_id | null` (`reservation_id` is set on the note from a booking request).

Errors: `400` validation, `401` no token, `403` a host using `property_id` or `user_id` that is not the caller, `404` unknown **or not yours**, `409 IDEMPOTENCY_KEY_REUSED` (same `client_message_id`, different text), `410` paused listing, `503` Kafka down (the message is saved; resend with the same `client_message_id`).

## Who can see a conversation

**Chosen:** a thread is visible only to the two ids in `thread.participants` (guest and host). Every endpoint loads the thread and checks the caller's id from the token before doing anything else. A thread the caller is not in answers `404`, exactly like a missing one, so thread ids cannot be probed. Admins are not let in: the common `requireRole` passes admins everywhere, but the participant check is by id, not role.

**Rejected:** `403` for "exists but not yours". It is a little friendlier to debug but confirms that an id exists. **Rejected:** admin read access for moderation. Private messages stay private until the team agrees on a moderation feature and an audit trail.

## One conversation per guest, host and listing

**Chosen:** the existing unique index on `(guest_id, host_id, property_id)`. A booking request, a later booking of the same listing, and a guest's question from the listing page all land in the same thread; each reservation id is added to `reservation_ids`. Creation is an upsert on that index, so concurrent requests and redeliveries cannot make two threads (tested with 10 concurrent opens on MongoDB).

**Rejected:** one thread per reservation. It would split one relationship across many threads and the index in the repo already says otherwise.

## Booking request → thread and first message

`messaging-worker` (group `messaging-cg`) consumes `booking.requested`. It uses only fields booking-service sets from the token and the listing row, identical on `main` and `slice3/booking-reads`: `reservation_id, guest_id, host_id, property_id, guest_message`.

1. Create or reuse the thread, add the reservation id.
2. If `guest_message` has text, store it as a message from the guest to the host, timestamped with the event time (so a replay keeps it in place).
3. Publish `message.sent`.

**Duplicate protection.** The first message is stored under the dedupe key `booking:<reservation_id>` in the existing unique `client_message_id` index, so a redelivery, a retry or a replay from the start of the topic finds it instead of inserting another. A missing id in the payload is a `PermanentError` (straight to the DLQ). Tested: 5 concurrent deliveries and a replay give one thread, one message and one `message.sent`; rewinding `messaging-cg` to the earliest offset on the real broker reprocessed 11 events, all duplicates, with nothing new written or published.

`booking.requested` is announced before booking-worker checks the dates, so a thread can exist for a request that is later rejected. That is intentional: the guest can still ask about other dates.

## Sending without duplicates

**Chosen:** the client generates `client_message_id` (a UUID) once per message and reuses it on every retry. The server stores it namespaced as `<thread_id>:<sender_id>:<client_message_id>`, so one user's id can never collide with, or reveal, another user's message, and can never collide with `booking:*`. A repeat returns the stored message with `200`. The same id with different text is `409`.

**`message.sent` exactly when needed.** Each message has a `notified` flag (a one-field outbox). After storing, the service takes a short publish lease on the message, publishes, and sets `notified`. Concurrent duplicates that cannot take the lease do not publish. If Kafka is down the lease is released and the API answers `503`; the client's retry with the same `client_message_id` publishes it. Tested: 6 simultaneous retries give one message and one event.

**Rejected:** dedupe on the raw `client_message_id`. The index is global, so a value reused by two users would return one user's message to the other.

## Pagination and read status

**Chosen:** cursor pagination for history (`before` = the oldest message id the client has; ties on timestamp broken by id), because offsets shift while new messages arrive. The conversation list uses page numbers like the rest of the API. Read status is `read_at` per message, set by `markRead` for messages addressed to the caller; the sender sees "Read". Unread counts are computed per thread when listed (at most 50 threads per page).

**Rejected:** a counter on the thread document. It drifts under concurrent send and mark-read.

## Delivery status: sent, delivered, read

The API doc (§6) and spec section 4 give a message a `delivery_status` that moves sent → delivered → read.

**Chosen:** `delivery_status` is worked out from two timestamps on the message and is not stored itself:

| Status | When | Set by |
| --- | --- | --- |
| `sent` | The message is stored. Kafka accepting `message.sent` does **not** change this | `/messages/send`, or the worker for a booking note |
| `delivered` | `delivered_at` is set: **the authenticated recipient fetched the message**, text included, through `POST /messages/list` | That list call, for the recipient's own incoming messages in the page it returns |
| `read` | `read_at` is set | `POST /messages/markRead` (receiver only); it also fills `delivered_at` if still empty |

- **Only the receiver moves a message on.** Both updates filter on `receiver_id` = the caller, after the participant check, so the sender listing their own messages, an outsider, another host or an admin changes nothing (outsiders and admins get `404` as before).
- **Set once.** `delivered_at` is only written where it is empty, and only for messages not yet read, so repeats, concurrent list calls and retries never move it. The list answer is built from the stored values after the update, so concurrent fetches all show the same `delivered_at`. Ordering, pagination and the send dedupe are unchanged; a send retry returns the stored message with its current status.
- **Only what was returned.** A page of 30 delivers those 30; older messages stay `sent` until "Load earlier messages" fetches them.
- **No migration.** A message stored before `delivered_at` existed has no such field. It counts as `sent`, or as delivered at `read_at` once read (`delivered_at` in the API falls back to `read_at`). Mongo's `delivered_at: null` filter matches a missing field, so old messages are delivered normally. No new index: the update is by `_id`.
- **The Messages page** shows Sent, Delivered or Read on your own messages. There is no push for receipts (see Limitations), so while your latest message is unread, an open conversation refreshes its newest page every 5 seconds when the tab is visible.

**What "delivered" means, exactly:** the authenticated recipient's client fetched the message through the API. It does **not** confirm that the message was displayed, seen or acknowledged by a device; `read` (set when the recipient has the conversation open) is the closest thing to "seen". Why the fetch is the right moment: the `message.sent` push carries ids only (next section), on purpose, so the text reaches the recipient only when their client fetches it, which the Messages page does as soon as a push arrives and whenever a conversation opens. The server sees that fetch happen and knows who made it.

**Rejected:**
- *Delivered when Kafka accepts `message.sent`* (the existing `notified` flag). That only means the event was published. The receiver may have no socket open, and the push has no text anyway.
- *A WebSocket acknowledgement frame.* The socket belongs to the notification gateway (slice 4); acknowledging there would need a new client → gateway message, a call or event back to messaging, and a change to Timothy's service and the API contract. It would still only acknowledge ids, not the message.
- *A separate "mark delivered" endpoint.* It would add an endpoint the API doc does not have, and the client would call it right after the list call that already proves delivery.

## `message.sent` and private content

Payload: `{ message_id, thread_id, sender_id, receiver_id, timestamp }`. Key: `thread_id` (one conversation stays in order). Idempotency key: `message:<message_id>`. Actor: the sender (the guest, for a booking note). Trace: the request's trace id, or the booking request's for the first message.

**No message text, no preview, no `property_id`, `guest_id` or `host_id`.** The notification gateway pushes payloads to channels derived from those fields. With this payload `channelsFor()` routes `message.sent` to `user:<receiver_id>` only (asserted in `test/messaging.test.js`), and another user who asks to join that channel is ignored and gets nothing (checked end to end in `smoke:messaging`). The Messages page reacts to the push by fetching through `/messages/list`, where the participant check applies.

## Notification gateway authorization (resolved in slice 4)

Earlier versions of this page described three gaps in `services/notification-gateway/src/index.js`.
Timothy fixed all three, and the API gateway's deleted-account rule now applies to sockets too:

- **Channel authorization:** a socket only joins its own `user:<id>`, public `property:<id>` channels
  (public fields only) and AI tasks it owns (5b9e7e9, 196962b).
- **HS256 pinned** when the token is verified (5b9e7e9).
- **Deleted accounts:** a new socket from a deleted or unknown account is closed with 4401, and
  with 4503 if the check cannot run (c6b3788, #24). A socket opened before the deletion stays until
  it closes.

The `message.sent` payload above still carries ids only, so even a push to the right person never
contains message text.

## Messages page

`/messages` (already in the guest and host menus):

- **Conversation list:** counterpart name, listing, last message preview, unread badge.
- **History:** "Load earlier messages" uses the cursor, and Sent, Delivered or Read shows on your own messages.
- **Composer:** Enter sends and Shift+Enter adds a new line. A failed send shows **Retry**, which reuses the same `client_message_id`.
- **Live updates:** through `useLiveUpdates`. A `message.sent` push refreshes the list and, when it is for the open thread, the history; the thread is then marked read.

Deep links other pages can use (not added to Sharan's or Sri's pages without asking):

- `/messages?thread=<thread_id>`
- `/messages?reservation=<reservation_id>` opens or creates the booking's thread. Useful from My trips and Requests.
- `/messages?property=<property_id>` lets a guest contact the host from a listing.

Styles are in their own file so they cannot conflict with other slices' edits to `styles.css`.

## Limitations

- **Deleted accounts** are refused at the API gateway and, for new sockets, at the notification gateway ([slice1-account-deletion.md](slice1-account-deletion.md)); messaging itself does not look up user status.
- **No receipt push.** There is no topic for delivery or read receipts and none was invented. The sender's open conversation picks up Delivered and Read with its 5-second refresh, or on the next push or reload.
- **Delivered means "fetched by the recipient's client",** not displayed or acknowledged by a device. A message whose receiver only saw the 120-character preview in the conversation list stays `sent` until the conversation is opened.
- **Unread counts cost one query per thread** on every list (at most 50). If that gets slow, add a `{ thread_id, receiver_id, read_at }` index (a shared Mongo init change, agreed first).
- **Admins can't read conversations,** by design. Moderation needs a team decision.
- **No links from other pages yet.** Listing, My trips and Requests don't link to the deep links above until Sharan and Sri add them.
