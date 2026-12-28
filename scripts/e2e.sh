#!/usr/bin/env bash
set -euo pipefail

PORT="${E2E_PORT:-5173}"
ENDPOINT="http://localhost:${PORT}"
INTERNAL_API_SECRET="${INTERNAL_API_SECRET:-e2e-internal-secret}"
EVENT_ERASURE_SECRET="${EVENT_ERASURE_SECRET:-e2e-event-erasure-secret-32-chars}"
MOCK_OIDC_PORT="${MOCK_OIDC_PORT:-18999}"
ORIGINAL_VERSIONS="${ORIGINAL_VERSIONS:-on}"
WRANGLER_CONFIG="wrangler.toml"
WRANGLER_BACKUP=""

# Before the trap below, which removes the file this script writes.
if [ -f .dev.vars ]; then
  echo "Error: .dev.vars already exists; refusing to overwrite it." >&2
  exit 1
fi

. scripts/e2e-servers.sh

cleanup() {
  set +e # writing to a closed terminal fails, and must not end the cleanup
  stop_server "dev server" "${DEV_PID:-}"
  stop_server "mock OIDC server" "${OIDC_PID:-}"
  # Restore wrangler.jsonc
  if [ -n "${WRANGLER_BACKUP}" ] && [ -f "${WRANGLER_BACKUP}" ]; then
    mv "${WRANGLER_BACKUP}" "${WRANGLER_CONFIG}"
  fi
  # Remove .dev.vars if created
  rm -f .dev.vars
}
trap cleanup EXIT

refuse_taken "mock OIDC server" "$MOCK_OIDC_PORT"
refuse_taken "dev server" "$PORT"

# Start mock OIDC server
echo "Starting mock OIDC server on port ${MOCK_OIDC_PORT}..."
MOCK_OIDC_PORT="${MOCK_OIDC_PORT}" npx tsx e2e/mock-oidc.ts < /dev/null &
OIDC_PID=$!

wait_ready "mock OIDC server" "$OIDC_PID" "http://localhost:${MOCK_OIDC_PORT}/.well-known/openid-configuration" 10

OIDC_ISSUER="http://localhost:${MOCK_OIDC_PORT}/"

# Clear miniflare persistent state to avoid stale JWKS cache
echo "Clearing miniflare state..."
rm -rf .wrangler/state

# Apply D1 migrations to local database
echo "Applying D1 migrations..."
npx wrangler d1 migrations apply reearth-serve --local

# Inject OIDC vars into wrangler.toml (backup original)
WRANGLER_BACKUP="${WRANGLER_CONFIG}.bak.$$"
cp "${WRANGLER_CONFIG}" "${WRANGLER_BACKUP}"

# Inject OIDC vars into wrangler.toml vars section
sed "/^BASE_URL = /a\\
OIDC_ISSUER_URL = \"${OIDC_ISSUER}\"\\
OIDC_AUDIENCE = \"e2e-audience\"
" "${WRANGLER_BACKUP}" > "${WRANGLER_CONFIG}"

# Anonymous uploads and the internal-API secret are fail-closed wrangler
# secrets in production (see core/app.ts). Supply them for the local dev
# server via .dev.vars, which the cleanup trap removes. BASE_URL is the
# production host from wrangler.toml, so anonymous upload also needs
# ANONYMOUS_UPLOAD_IN_PRODUCTION.
# SIGNING_SECRET, DELIVERY_TOKEN_KEYS and the site-host settings match
# scripts/e2e-node.sh, so the password and `upload --site --name` tests
# exercise the feature rather than its fail-closed 503.
{
  echo 'ANONYMOUS_UPLOAD_ENABLED = "true"'
  echo "ORIGINAL_VERSIONS = \"${ORIGINAL_VERSIONS}\""
  echo "BLOB_STORAGE_ENABLED = \"${BLOB_STORAGE_ENABLED:-true}\""
  echo 'ANONYMOUS_UPLOAD_IN_PRODUCTION = "true"'
  echo "INTERNAL_API_SECRET = \"${INTERNAL_API_SECRET}\""
  echo "EVENT_ERASURE_SECRET = \"${EVENT_ERASURE_SECRET}\""
  echo 'SIGNING_SECRET = "e2e-signing-e2e-signing-e2e-signing"'
  echo 'DELIVERY_TOKEN_KEYS = '"'"'{"active":"e2e","keys":{"e2e":"ZTJlLWRlbGl2ZXJ5LXRva2VuLWtleS0zMi1ieXRlcyE="}}'"'"''
  echo 'SERVICE_CLIENTS = '"'"'{"e2e-program":{"sub":"e2e-program@clients","workspaces":["e2e-workspace"],"role":"editor"}}'"'"''
  echo 'WEBHOOK_SECRET_KEYS = '"'"'{"active":"e2e","keys":{"e2e":"ZTJlLXdlYmhvb2stc2VjcmV0LWtleS0zMi1ieXRlcyE="}}'"'"''
  echo "SITE_HOST_SUFFIX = \".localhost:${PORT}\""
  echo 'SITE_REGISTRABLE_DOMAIN = "localhost"'
  echo 'SITE_DOMAIN_IS_PUBLIC_SUFFIX = "true"'
  echo "COMPAT_GCS_HOST = \"storage.localhost:${PORT}\""
  echo 'COMPAT_SIGNED_PATH_PREFIX = "/gcs-uploads"'
  echo "COMPAT_OBJECTS_HOST = \"objects.serve-e2e.test:${PORT}\""
  echo "COMPAT_S3_HOST = \"s3.serve-e2e.test:${PORT}\""
  echo 'COMPAT_SECRET_KEYS = '"'"'{"active":"e2e","keys":{"e2e":"ZTJlLWNvbXBhdC1zZWNyZXQta2V5LTMyLWJ5dGVzISE="}}'"'"''
} > .dev.vars

echo "Starting dev server on port ${PORT}..."
SERVE_DEV_ALLOWED_HOSTS=".serve-e2e.test" npm run dev -- --port "$PORT" --strictPort < /dev/null &
DEV_PID=$!

# The dev server builds the container images before it listens, which takes
# minutes without a Docker cache.
wait_ready "dev server" "$DEV_PID" "${ENDPOINT}/api/v1/health" 600
require_running "mock OIDC server" "$OIDC_PID"

echo "Running E2E tests..."
E2E_ORIGINAL_VERSIONS="${ORIGINAL_VERSIONS}" \
E2E_ENDPOINT="${ENDPOINT}" \
E2E_MOCK_OIDC="http://localhost:${MOCK_OIDC_PORT}" \
E2E_INTERNAL_API_SECRET="${INTERNAL_API_SECRET}" \
E2E_EVENT_ERASURE_SECRET="${EVENT_ERASURE_SECRET}" \
E2E_COMPAT_GCS_HOST="storage.localhost:${PORT}" \
E2E_COMPAT_SIGNED_PATH_PREFIX="/gcs-uploads" \
E2E_COMPAT_OBJECTS_HOST="objects.serve-e2e.test:${PORT}" \
E2E_COMPAT_S3_HOST="s3.serve-e2e.test:${PORT}" \
  npm run test:e2e -- "$@"
