#!/usr/bin/env bash
# Migrate the Neon database of the Render hosting and create or update the two runtime logins, by running the web
# image's migration entrypoint. Used by .github/workflows/deploy-render.yml.
#
#   infra/scripts/render-migrate.sh <image> [extra docker run options...]
#
# The settings are read from the environment and handed to the container by name, so no value is on a command line.
# DB_HOST must be Neon's direct endpoint; db-env.mjs always connects with sslmode=verify-full.
set -euo pipefail

image="${1:?usage: render-migrate.sh <image> [docker run options...]}"
shift

names=(DB_HOST DB_NAME DB_OWNER_USER DB_OWNER_PASSWORD DB_APP_USER DB_APP_PASSWORD
  DB_SYSTEM_USER DB_SYSTEM_PASSWORD AUTH_ISSUER)
options=(-e TT_ENV=production -e DB_PASSWORD_ENCODING=plain -e DB_PORT="${DB_PORT:-5432}")
for name in "${names[@]}"; do
  [ -n "${!name:-}" ] || { echo "$name is not set" >&2; exit 1; }
  options+=(-e "$name")
done

exec docker run --rm "${options[@]}" "$@" "$image" node --import /app/db-env.mjs /app/migrate.mjs
