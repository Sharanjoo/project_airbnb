# Slice 1: live change request rehearsal (13.12)

Owner: Farzaan. **Status: pending the specification.** The acceptance criteria for 13.12
("Live change request readiness", assigned to slice 1 in TEAM.md and the API doc §12) are
not in the repository or the API design document, so this page is a rehearsal procedure,
not a claim that 13.12 is met. When the spec text is available, check this page against it
and change the demo row in [demo-run-sheet.md](demo-run-sheet.md) to match.

The goal: take a small change asked for on the spot in authentication, validation or
messaging, make it, test it, show it running and be able to undo it, in about 15 minutes,
without breaking anyone else's part of the demo.

## Ground rules (so the team's demo keeps working)

- **Never on `main`.** Work on a local branch `cr/<short-name>` from the commit the demo runs.
  Do not push it unless the team asks for the change to stay.
- **Rebuild only the service you changed**, with `--no-deps`, so no other container restarts:
  `docker compose up -d --no-deps --build <service>`. Never `docker compose down`, never
  `down -v` (that deletes the demo data), never rebuild everything.
- **Own data only.** Test with new accounts or the seed logins; do not edit other people's
  rows by hand. The MySQL init scripts only run on an empty volume, so a schema change is
  not a live change: it needs an `ALTER` on the demo database and the team's agreement first.
- **Shared code needs the team.** `packages/common` (envelope, topics, error model), the
  gateway's routing and auth, Kafka topics and the Mongo/MySQL init scripts affect every
  slice. A request that touches them is answered with the plan, not done live alone.
- **Say it out loud before rebuilding**: a rebuild makes that service answer 503 for a few
  seconds.

## Where each kind of change goes

| Change | Files | Targeted tests | Service to rebuild |
| --- | --- | --- | --- |
| A sign-up or profile field rule (length, format, required) | `services/user-service/src/routes.js` (Joi schemas) | `npm test -w services/user-service` | `user-service` |
| Login answer or token claims | `services/user-service/src/routes.js` (login), `services/user-service/src/auth.js` | `npm test -w services/user-service`, `npm test -w services/gateway` | `user-service` (and the gateway only if it must read a new claim, which needs the team) |
| A message rule (length, who may send) | `services/messaging-service/src/routes.js` (Joi schemas, checks) | `npm test -w services/messaging-service` | `messaging-service` |
| A message field in the answer | `services/messaging-service/src/models/messages.js` (`toApi`) | same, plus `npm run test:db -w services/messaging-service` | `messaging-service` |
| What the Login or Messages page shows | `client/src/pages/Login.jsx`, `client/src/pages/shared/Messages.jsx` | `npm test -w client`, `npm run build -w client` | none: Vite reloads the page |

## Procedure (about 15 minutes)

1. **Restate the request** in one sentence and name the files from the table. If it needs a
   schema, topic, envelope or gateway change, stop and say what it would take instead.
2. **Branch:**
   ```bash
   git switch -c cr/<short-name>
   ```
3. **Change and test first**: add or adjust the test that shows the new rule, then the code.
   ```bash
   npm test -w services/<service>
   ```
4. **Run it.** Rebuild only that service and wait for its health check:
   ```bash
   docker compose up -d --no-deps --build <service>
   ```
   ```bash
   docker compose ps <service>
   ```
5. **Check nothing else broke**: `npm run smoke:auth` for user-service or gateway changes,
   `npm run smoke:messaging` for messaging changes.
6. **Show it**: the page, or the curl commands below, before and after.
7. **Revert** (see the end of this page) unless the team decides to keep it; a kept change
   goes through a normal PR with review, not straight to `main`.

## The rehearsal change

**Request:** "Messages may be at most 1000 characters instead of 2000."

Chosen because it is a real validation change in slice 1's own service, touches no shared
contract, schema or other slice, and is obvious to show and easy to undo.

| File | Change |
| --- | --- |
| `services/messaging-service/src/routes.js` | `sendSchema`: `message_text: Joi.string().trim().min(1).max(1000)` |
| `services/messaging-service/test/messaging.test.js` | A test: 1000 characters → 201; 1001 → 400 with `field: message_text` |
| `client/src/pages/shared/Messages.jsx` | `maxLength={1000}` on the composer |
| `docs/slice1-messaging.md` | `message_text ≤ 1000` in the endpoint table |

**Success criteria for the rehearsal** (ours, not the spec's):

- The new test fails before the change and passes after it; every other messaging test still passes.
- Only `messaging-service` is rebuilt; `npm run smoke:messaging` passes afterwards.
- Through the gateway, 1000 characters answer `201` and 1001 answer `400 VALIDATION_ERROR`
  naming `message_text`; the composer stops at 1000 characters.
- After the revert, the same 1001-character message answers `201` again and the smoke test passes.
- Start to finish in 15 minutes or less.

### Showing it through the gateway

Uses the seed guest. The gateway is `http://localhost:8080` (set `GATEWAY` if it runs elsewhere).

```bash
GATEWAY=${GATEWAY:-http://localhost:8080}
TOKEN=$(curl -s "$GATEWAY/api/v1/user/auth/login" -H 'Content-Type: application/json' \
  -d '{"email":"ana@example.com","password":"password123","role":"guest"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.token')
THREAD=$(curl -s "$GATEWAY/api/v1/messaging/threads/byUser" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).data.items[0].thread_id')
for n in 1000 1001; do
  curl -s -o /dev/null -w "$n characters -> %{http_code}\n" "$GATEWAY/api/v1/messaging/messages/send" \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "{\"thread_id\":\"$THREAD\",\"message_text\":\"$(printf 'a%.0s' $(seq 1 $n))\"}"
done
```

Ana needs one conversation (any booking request she made opens one). Expected after the
change: `1000 characters -> 201`, `1001 characters -> 400`. Before it, or after the revert,
both answer `201`. The rehearsal messages stay in that conversation; use a throwaway guest
instead of Ana if that matters on the demo database.

### Other rehearsal options

| Request | Files | Tests |
| --- | --- | --- |
| Passwords need at least 10 characters at sign-up | `services/user-service/src/routes.js` (`newPassword`) | `npm test -w services/user-service`; login is unaffected on purpose (it never reveals password rules) |
| Show "Delivered at <time>" on your own messages | `client/src/pages/shared/Messages.jsx` (uses `delivered_at`, already in the API) | `npm test -w client`, `npm run build -w client`; no rebuild |
| Guests' `location` limited to 100 characters | `services/user-service/src/routes.js` (guest create/update schemas) | `npm test -w services/user-service` |

## Reverting safely

```bash
git switch -
```
```bash
git branch -D cr/<short-name>
```
```bash
docker compose up -d --no-deps --build <service>
```

Then run the same smoke test again. The branch was never pushed, so nothing reaches `main`
or the team. Data the rehearsal created (test messages, accounts) is left as normal test
data; nothing needs a database reset.
