# Slice 1 demo steps (Farzaan)

The detail behind rows 1, 9 and 16 of [demo-run-sheet.md](demo-run-sheet.md), and the admin
login that row 12 needs. Every command is in `package.json` or below.

## Dependencies

- The whole stack from the run sheet's "Before the demo": `docker compose up -d --build`,
  then `docker compose up -d kafka-init`. Slice 1 needs the gateway (8080), user-service
  and user-worker, messaging-service and messaging-worker, notification-gateway (live
  pushes), Kafka, MySQL, MongoDB and Redis. Row 9 also needs property-service, booking-service
  and booking-worker, because a booking request opens the conversation.
- Node 22 and `npm install` on the demo machine (the admin command and the smoke tests run there).
- Port 8080 free: another project's container on 8080 stops the gateway from starting
  (`docker ps`, stop that container, `docker compose up -d gateway`).
- Docker needs enough memory for Kafka. On a laptop that also runs other projects' containers,
  stop those first; Kafka is the first container the system kills when memory runs out, and
  everything that publishes then answers 503.

## Before the demo (on the demo database)

| Command | Expected |
| --- | --- |
| `npm run admin:create` | Asks for a password twice (12+ characters, not shown), then `Created admin hst_… (admin@staybook.test)` and the hint to log in with **Host** selected. On a later run: `Admin already exists, nothing changed`. **Required once per database: the seed data has no admin.** Keep the password out of the repo and chat |
| `npm run smoke:auth` | Every line `ok`, `0 FAIL` (58 checks, including the admin section: Platform and AI dashboard data 200 for an admin, 403 for host and guest, 401 without a token) |
| `npm run smoke:messaging` | Every line `ok`, including `reply delivery_status: sent`, `reply delivered once the guest's client fetched it`, `host sees 2 messages, the reply marked read (delivery_status read)` and `a third user who asked for the guest's channel gets no message.sent` |

If either smoke test fails, fix it before the demo: rows 1, 9 and 12 depend on it.

Open two browser windows (one normal, one private) so the guest and the host are signed in at
the same time.

## Row 1: sign-up, login, JWT and the gateway

1. **Sign up a guest** on the Login page ("Sign up", Guest). Expected: you are signed in and land on the home page (`/`).
2. **Log out, log in** with the same email. Point at:
   - The token holds only `sub` (the user id) and `role`. To show it, in the browser console:
     `JSON.parse(atob(JSON.parse(localStorage.getItem('staybook.session')).token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))`
     shows `{ sub, role, iat, exp }`.
   - Login answers `{ token, expires_at, user_id, role }`; passwords are stored as bcrypt hashes (`smoke:auth`: "password stored as a bcrypt hash").
3. **The gateway decides who you are, not the client.** With a guest token, claiming to be an admin in the headers does not work:
   ```bash
   GATEWAY=${GATEWAY:-http://localhost:8080}
   TOKEN=$(curl -s "$GATEWAY/api/v1/user/auth/login" -H 'Content-Type: application/json' \
     -d '{"email":"ana@example.com","password":"password123","role":"guest"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.token')
   curl -s -o /dev/null -w "no token -> %{http_code}\n" "$GATEWAY/api/v1/user/guests/search" -H 'Content-Type: application/json' -d '{}'
   curl -s -o /dev/null -w "guest token + spoofed X-User-Role: admin -> %{http_code}\n" "$GATEWAY/api/v1/user/guests/search" \
     -H "Authorization: Bearer $TOKEN" -H 'X-User-Id: hst_0001' -H 'X-User-Role: admin' -H 'Content-Type: application/json' -d '{}'
   ```
   Expected: `no token -> 401`, `guest token + spoofed X-User-Role: admin -> 403`. The gateway
   deletes any incoming `X-User-Id` / `X-User-Role` and sets them from the verified token (HS256 only).
4. **Expired and deleted tokens** (from the `smoke:auth` output): "expired token does not block
   public search", "expired token is still 401 on a protected route", and after "guest deleted
   their account": "old token refused … -> 401" while "public page still loads".

Integration area to explain: the JWT flow (user-service signs, the gateway verifies and
forwards identity headers, services trust only those headers) and the `/api/v1/<service>/…`
routing with 503 when a service is down.

## Row 9: messaging, live delivery and read status

Depends on row 6 (Prajeet): the guest's booking request with a note.

1. **Host window:** Messages. The conversation for the request is there, opened by
   messaging-worker from `booking.requested`, with the guest's note as the first message.
2. **Host replies.** In the **guest window** (Messages, that conversation open) the reply
   appears without a reload: a `message.sent` push with ids only, then the page fetches the
   text through the API.
3. **Delivery status on the host's own message**, under the reply in the host window:
   - `Sent` right after sending (the guest's page has not fetched it yet, even though Kafka took the event),
   - `Delivered` once the guest's page has fetched it (fetched by the signed-in guest; it does not prove the message was displayed),
   - `Read` once the guest has the conversation open (it marks incoming messages read).
   The host's open conversation refreshes every 5 seconds while its latest message is unread,
   so the status moves on by itself. To show the steps one at a time, have the guest window
   on another page when the host sends, then open Messages there.
4. **Privacy:** a third user who opens `/messages?thread=<that thread id>` sees "Conversation
   not found." The API answers 404 for every messaging call on that thread, the same as for a
   thread that does not exist (`smoke:messaging`, "A third user cannot get in"), and admins
   cannot read conversations either.

## Row 12 (Timothy): admin login for the dashboards

Log in on the Login page with **Host** selected and the admin email (`admin@staybook.test`
unless `ADMIN_EMAIL` was set) and the password chosen at `npm run admin:create`. Expected:
you land on `/dashboards/platform`, which shows the platform and AI dashboards. Seed host
Maya sees "The platform and AI dashboards are for admins."

## Row 16: 13.12 live change request readiness (pending the specification)

The 13.12 acceptance criteria are not in the repository or the API design document; until
the team has the spec text, this row is a rehearsal, not a finished requirement. Procedure,
rehearsal change ("messages at most 1000 characters") and its success criteria:
[slice1-change-request-runbook.md](slice1-change-request-runbook.md).
