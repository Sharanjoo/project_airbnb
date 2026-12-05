#!/usr/bin/env bash
# Builds and starts Staybook on the EC2 instance, seeds data, builds the client and puts it
# behind HTTPS at https://<public-ip-with-dashes>.sslip.io.
#   bash deploy/aws/start.sh            first run, or after a git pull
#   SKIP_SEED=1 bash deploy/aws/start.sh   restart without re-seeding
set -euo pipefail
cd "$(dirname "$0")/../.."

step() { printf '\n==> %s\n' "$*"; }

set -a; . ./.env; set +a   # the npm scripts read ports and passwords from here
IP="$(curl -fsS https://checkip.amazonaws.com)"
SITE="${SITE:-${IP//./-}.sslip.io}"

step "Containers (first build takes 15-25 minutes)"
docker compose up -d --build
docker compose up -d kafka-init

step "Waiting for MySQL"
until docker compose exec -T mysql mysqladmin ping -h 127.0.0.1 --silent 2>/dev/null; do sleep 3; done

if [ -z "${SKIP_SEED:-}" ]; then
  step "Seed data: the 200-property AI pool, then 10,000 listings for search and JMeter"
  npm run gen:properties
  npm run gen:properties -- --count 10000 --mongo
  npm run admin:create || true   # already exists on a second run
fi

step "Client build"
npm run build -w client
sudo mkdir -p /srv/staybook
sudo rm -rf /srv/staybook/*
sudo cp -r client/dist/. /srv/staybook/

step "Caddy for $SITE"
sed "s|__SITE__|$SITE|" deploy/aws/Caddyfile | sudo tee /etc/caddy/Caddyfile >/dev/null
sudo systemctl reload caddy || sudo systemctl restart caddy

step "Smoke checks"
npm run smoke
npm run smoke:auth
npm run smoke:messaging
npm run smoke:ai

step "Ready: https://$SITE"
