#!/usr/bin/env bash
# Run Serve with the Docker launcher against a throwaway S3-compatible server,
# with every part in a container as an operator would. Extra arguments go to vitest.
# DOCKER_TEST_EXTRACTOR_IMAGE and DOCKER_TEST_THUMBNAIL_IMAGE skip the builds.
set -euo pipefail
cd "$(dirname "$0")/.."

STORE_IMAGE="versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158"
NODE_IMAGE="node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400"
NAME="${DOCKER_TEST_PREFIX:-serve-docker-test}-$$"
JOBS_NETWORK="$NAME-jobs"
STORE_NETWORK="$NAME-store"
READY_TIMEOUT_SECONDS=30

ROOT_ACCESS_KEY="$(openssl rand -hex 10)"
ROOT_SECRET_KEY="$(openssl rand -hex 20)"
INTERNAL_API_SECRET="$(openssl rand -hex 32)"
export ROOT_ACCESS_KEY ROOT_SECRET_KEY INTERNAL_API_SECRET
BUILD="$(mktemp -d)"

cleanup() {
  local status=$?
  local launched container
  launched="$(docker ps --all --quiet --filter "label=reearth-serve.network=$JOBS_NETWORK")"
  if [ "$status" -ne 0 ]; then
    for container in "$NAME-serve" $launched; do
      echo "--- log of $container" >&2
      docker logs --tail 40 "$container" >&2 || true
    done
  fi
  # shellcheck disable=SC2086
  docker rm --force --volumes "$NAME-serve" "$NAME-hostile" "$NAME-store" $launched > /dev/null 2>&1 || true
  docker network rm "$JOBS_NETWORK" "$STORE_NETWORK" > /dev/null 2>&1 || true
  rm -rf "$BUILD"
}
trap cleanup EXIT

if [ -z "${DOCKER_TEST_EXTRACTOR_IMAGE:-}" ]; then
  DOCKER_TEST_EXTRACTOR_IMAGE="serve-docker-test-extractor"
  docker build --quiet --tag "$DOCKER_TEST_EXTRACTOR_IMAGE" container/archive-extractor
fi
if [ -z "${DOCKER_TEST_THUMBNAIL_IMAGE:-}" ]; then
  DOCKER_TEST_THUMBNAIL_IMAGE="serve-docker-test-thumbnail"
  docker build --quiet --tag "$DOCKER_TEST_THUMBNAIL_IMAGE" container/thumbnail
fi

# node_modules of the host may hold binaries of another platform, so Serve goes
# in as one file. The thumbnail handler needs a bundler that loads wasm.
npx esbuild runtime/node/index.ts --bundle --platform=node --format=esm --target=node22 \
  --external:../../core/thumbnail/handler --log-level=warning --outfile="$BUILD/runtime/node/index.mjs"
mkdir -p "$BUILD/runtime/cloudflare" "$BUILD/runtime/sql"
cp -R adapters/cloudflare/migrations "$BUILD/runtime/cloudflare/"
cp -R adapters/sql/migrations "$BUILD/runtime/sql/"

docker network create "$STORE_NETWORK" > /dev/null
docker network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated "$JOBS_NETWORK" > /dev/null

docker create --name "$NAME-store" --network "$STORE_NETWORK" --network-alias store \
  --env ROOT_ACCESS_KEY --env ROOT_SECRET_KEY \
  --tmpfs /meta --volume /data \
  "$STORE_IMAGE" --port :7070 posix --sidecar /meta /data > /dev/null
docker start "$NAME-store" > /dev/null
docker exec "$NAME-store" mkdir /data/files

PORT="$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')"
docker create --name "$NAME-serve" --network "$STORE_NETWORK" \
  --publish "127.0.0.1:$PORT:8788" \
  --volume "$BUILD:/app:ro" --volume /var/run/docker.sock:/var/run/docker.sock \
  --env INTERNAL_API_SECRET \
  --env BASE_URL="http://localhost:$PORT" \
  --env ANONYMOUS_UPLOAD_ENABLED=true --env ANONYMOUS_UPLOAD_IN_PRODUCTION=true \
  --env OBJECT_STORE_ENDPOINT=http://store:7070 --env OBJECT_STORE_ALLOW_HTTP=true --env OBJECT_STORE_REGION=us-east-1 --env OBJECT_STORE_BUCKET=files \
  --env OBJECT_STORE_ACCESS_KEY_ID="$ROOT_ACCESS_KEY" --env OBJECT_STORE_SECRET_ACCESS_KEY="$ROOT_SECRET_KEY" \
  --env CONTAINER_LAUNCHER=docker --env CONTAINER_NETWORK="$JOBS_NETWORK" \
  --env CONTAINER_CALLBACK_URL=http://serve:8788 \
  --env CONTAINER_EXTRACTOR_IMAGE="$DOCKER_TEST_EXTRACTOR_IMAGE" --env CONTAINER_EXTRACTOR_MEMORY_MB=256 \
  --env CONTAINER_THUMBNAIL_IMAGE="$DOCKER_TEST_THUMBNAIL_IMAGE" \
  "$NODE_IMAGE" node --experimental-sqlite /app/runtime/node/index.mjs > /dev/null
docker network connect --alias serve "$JOBS_NETWORK" "$NAME-serve"
docker start "$NAME-serve" > /dev/null

echo "Waiting for Serve on port $PORT..."
deadline=$((SECONDS + READY_TIMEOUT_SECONDS))
until curl --silent --fail --output /dev/null --max-time 2 "http://localhost:$PORT/api/v1/health"; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "Serve did not answer within ${READY_TIMEOUT_SECONDS} seconds." >&2
    exit 1
  fi
  sleep 0.5
done

# What an attacker would run inside a container that was taken over.
docker run --detach --name "$NAME-hostile" --network "$JOBS_NETWORK" --user 65532:65532 --cap-drop ALL \
  "$NODE_IMAGE" node -e 'setInterval(() => {}, 1e9)' > /dev/null

DOCKER_TEST_URL="http://localhost:$PORT" \
DOCKER_TEST_NAME="$NAME" \
DOCKER_TEST_STORE_ADDRESS="$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$NAME-store")" \
  npx vitest run --project docker "$@"
