# Cheat sheet: rows 6 to 8 (bookings, double booking, recovery) and row 20 (everyday features)

For Prajeet, presenting on AWS. Command rows run over SSH on the instance:

```bash
ssh -i ~/.ssh/staybook-key.pem ubuntu@54.167.173.36
cd ~/project_airbnb
```

Browser rows use https://54-167-173-36.sslip.io. The outputs below were captured from a full run
of each script against the running stack ("laptop"). Where a number was also measured on the AWS
instance, it says so. Run each script once on the instance before the demo and compare.

The seed password is in the README under "Seed accounts".

| Who | Log in as | Select |
|---|---|---|
| Guest | `ana@example.com` | Guest |
| Host of `prp_0001` | `maya.host@example.com` (`hst_0001`) | Host |


## Row 6: Booking request and host approval (browser)

Use two browser windows, one normal and one private, so the guest and the host stay logged in.

1. Guest window: log in as `ana@example.com`, open a listing, pick dates far ahead, click
   **Request to book**.
2. Point at: the answer is immediate, the status is **PENDING**. The API only checks the request
   and publishes an event; it does not decide.
3. Host window: log in as `maya.host@example.com`, open **Requests**. The new request is already
   there (pushed live, no reload). Check that the listing belongs to `hst_0001`.
4. Click **Approve**.
5. Guest window: **My trips** now shows **CONFIRMED**, and the bell has "Booking confirmed".

**If asked:**
- *Why PENDING first?* The request is a Kafka event (`booking.requested`). The booking worker
  decides in one MySQL transaction, so the API stays fast and a crash cannot lose the request.
- *What if the host does nothing?* The scheduler expires the request and tells the guest.
- *Clean up:* cancel the booking in My trips, or leave it; it does not affect the other demos.

## Row 7: 13.1 No double booking

```bash
npm run demo:booking
```

Takes a few seconds. Ten guests ask for the same property and the same two nights at the same moment.

```
Step 1: 10 guests request prp_0001 for 2029-08-01 to 2029-08-03 at the same moment
  ok    the API accepted all 10 requests with 202 PENDING

Step 2: the booking worker decides, one transaction per request
  guest         status     reason         trace_id
  gst_demo01    REQUESTED                 afc0c5a4-...
  gst_demo03    REJECTED   DATE_CONFLICT  93d9f558-...
  (eight more REJECTED / DATE_CONFLICT)
  ok    exactly one reservation won: gst_demo01
  ok    the other 9 were rejected with DATE_CONFLICT

Step 3: the database state
  prp_0001     2029-08-01  res_ddba7250...
  prp_0001     2029-08-02  res_ddba7250...
  ok    two night rows exist, and both belong to the winner
  ok    no night in the whole table is held twice

Step 4: the winner cancels, the nights are freed and someone else can book them
  ok    the nights were released
  ok    gst_demo03 asked again and got the nights: REQUESTED
All checks passed
```

**Point at:** exactly one REQUESTED and nine DATE_CONFLICT, the two night rows, and the last line
where a rejected guest gets the nights after the cancel.

**If asked:**
- *How is it guaranteed?* `reservation_nights` has a unique key on (property_id, night). Claiming
  the nights is one transaction; the second insert for a night fails, the transaction rolls back and
  the request is marked REJECTED with DATE_CONFLICT. No application lock is needed.
- *Why 202 for all ten?* The API does not read the nights. The decision belongs to the worker.
- *Back-to-back stays?* Check-out day is not a night, so a stay can start on another's check-out day.
- *Follow one journey:* paste a `trace_id` into `/dashboards/platform?trace_id=<id>` (row 12).
- The demo removes its own guests and rows at the end. It touches only `gst_demo01` to `gst_demo10`,
  so the dashboard data from `npm run demo:activity` stays.

## Row 8: 13.2 Failure and recovery

```bash
npm run demo:recovery
```

Takes about 70 s on a laptop and **91 s on AWS (21 checks)**. Keep Kafka UI open on the consumer
group `booking-worker-cg`, in a second tab.

| Step | What happens | What to point at |
|---|---|---|
| 1 | The booking worker is stopped | `booking-worker is stopped` |
| 2 | A guest requests a booking | `202 PENDING`; MySQL has 0 rows; consumer lag goes 0 to 1 (Kafka holds the event) |
| 3 | The worker is started | Exactly 1 reservation, 2 nights, 1 history row; lag back to 0 |
| 4 | Offsets rewound, worker restarted | The log says the event was seen again and skipped; still 1 reservation |
| 5 | Same idempotency key, new event | Nothing changes |
| 6 | Malformed JSON and an invalid envelope | Both land in `booking.requested.dlq`; the next booking still works |
| 7 | The booking API is stopped | The gateway answers `503 DEPENDENCY_UNAVAILABLE`, `retryable: true`; works again after restart |

Real lines to quote:

```
consumer group while the worker is down: lag 1
ok    nothing is in MySQL yet because no consumer is running
ok    exactly one reservation, two nights, one history row, one processed_events row
consumer group after recovery: lag 0
ok    nothing was duplicated
```

**If asked:**
- *Why no duplicate after a crash?* The worker writes the reservation and a `processed_events` row in
  the same transaction, then commits the Kafka offset. A redelivery finds the event id already
  processed and skips it. At-least-once delivery plus an idempotent consumer.
- *Why four lines in step 6?* The DLQ is shared by four consumer groups (messaging, analytics, notify,
  booking-worker); each rejected the same two bad messages once.
- *Step 3 timing:* on the laptop the worker wrote the reservation 21 s after it was started. Nothing was lost; it was waiting to rejoin its consumer group.

**Rules on the instance:**
- Never run `docker compose down`. It recreates Kafka and loses data.
- Restart a single service with `docker compose up -d --no-deps <service>`, not
  `docker compose start <service>`. The second one re-runs kafka-init (59 topics) and took about
  two minutes each time on the t3.xlarge; that is why the script used to take 16 minutes.
- If it stops half way: `docker compose up -d`, wait 60 s, then run it again. If the worker was left
  stopped, `docker compose up -d --no-deps booking-worker`.
- Then `npm run smoke` to confirm the system is whole.

## Row 20: Everyday features

```bash
npm run demo:extras
```

Passes 12 steps. It signs up a demo guest, runs every feature through the
real gateway and Kafka, and removes what it created.

| Step | What it shows | Real line |
|---|---|---|
| 1 | A 5-star review reaches the host's bell | `the host got a live notification: "New 5-star review"` |
| 2 | The host replies; the guest is told | `"The host replied to your review"` |
| 3 | Request notifies the host; approval notifies the guest | `"New booking request"`, `"Booking confirmed"` |
| 4 | Host blocks a guest | `a booking request is refused (403 GUEST_BLOCKED)`, same for messaging |
| 5 | Saved stays | save, reload, list, remove |
| 6 | Change password | the old password stops working |
| 7 | Host reviews the guest | `"Your host reviewed you"`; the guest reads the rating |
| 8 | Notification choices | messages can be switched off, booking updates cannot |
| 9 | Forgot password | the link works once, the second use fails |
| 10 | Change the dates of a confirmed stay | `"Date change requested"`, `"New dates confirmed"`; the stay holds only the new nights |
| 11 | Listing photos | only real JPEG, PNG and WebP; SVG and renamed files refused; ten at most |
| 12 | Privacy | the host only sees notifications addressed to the host |

Then in the browser (log in as `ana@example.com`, then `maya.host@example.com`): the **bell** in the
top bar, **Saved**, **My trips**, **Reviews** (host), and **Account**. Details are in
[everyday-features.md](everyday-features.md).

**If asked:**
- *How does the bell update without a reload?* A Kafka event is consumed by the notification gateway
  and pushed over a WebSocket; the inbox in MongoDB keeps it, with the unread count.
- *Why can a blocked guest not book or message?* Both services check the host's block list and answer
  403 `GUEST_BLOCKED`.
- *Date change safety?* The old nights are removed and the new ones claimed in one transaction, so the
  unique night key still prevents a double booking.
- *Reset link security?* The answer is the same for a known and an unknown email; the token works once.

## Before the demo

1. Start the instance, then `docker compose up -d && sleep 60 && npm run smoke`.
2. Run `npm run demo:booking` and `npm run demo:recovery` once as a practice run, then `npm run smoke`.
3. Run `npm run demo:activity` so the dashboards (row 12) show data again.
4. Do not show `.env` on screen. Do not change AWS resources.
