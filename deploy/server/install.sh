#!/usr/bin/env bash
#
# Install or update the notetaker on one Linux server.
#
#   bash deploy/server/install.sh
#
# First run: creates deploy/server/.env with generated secrets, and stops so
# you can fill in the rest. Every run after: builds the bot and the web app
# from this checkout and (re)starts everything. Recordings and the database
# live in Docker volumes and survive updates.
#
# Needs Docker Engine with the compose plugin, and the user running this in
# the docker group (or root).

set -euo pipefail
cd "$(dirname "$0")"

command -v docker >/dev/null || { echo "Install Docker Engine first: https://docs.docker.com/engine/install/"; exit 1; }
docker compose version >/dev/null || { echo "Install the Docker compose plugin (docker-compose-plugin)."; exit 1; }

set_value() {  # set_value KEY VALUE: fill an empty KEY= line in .env
  grep -q "^$1=$" .env && sed -i "s|^$1=$|$1=$2|" .env || true
}

if [ ! -f .env ]; then
  cp env.example .env
  chmod 600 .env
  set_value DATA_KEY "$(openssl rand -base64 32)"
  # Hex, so it is safe inside the database URL.
  set_value POSTGRES_PASSWORD "$(openssl rand -hex 24)"
  echo "Created deploy/server/.env with a new DATA_KEY and database password."
  echo "Fill in DOMAIN, the Microsoft sign-in values, ALLOWED_USERS and the AI keys, then run this again."
  exit 0
fi

# The group that owns the Docker socket, so the web app can start bots
# without running as root.
set_value DOCKER_GID "$(stat -c %g /var/run/docker.sock)"

set -a; . ./.env; set +a
for key in DOMAIN MS_CLIENT_ID DATA_KEY POSTGRES_PASSWORD; do
  [ -n "${!key:-}" ] || { echo "Set $key in deploy/server/.env first."; exit 1; }
done
[ -n "${ALLOWED_USERS:-}" ] || echo "Note: ALLOWED_USERS is empty, so anyone in your Microsoft organisation can sign in."

echo "▶ Building the bot"
docker build -t notetaker-bot:latest ../../bot
echo "▶ Building and starting the web app, database and HTTPS"
docker compose up -d --build
docker compose ps
echo
echo "✅ The notetaker is at https://$DOMAIN"
echo "   Sign-in reply address for the app registration: https://$DOMAIN/api/auth/callback"
echo "   Logs: docker compose -f deploy/server/docker-compose.yml logs -f web"
