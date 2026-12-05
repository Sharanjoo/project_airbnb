#!/usr/bin/env bash
# One-time setup of Staybook on a fresh Ubuntu 24.04 EC2 instance (t3.xlarge, 30 GB gp3).
# Run as the default "ubuntu" user from anywhere:
#   curl -fsSL https://raw.githubusercontent.com/Sharanjoo/project_airbnb/main/deploy/aws/setup.sh -o setup.sh
#   bash setup.sh
# Safe to run again: every step checks whether it is already done.
set -euo pipefail

REPO_URL="https://github.com/Sharanjoo/project_airbnb.git"
APP_DIR="$HOME/project_airbnb"
JMETER_VERSION="5.6.3"

step() { printf '\n==> %s\n' "$*"; }

step "System packages"
sudo apt-get update -y
sudo apt-get install -y ca-certificates curl gnupg git jq unzip python3-venv openjdk-17-jre-headless \
  debian-keyring debian-archive-keyring apt-transport-https

step "Swap (4 GB) so a memory spike does not kill containers"
if ! swapon --show | grep -q /swapfile; then
  sudo fallocate -l 4G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi

step "Docker and the compose plugin"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER"
fi
sudo systemctl enable --now docker

step "Node 22 (for the npm demo and smoke scripts)"
if ! node -v 2>/dev/null | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

step "Caddy (HTTPS in front of the app)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
  sudo apt-get update -y
  sudo apt-get install -y caddy
fi

step "JMeter $JMETER_VERSION"
if [ ! -x "/opt/apache-jmeter-$JMETER_VERSION/bin/jmeter" ]; then
  curl -fsSL "https://archive.apache.org/dist/jmeter/binaries/apache-jmeter-$JMETER_VERSION.tgz" | sudo tar -xz -C /opt
fi
grep -q apache-jmeter "$HOME/.bashrc" || echo "export PATH=\$PATH:/opt/apache-jmeter-$JMETER_VERSION/bin" >> "$HOME/.bashrc"

step "Repository"
[ -d "$APP_DIR/.git" ] || git clone "$REPO_URL" "$APP_DIR"
cd "$APP_DIR"
git pull --ff-only

step ".env with new secrets (kept if it already exists)"
if [ ! -f .env ]; then
  cp .env.example .env
  # quoted so `set -a; . ./.env` does not run "Admin" as a command
  sed -i 's|^ADMIN_NAME=.*|ADMIN_NAME="Staybook Admin"|' .env
  sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 32)|" .env
  sed -i "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=$(openssl rand -base64 18 | tr -d '/+=')|" .env
  echo "Admin login: $(grep ^ADMIN_EMAIL .env | cut -d= -f2) / $(grep ^ADMIN_PASSWORD .env | cut -d= -f2)"
fi

step "Node packages and the AI bench environment"
npm ci
python3 -m venv "$HOME/ai-venv"
"$HOME/ai-venv/bin/pip" install -q -r services/ai-service/requirements.txt pymongo

step "Done with installs. Log out and back in once so the docker group applies, then run:"
echo "  bash $APP_DIR/deploy/aws/start.sh"
