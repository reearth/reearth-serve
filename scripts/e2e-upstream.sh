#!/usr/bin/env bash
# Run the upstream fallback, import and archive notice suite (ADR-019 section
# 7) against the Node runtime, with a throwaway S3-compatible server in Docker
# as the upstream. The suite starts the runtime itself, because an upstream
# belongs to a project that has to exist first. Extra arguments go to vitest.
set -euo pipefail

IMAGE="versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158"
READY_TIMEOUT_SECONDS=30
MOCK_OIDC_PORT="${MOCK_OIDC_PORT:-18998}"

ROOT_ACCESS_KEY="$(openssl rand -hex 10)"
ROOT_SECRET_KEY="$(openssl rand -hex 20)"
export ROOT_ACCESS_KEY ROOT_SECRET_KEY

CONTAINER=""
OIDC_PID=""
cleanup() {
  if [ -n "$OIDC_PID" ]; then
    kill "$OIDC_PID" 2> /dev/null || true
    wait "$OIDC_PID" 2> /dev/null || true
  fi
  if [ -n "$CONTAINER" ]; then
    docker rm --force --volumes "$CONTAINER" > /dev/null || true
  fi
}
trap cleanup EXIT

wait_for() {
  local name="$1" url="$2" deadline=$((SECONDS + READY_TIMEOUT_SECONDS))
  until curl --silent --output /dev/null --max-time 2 "$url"; do
    if [ "$SECONDS" -ge "$deadline" ]; then
      echo "${name} did not answer within ${READY_TIMEOUT_SECONDS} seconds." >&2
      exit 1
    fi
    sleep 0.5
  done
}

CONTAINER="$(docker create \
  --publish 127.0.0.1::7070 \
  --tmpfs /data --tmpfs /meta \
  --env ROOT_ACCESS_KEY --env ROOT_SECRET_KEY \
  "$IMAGE" --port :7070 posix --sidecar /meta /data)"
docker start "$CONTAINER" > /dev/null
UPSTREAM="http://$(docker port "$CONTAINER" 7070/tcp | head -n 1)"

MOCK_OIDC_PORT="$MOCK_OIDC_PORT" node --import tsx e2e/mock-oidc.ts &
OIDC_PID=$!

wait_for "The S3 server" "$UPSTREAM/"
wait_for "The mock OIDC server" "http://localhost:${MOCK_OIDC_PORT}/.well-known/openid-configuration"

E2E_ENDPOINT="http://localhost:${E2E_PORT:-8791}" \
E2E_MOCK_OIDC="http://localhost:${MOCK_OIDC_PORT}" \
E2E_UPSTREAM_ENDPOINT="$UPSTREAM" \
E2E_UPSTREAM_ACCESS_KEY_ID="$ROOT_ACCESS_KEY" \
E2E_UPSTREAM_SECRET_ACCESS_KEY="$ROOT_SECRET_KEY" \
  npm run test:e2e -- e2e/compat-upstream.test.ts --testTimeout=60000 "$@"
