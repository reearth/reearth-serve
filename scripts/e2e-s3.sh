#!/usr/bin/env bash
# The e2e tests that need presigned uploads, against the Node runtime with its
# files in the S3-compatible server that scripts/with-s3-server.sh starts.
set -euo pipefail

export OBJECT_STORE_ENDPOINT="$S3_TEST_ENDPOINT"
export OBJECT_STORE_ACCESS_KEY_ID="$S3_TEST_ACCESS_KEY_ID"
export OBJECT_STORE_SECRET_ACCESS_KEY="$S3_TEST_SECRET_ACCESS_KEY"
export OBJECT_STORE_REGION="$S3_TEST_REGION"
export OBJECT_STORE_BUCKET="serve-e2e"

curl --silent --show-error --fail --output /dev/null --request PUT \
  --aws-sigv4 "aws:amz:${OBJECT_STORE_REGION}:s3" \
  --config - "${OBJECT_STORE_ENDPOINT}/${OBJECT_STORE_BUCKET}" \
  <<< "user = \"${OBJECT_STORE_ACCESS_KEY_ID}:${OBJECT_STORE_SECRET_ACCESS_KEY}\""

if [ "$#" -eq 0 ]; then
  set -- e2e/presigned-upload.test.ts e2e/compression.test.ts e2e/cli.test.ts
fi
E2E_PRESIGNED=true bash scripts/e2e-node.sh "$@"
