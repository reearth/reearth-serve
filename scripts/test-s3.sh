#!/usr/bin/env bash
# Run the integration suites of the S3 adapter and of the Node runtime on it
# against a throwaway S3-compatible server in Docker. Extra arguments go to vitest.
set -euo pipefail

IMAGE="versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158"
READY_TIMEOUT_SECONDS=30

ROOT_ACCESS_KEY="$(openssl rand -hex 10)"
ROOT_SECRET_KEY="$(openssl rand -hex 20)"
export ROOT_ACCESS_KEY ROOT_SECRET_KEY

CONTAINER=""
cleanup() {
  if [ -n "$CONTAINER" ]; then
    docker rm --force --volumes "$CONTAINER" > /dev/null || true
  fi
}
trap cleanup EXIT

# Object metadata goes to a sidecar directory: extended attributes, the
# default, are missing on tmpfs before Linux 6.6.
CONTAINER="$(docker create \
  --publish 127.0.0.1::7070 \
  --tmpfs /data --tmpfs /meta \
  --env ROOT_ACCESS_KEY --env ROOT_SECRET_KEY \
  "$IMAGE" --port :7070 posix --sidecar /meta /data)"
docker start "$CONTAINER" > /dev/null
ENDPOINT="http://$(docker port "$CONTAINER" 7070/tcp | head -n 1)"

echo "Waiting for the S3 server at ${ENDPOINT}..."
deadline=$((SECONDS + READY_TIMEOUT_SECONDS))
# Any HTTP answer will do: an unsigned request is refused.
until curl --silent --output /dev/null --max-time 2 "$ENDPOINT/"; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "The S3 server did not answer within ${READY_TIMEOUT_SECONDS} seconds." >&2
    docker logs "$CONTAINER" >&2 || true
    exit 1
  fi
  sleep 0.5
done

S3_TEST_ENDPOINT="$ENDPOINT" \
S3_TEST_ACCESS_KEY_ID="$ROOT_ACCESS_KEY" \
S3_TEST_SECRET_ACCESS_KEY="$ROOT_SECRET_KEY" \
S3_TEST_REGION="us-east-1" \
  npx vitest run --project s3 "$@"
