#!/usr/bin/env bash
# Vercel build (Root Directory = apps/web). Updates the database tables on production deploys only,
# so a preview of an unmerged change can never alter the live database. Then builds the web app.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "${VERCEL_ENV:-}" = "production" ]; then
  export DATABASE_URL="${DATABASE_URL_UNPOOLED:-${DATABASE_URL:?DATABASE_URL is not set: add the Neon database in Vercel > Storage}}"
  npm run migrate -w @lumina/engine
fi
npm run build -w @lumina/web
