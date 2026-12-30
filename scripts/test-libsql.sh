#!/usr/bin/env bash
# Run the integration suite of the libSQL adapter, and of the Node runtime on it,
# against a throwaway sqld in Docker. Arguments go to vitest. With `--` first,
# they are a command to run instead, with DATABASE_URL set:
#   scripts/test-libsql.sh -- npm run test:e2e:node
set -euo pipefail

IMAGE="ghcr.io/tursodatabase/libsql-server@sha256:f8ca0134cdded747793888e48591aece07647d9d598d3ac229aabfa93159ca88"
READY_TIMEOUT_SECONDS=30

# An Ed25519 key pair for this run: sqld gets the public half, the token is
# signed with the private half, and the private half is never written down.
{ read -r PUBLIC_KEY; read -r AUTH_TOKEN; } < <(node -e '
  const { generateKeyPairSync, sign } = require("node:crypto");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { a: "rw", exp: Math.floor(Date.now() / 1000) + 3600 };
  const unsigned = `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode(claims)}`;
  console.log(publicKey.export({ format: "jwk" }).x);
  console.log(`${unsigned}.${sign(null, Buffer.from(unsigned), privateKey).toString("base64url")}`);
')

CONTAINER=""
cleanup() {
  if [ -n "$CONTAINER" ]; then
    docker rm --force --volumes "$CONTAINER" > /dev/null || true
  fi
}
trap cleanup EXIT

CONTAINER="$(docker create \
  --publish 127.0.0.1::8080 \
  --tmpfs /var/lib/sqld \
  --env SQLD_AUTH_JWT_KEY="$PUBLIC_KEY" \
  --env SQLD_CHECKPOINT_INTERVAL_S=10 \
  "$IMAGE")"
docker start "$CONTAINER" > /dev/null
ENDPOINT="http://$(docker port "$CONTAINER" 8080/tcp | head -n 1)"

echo "Waiting for sqld at ${ENDPOINT}..."
deadline=$((SECONDS + READY_TIMEOUT_SECONDS))
until curl --silent --fail --output /dev/null --max-time 2 "$ENDPOINT/health"; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "sqld did not answer within ${READY_TIMEOUT_SECONDS} seconds." >&2
    docker logs "$CONTAINER" >&2 || true
    exit 1
  fi
  sleep 0.5
done

if [ "${1:-}" = "--" ]; then
  shift
  DATABASE_URL="$ENDPOINT" DATABASE_AUTH_TOKEN="$AUTH_TOKEN" "$@"
else
  # Leaves out the test that compares two databases open at once, and those that
  # set the clock of the local SQLite engine.
  ON_SQLD='^(?!.*(matches what MetadataStore\.save writes for the same asset|that reaches the database (too late|again after the sweep)))'
  LIBSQL_TEST_URL="$ENDPOINT" LIBSQL_TEST_AUTH_TOKEN="$AUTH_TOKEN" \
    npx vitest run --project libsql --testNamePattern "$ON_SQLD" "$@"
fi
