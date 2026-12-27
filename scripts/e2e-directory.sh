#!/usr/bin/env bash
# Run Serve on Node against the mock external directory (e2e/mock-directory.ts):
# Serve's own suite, then the contract suite and its planted faults.
# It needs Node only: no Docker, no cloud credentials.
set -euo pipefail
# Each job gets its own process group, so cleanup stops the npx and npm trees whole.
set -m

SERVE_PORT="${E2E_PORT:-8788}"
MOCK_OIDC_PORT="${MOCK_OIDC_PORT:-18998}"
MOCK_DIRECTORY_PORT="${MOCK_DIRECTORY_PORT:-18996}"
SERVE="http://localhost:${SERVE_PORT}"
DIRECTORY="http://localhost:${MOCK_DIRECTORY_PORT}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/serve-e2e-directory.XXXXXX")"
JOBS=()

cleanup() {
  local status=$?
  if [ "${status}" -ne 0 ] && [ -s "${WORK}/serve.log" ]; then tail -n 40 "${WORK}/serve.log" >&2; fi
  for pid in "${JOBS[@]:+${JOBS[@]}}"; do kill -- "-${pid}" 2>/dev/null || true; done
  rm -rf "${WORK}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# start <name> <port> <ready url> <command...>
start() {
  local name="$1" port="$2" ready="$3"
  shift 3
  if (exec 3<> "/dev/tcp/localhost/${port}") 2>/dev/null; then
    echo "Port ${port} for ${name} is already in use. Pick another port." >&2
    exit 1
  fi
  echo "Starting ${name} on ${port}..."
  "$@" &
  local pid=$!
  JOBS+=("${pid}")
  for _ in $(seq 1 60); do
    if curl -sf "${ready}" > /dev/null 2>&1; then return; fi
    if ! kill -0 "${pid}" 2>/dev/null; then
      echo "${name} exited before it came up" >&2
      exit 1
    fi
    sleep 0.5
  done
  echo "${name} did not come up" >&2
  exit 1
}

serve() {
  exec env \
    PORT="${SERVE_PORT}" \
    BASE_URL="${SERVE}" \
    SQLITE_PATH=":memory:" \
    ANONYMOUS_UPLOAD_ENABLED=true \
    OIDC_ISSUER_URL="${E2E_MOCK_OIDC}/" \
    OIDC_AUDIENCE=e2e-audience \
    SERVICE_CLIENTS='{"e2e-program":{"sub":"e2e-program@clients","workspaces":["w-team"],"role":"editor"}}' \
    EXTERNAL_DIRECTORY_URL="${DIRECTORY}" \
    npm run start:node > "${WORK}/serve.log" 2>&1
}

export E2E_ENDPOINT="${SERVE}"
export E2E_MOCK_OIDC="http://localhost:${MOCK_OIDC_PORT}"
export E2E_DIRECTORY_FIXTURE="${WORK}/fixture.json"
export MOCK_OIDC_PORT MOCK_DIRECTORY_PORT

start "mock OIDC" "${MOCK_OIDC_PORT}" "${E2E_MOCK_OIDC}/.well-known/openid-configuration" npx tsx e2e/mock-oidc.ts
start "mock directory" "${MOCK_DIRECTORY_PORT}" "${DIRECTORY}/test/requests" npx tsx e2e/mock-directory.ts
start Serve "${SERVE_PORT}" "${SERVE}/api/v1/health" serve

npm run test:directory -- "$@"
