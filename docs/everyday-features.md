# Everyday features

The spec asks for the platform and its reliability proofs. A rental site also has the small
things people expect every day: being told when something happens, reading and answering
reviews, keeping places you like, blocking someone who caused trouble, managing your own
account. This page describes those, how they work and how to try them.

A database that was set up before these features needs three new tables once (blocked guests,
password resets, date change requests): either `npm run infra:reset` or the one command in
[infra/mysql/migrations/002_everyday_features.sql](../infra/mysql/migrations/002_everyday_features.sql).
Restart the stack with `docker compose up -d --build` so the services and the three new Kafka
topics are picked up.

Run all of it at once with `npm run demo:extras` (the stack must be running). It signs up a
demo guest, goes through every feature below against the real gateway and Kafka, checks the
result, and removes what it created.

## Notification centre

The bell in the top bar shows how many notifications are unread. Click it for the latest
eight, or open the full page at `/notifications`, which can be filtered by bookings,
messages, reviews and AI, or by unread only. A small message also slides in the moment
something new arrives.

Who is told, and when:

- The host: a new booking request, a confirmed or cancelled booking, a finished stay, a
  new message, and a new review with its star rating ("New 5-star review").
- The guest: a confirmed booking, a request that was declined or expired (with the
  reason), a cancelled booking, a finished stay with a prompt to leave a review, a new
  message, the host's reply to their review, and a finished AI recommendation.

How it works. The notification gateway already read Kafka to push live updates. It now also
stores one notification per person per event in the MongoDB `notifications` collection, and
only then pushes it. A notification is plain words, never a message's text. If the same
event arrives twice, the unique key on `(user_id, event_id)` keeps it to one. If storing
fails, the event is retried like any other Kafka failure. Nothing is lost when someone is
logged out: the notification waits in the inbox. The page also asks again every minute and
when you come back to the tab, so a push missed during a network drop still shows up.

The three calls, through the gateway at `/api/v1/notification`: `/notifications/list`,
`/notifications/markRead` and `/notifications/markAllRead`. A person can only read or change
their own.

## Reviews

- A listing page shows its reviews: the average, the count, a sort (newest, highest rated,
  lowest rated), each review with its five sub-ratings, and the host's reply.
- After a completed stay, My trips offers a review form with star pickers for the overall
  rating and for cleanliness, accuracy, communication, location and value. One review per stay.
- Hosts have a Reviews page. It lists every review on their listings, tells them how many
  are waiting for a reply, and has a reply box. A reply can be written once.
  The endpoint behind it is `/reviews/byHost`; a host can only ask for their own reviews.

### Hosts review guests

It goes both ways, like on Airbnb. After a completed stay the host sees Review guest on that
stay (Reservation requests, Past tab): a star rating and a few words. A host can write one
review per stay, and only for a stay that is over. The guest is told ("Your host reviewed
you") and reads these on their Account page. Hosts see a guest's average rating from other
hosts on every request, which helps them decide. These reviews are kept apart from listing
reviews (the `guest_reviews` collection), so they never change a listing's rating. They are
announced on the existing `review.created` topic with `review_type` set to `guest`.

## Blocking a guest

On a booking request, a host can choose Block guest, with an optional private reason. A
blocked guest cannot send that host a booking request and cannot start a conversation or
write to them. They get one plain message and nothing more about why. The host can still
write to them. Stays that are already confirmed are left alone. Blocked guests are listed on
the Reservation requests page, each with an Unblock button.

It is enforced in three places so there is no gap: the booking API refuses the request, the
booking worker checks again inside its transaction (for a block that lands after the API
accepted the request), and the messaging service refuses new threads and messages. The
table is `host_blocked_guests`. An existing database needs it once: it is in
`infra/mysql/init/001_schema.sql`, and a running database gets it with `npm run infra:reset`
or by running that one `CREATE TABLE` statement.

## Date changes

Like Change reservation on Airbnb. On a confirmed stay that has not started, the guest picks
other dates and sends a request. The host sees it above the reservation requests, with the
old and new totals, and accepts or declines (with a reason). The guest can withdraw until the
host answers. A request nobody answers is dead after 24 hours.

The stay only moves when the host accepts and every new night is still free. The booking
worker then releases the old nights, claims the new ones, changes the dates and the price,
and writes a history line, all in one database transaction. If another guest took one of the
new nights in the meantime, the request is refused and the stay keeps its dates and nights
exactly as they were. Two guests asking for the same free nights at once: one is accepted,
the other refused, never both. The same unique key on `(property_id, night)` that stops double
booking (13.1) decides it.

Three Kafka topics carry it: `booking.change_requested` (the guest asks), `booking.change_decided`
(the host answers or the guest withdraws) and `booking.changed` (the result, which also refreshes
search and the listing calendar). Every step is idempotent, like the rest of the booking flow.
The table is `reservation_changes`; like `host_blocked_guests` it is in
`infra/mysql/init/001_schema.sql`, and an existing database needs it once (a reset, or that one
`CREATE TABLE`). On a running Kafka the three topics are created by `kafka-init` the next time
the stack starts. Payment is simulated, so the price difference is only shown, not charged.

## Saved stays

The heart on a listing now shows the real state after a reload. The Saved page lists
everything a guest saved, newest first, with a Remove button. The calls are
`/properties/isSaved` and `/properties/saved`.

## Account

The account page (click your id in the top bar) lets a guest edit their name, phone, where
they live and travel preferences, and a host edit their name and phone. Edits carry the
profile version, so changing it in two tabs gives a clear message instead of overwriting.
Both can change their password (the current one is checked first), and a guest can close
their account, which needs their upcoming stays to be cancelled first.

### Notification choices

On the Account page a person can switch off message, review and AI notifications. Booking
updates cannot be switched off: a confirmed or cancelled stay always reaches you. A kind that
is switched off is neither kept nor shown.

### Forgot your password

On the login page, Forgot your password asks for an email. The answer is the same whether or
not an account exists, so it cannot be used to find out who has one. If the account exists, a
single-use link that works for 30 minutes is emailed, and asking again cancels the older link.
Only a hash of the token is stored. An account can ask five times an hour.

There is no mail server in this project, so the email is simulated, the way payment is: it is
written to the MongoDB `outbox_emails` collection and logged, as it would be handed to a mail
provider. To read the link while testing:
`docker compose exec mongo mongosh airbnb --eval 'db.outbox_emails.find().sort({created_at:-1}).limit(1)'`.
Swapping in a real provider only changes `services/user-service/src/mailer.js`.

## Listing photos

A host adds pictures from the Photos button on each listing: pick one or several files, they are
shrunk in the browser (at most 1600 pixels on the long side, saved as JPEG) and uploaded. The first
photo is the cover people see on search cards and on Saved stays; Make cover moves another one to the
front, and Remove deletes one. A listing page shows the cover large with the others as small pictures
underneath. A listing can have ten photos.

The image bytes are stored in MySQL in `property_photos`, next to the listing, so a deleted listing
takes its photos with it. They are served from a public address,
`/api/v1/property/photos/<photo id>`, because a browser loads pictures with plain image tags that
cannot send a login token. Only reading is public: adding, removing and reordering need the login of
the host who owns the listing.

What keeps it safe:

- The picture is checked by its own first bytes, not by its name or the type it claims. Only JPEG,
  PNG and WebP are accepted. SVG is refused on purpose because it can carry scripts. A PNG that says it
  is a JPEG, or a text file renamed to `.jpg`, is refused.
- At most 650 KB each and ten per listing. The size check is repeated on the server, and a body
  that is far too large is stopped with 413 before anything is decoded.
- A photo is always served with the type that was checked, `nosniff`, a content security policy that
  blocks scripts, and a long cache time (the id is random and the picture never changes, so a
  repeat visit gets 304 Not Modified).
- Reading pictures does not count against the per-minute request allowance, so a page full of
  pictures works, but every other route keeps it.
- The listing's cached searches are cleared whenever photos change, so a card never shows an old cover.

## Host card on a listing

A signed-in visitor sees "Hosted by" with the host's name, whether they are verified, how
long they have been hosting, their response rate and how quickly they usually reply.

## Live connection

The live connection to the notification gateway now reconnects by itself, waiting a little
longer after each failed try up to 30 seconds, and subscribes again once it is back.
