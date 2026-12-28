#!/usr/bin/env bash
# Run the e2e suite against the Node runtime (runtime/node), with no cloud
# credentials and no wrangler: SQLite in memory, in-process file storage, the
# SQL-backed kv/queue tables. See scripts/e2e.sh for the Cloudflare variant.
# To keep files in an S3-compatible store instead, export OBJECT_STORE_* for an
# existing bucket and E2E_PRESIGNED=true. To use a remote database, export
# DATABASE_*, or run it through scripts/test-libsql.sh.
set -euo pipefail

PORT="${E2E_PORT:-8788}"
ORIGINAL_VERSIONS="${ORIGINAL_VERSIONS:-on}"
ENDPOINT="http://localhost:${PORT}"
MOCK_OIDC_PORT="${MOCK_OIDC_PORT:-18998}"
# Mock DNS-over-HTTPS resolver, so custom-domain verification (ADR-013 B5) can
# be driven end to end without asking a public resolver about a domain we do
# not own.
MOCK_DOH_PORT="${MOCK_DOH_PORT:-18997}"
INTERNAL_API_SECRET="${INTERNAL_API_SECRET:-e2e-internal-secret}"
EVENT_ERASURE_SECRET="${EVENT_ERASURE_SECRET:-e2e-event-erasure-secret-32-chars}"
# Password-protected sites (ADR-013 B7). Without it a protected asset is
# fail-closed 503 and the PATCH that protects one is refused, so the access
# suite would be testing the missing-secret path rather than the feature.
SIGNING_SECRET="${SIGNING_SECRET:-e2e-signing-e2e-signing-e2e-signing}"
# A valid delivery token key ring (ADR-014 §4), so every run proves the
# runtime parses one and still serves.
E2E_DELIVERY_TOKEN_KEYS='{"active":"e2e","keys":{"e2e":"ZTJlLWRlbGl2ZXJ5LXRva2VuLWtleS0zMi1ieXRlcyE="}}'
DELIVERY_TOKEN_KEYS="${DELIVERY_TOKEN_KEYS:-$E2E_DELIVERY_TOKEN_KEYS}"
# Turns webhooks on (ADR-007). No test registers a URL that would be looked up.
E2E_WEBHOOK_SECRET_KEYS='{"active":"e2e","keys":{"e2e":"ZTJlLXdlYmhvb2stc2VjcmV0LWtleS0zMi1ieXRlcyE="}}'
WEBHOOK_SECRET_KEYS="${WEBHOOK_SECRET_KEYS:-$E2E_WEBHOOK_SECRET_KEYS}"
# Site hosts (ADR-013 B1). The suffix carries the port because it is compared
# against the Host header verbatim; the apex ("localhost:PORT") does not end
# with it, so every other test is unaffected. Browsers treat an unlisted TLD
# such as localhost as a public suffix, so each {id}.localhost is its own site
# and the site-isolation check's public-suffix override is the honest setting.
SITE_HOST_SUFFIX="${SITE_HOST_SUFFIX:-.localhost:${PORT}}"
COMPAT_GCS_HOST="${COMPAT_GCS_HOST:-storage.localhost:${PORT}}"
COMPAT_SIGNED_PATH_PREFIX="${COMPAT_SIGNED_PATH_PREFIX:-/gcs-uploads}"
COMPAT_OBJECTS_HOST="${COMPAT_OBJECTS_HOST:-objects.serve-e2e.test:${PORT}}"
COMPAT_S3_HOST="${COMPAT_S3_HOST:-s3.serve-e2e.test:${PORT}}"
E2E_COMPAT_SECRET_KEYS='{"active":"e2e","keys":{"e2e":"ZTJlLWNvbXBhdC1zZWNyZXQta2V5LTMyLWJ5dGVzISE="}}'
COMPAT_SECRET_KEYS="${COMPAT_SECRET_KEYS:-$E2E_COMPAT_SECRET_KEYS}"

cleanup() {
  if [ -n "${SERVER_PID:-}" ]; then
    echo "Stopping Node runtime (PID $SERVER_PID)..."
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ -n "${OIDC_PID:-}" ]; then
    echo "Stopping mock OIDC server (PID $OIDC_PID)..."
    kill "$OIDC_PID" 2>/dev/null || true
    wait "$OIDC_PID" 2>/dev/null || true
  fi
  if [ -n "${DOH_PID:-}" ]; then
    echo "Stopping mock DoH server (PID $DOH_PID)..."
    kill "$DOH_PID" 2>/dev/null || true
    wait "$DOH_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "Starting mock OIDC server on port ${MOCK_OIDC_PORT}..."
MOCK_OIDC_PORT="${MOCK_OIDC_PORT}" npx tsx e2e/mock-oidc.ts &
OIDC_PID=$!

for _ in $(seq 1 20); do
  if curl -sf "http://localhost:${MOCK_OIDC_PORT}/.well-known/openid-configuration" > /dev/null 2>&1; then
    echo "Mock OIDC server is ready."
    break
  fi
  if ! kill -0 "$OIDC_PID" 2>/dev/null; then
    echo "Mock OIDC server exited unexpectedly."
    exit 1
  fi
  sleep 0.5
done

OIDC_ISSUER="http://localhost:${MOCK_OIDC_PORT}/"

echo "Starting mock DoH resolver on port ${MOCK_DOH_PORT}..."
MOCK_DOH_PORT="${MOCK_DOH_PORT}" npx tsx e2e/mock-doh.ts &
DOH_PID=$!

for _ in $(seq 1 20); do
  if curl -sf "http://localhost:${MOCK_DOH_PORT}/dns-query?name=x&type=TXT" > /dev/null 2>&1; then
    echo "Mock DoH resolver is ready."
    break
  fi
  if ! kill -0 "$DOH_PID" 2>/dev/null; then
    echo "Mock DoH resolver exited unexpectedly."
    exit 1
  fi
  sleep 0.5
done

DOH_URL="http://localhost:${MOCK_DOH_PORT}/dns-query"

echo "Starting Node runtime on port ${PORT}..."
PORT="${PORT}" \
BASE_URL="${ENDPOINT}" \
SQLITE_PATH="" \
INTERNAL_API_SECRET="${INTERNAL_API_SECRET}" \
EVENT_ERASURE_SECRET="${EVENT_ERASURE_SECRET}" \
SIGNING_SECRET="${SIGNING_SECRET}" \
DELIVERY_TOKEN_KEYS="${DELIVERY_TOKEN_KEYS}" \
WEBHOOK_SECRET_KEYS="${WEBHOOK_SECRET_KEYS}" \
ANONYMOUS_UPLOAD_ENABLED="true" \
ORIGINAL_VERSIONS="${ORIGINAL_VERSIONS}" \
BLOB_STORAGE_ENABLED="${BLOB_STORAGE_ENABLED:-true}" \
OIDC_ISSUER_URL="${OIDC_ISSUER}" \
OIDC_AUDIENCE="e2e-audience" \
SERVICE_CLIENTS='{"e2e-program":{"sub":"e2e-program@clients","workspaces":["e2e-workspace"],"role":"editor"}}' \
CONTAINER_LAUNCHER="none" \
SITE_HOST_SUFFIX="${SITE_HOST_SUFFIX}" \
SITE_REGISTRABLE_DOMAIN="localhost" \
SITE_DOMAIN_IS_PUBLIC_SUFFIX="true" \
SITE_DNS_RESOLVER_URL="${DOH_URL}" \
COMPAT_GCS_HOST="${COMPAT_GCS_HOST}" \
COMPAT_SIGNED_PATH_PREFIX="${COMPAT_SIGNED_PATH_PREFIX}" \
COMPAT_OBJECTS_HOST="${COMPAT_OBJECTS_HOST}" \
COMPAT_S3_HOST="${COMPAT_S3_HOST}" \
COMPAT_SECRET_KEYS="${COMPAT_SECRET_KEYS}" \
  npm run start:node &
SERVER_PID=$!

echo "Waiting for server at ${ENDPOINT}..."
for _ in $(seq 1 30); do
  if curl -sf "${ENDPOINT}/api/v1/health" > /dev/null 2>&1; then
    echo "Server is ready."
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "Node runtime exited unexpectedly."
    exit 1
  fi
  sleep 1
done

if ! curl -sf "${ENDPOINT}/api/v1/health" > /dev/null 2>&1; then
  echo "Server did not become ready within 30 seconds."
  exit 1
fi

echo "Running E2E tests against the Node runtime..."
# Features this run does not have: presigned uploads need an S3-compatible
# store, and archive extraction needs a container launcher. Each is skipped by
# its own flag.
# E2E_NODE_RUNTIME marks what only this runtime shows end to end: under
# wrangler dev the Vite dev server answers preflights itself, and a
# client-sent CF-Connecting-IP passes through where the edge would overwrite it.
E2E_ORIGINAL_VERSIONS="${ORIGINAL_VERSIONS}" \
E2E_ENDPOINT="${ENDPOINT}" \
E2E_MOCK_OIDC="http://localhost:${MOCK_OIDC_PORT}" \
E2E_INTERNAL_API_SECRET="${INTERNAL_API_SECRET}" \
E2E_EVENT_ERASURE_SECRET="${EVENT_ERASURE_SECRET}" \
E2E_SITE_HOST_SUFFIX="${SITE_HOST_SUFFIX}" \
E2E_COMPAT_GCS_HOST="${COMPAT_GCS_HOST}" \
E2E_COMPAT_SIGNED_PATH_PREFIX="${COMPAT_SIGNED_PATH_PREFIX}" \
E2E_COMPAT_OBJECTS_HOST="${COMPAT_OBJECTS_HOST}" \
E2E_COMPAT_S3_HOST="${COMPAT_S3_HOST}" \
E2E_MOCK_DOH="http://localhost:${MOCK_DOH_PORT}" \
E2E_PRESIGNED="${E2E_PRESIGNED:-false}" \
E2E_CONTAINER="false" \
E2E_NODE_RUNTIME="true" \
  npm run test:e2e -- "$@"
