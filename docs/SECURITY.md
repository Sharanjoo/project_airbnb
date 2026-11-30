# Security notes

What the project does to keep accounts and data safe, what to do before showing it, and the limits
you should know about. Written for the team and for anyone who asks.

## Secrets

- No password, key or token is committed. The local `.env` is ignored by git, was never committed, and a
  search of every file and of the whole history finds no API key, private key or token.
- `.env.example` only holds harmless placeholders. The AI service reads its model key from
  `LLM_API_KEY`, which is empty by default and never logged.
- The one value that matters is `JWT_SECRET`, which signs every login. The default written in the
  repository is public, so anyone who has read the code could sign a token for any account, an admin
  included. Put your own random value in `.env`: `openssl rand -hex 32`. While the default is in use
  every service warns at startup, and in production (`NODE_ENV=production`) the services refuse to start.
  Changing it signs everyone out, which is what you want.
- Admin accounts are never created through sign-up. They come from `npm run admin:create`, which asks for
  the password without showing it.

## What is exposed

- Every published Docker port is bound to `127.0.0.1`, so other machines on the network cannot reach the
  databases (MongoDB and Redis have no password in this setup, MySQL uses the demo password) or the
  services behind the gateway, which trust the user headers the gateway sets. To show the app from another
  machine on purpose, change only the gateway and notification gateway port lines in `docker-compose.yml`.
- The gateway is the only door for the browser. It checks the token (HS256 only), checks the account was not
  deleted, sets the user headers itself (a header from the client is thrown away) and applies the limits.

## At the front door

- Log in, password reset and password change allow 20 tries a minute from one address, the rest of the API
  allows 100 a minute per person. Listing pictures are exempt from the second limit.
- Every answer carries `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and
  `Referrer-Policy: no-referrer`.

## Accounts and data

- Passwords are stored as bcrypt hashes, and a hash is never returned. Login gives the same answer for an
  unknown email and a wrong password.
- Forgot password answers the same whether or not the email has an account. The reset link works once, for 30
  minutes, only a hash of its token is stored, and asking again cancels the older link.
- Every database call uses parameters. The few queries that build a `WHERE` part from code use fixed column
  lists, never text from the request.
- The client never builds HTML from user text (React escapes it), and a notification link is only followed if
  it is a path inside the app.
- Uploaded pictures are checked by their real type, size and count, and served with a locked-down type (see
  `everyday-features.md`).
- A host's notifications, a guest's rating and a host's date requests are only returned to the people who may
  see them.

## Limits you should know about

- The email for password reset is simulated: the link is written to the MongoDB `outbox_emails` collection
  and logged, because the project has no mail server. Anyone with access to that database can read it.
- The seed accounts (`ana@example.com`, `maya.host@example.com`) all use the documented demo password
  `password123`, which is public. They exist so the demo works out of the box. Do not load the seed data
  anywhere that can be reached from the internet.
- The demo passwords for MySQL (`root` and `airbnb`) are for a laptop. Change them in `docker-compose.yml`
  and `.env` before running anywhere else.
- `npm audit` reports two moderate findings in `react-router`. Fixing them means moving to version 7, which is
  a breaking change. They concern server-side rendering and an open redirect through links built from outside
  text; this app does neither (links are fixed paths or checked ones).
- There is no HTTPS in the demo setup (everything is on localhost). A real deployment needs it in front of
  the gateway.
