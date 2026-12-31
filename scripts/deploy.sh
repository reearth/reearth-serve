#!/usr/bin/env bash
set -euo pipefail

# deploy.sh          builds, then deploys
# deploy.sh build    only builds, and needs no Cloudflare credentials
# deploy.sh deploy   deploys what the last build made
STEP="${1:-all}"
case "${STEP}" in
  all | build | deploy) ;;
  *) echo "Usage: $0 [build|deploy]"; exit 2 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
WRANGLER_CONFIG="${PROJECT_DIR}/wrangler.toml"
ENV_FILE="${PROJECT_DIR}/.env"

# CI mode: use env vars directly instead of .env file
if [ "${CI:-}" = "true" ]; then
  echo "Running in CI mode"
else
  if [ ! -f "${ENV_FILE}" ]; then
    echo "Error: .env file not found. Copy .env.example to .env and fill in the values."
    exit 1
  fi
  # shellcheck source=/dev/null
  source "${ENV_FILE}"
fi

# Validate required variables
for var in CLOUDFLARE_KV_NAMESPACE_ID CLOUDFLARE_D1_DATABASE_ID CLOUDFLARE_R2_BUCKET_NAME; do
  if [ -z "${!var:-}" ]; then
    echo "Error: ${var} is not set"
    exit 1
  fi
done

# Resolve the account. CLOUDFLARE_ACCOUNT_ID wins when set. Otherwise ask the
# API which accounts the token can see: exactly one is used as-is; several are
# disambiguated by CLOUDFLARE_ACCOUNT_NAME; anything else is an error listing
# the candidates. wrangler would prompt interactively here, which hangs in CI.
resolve_account_id() {
  if [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
    return 0
  fi
  if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
    echo "Error: CLOUDFLARE_ACCOUNT_ID is not set and CLOUDFLARE_API_TOKEN is missing, so it cannot be auto-selected"
    exit 1
  fi
  local accounts
  accounts=$(builtin printf 'Authorization: Bearer %s\n' "${CLOUDFLARE_API_TOKEN}" |
    curl -sS --fail-with-body -H @- "https://api.cloudflare.com/client/v4/accounts?per_page=50" |
    node -e '
      let body;
      try { body = JSON.parse(require("fs").readFileSync(0, "utf8")); } catch { process.exit(1); }
      if (!body?.success || !Array.isArray(body.result)) {
        if (Array.isArray(body?.errors)) {
          const errors = body.errors.filter(e => Number.isInteger(e?.code) && typeof e.message === "string");
          if (errors.length) console.error(JSON.stringify(errors.map(({ code, message }) => ({ code, message }))));
        }
        process.exit(1);
      }
      for (const a of body.result) console.log(a.id + "\t" + a.name);
    ') || { echo "Error: Cloudflare API rejected the account listing" >&2; exit 1; }

  local count
  count=$(printf '%s\n' "${accounts}" | grep -c . || true)
  if [ "${count}" -eq 0 ]; then
    echo "Error: the API token has access to no Cloudflare accounts"
    exit 1
  fi
  if [ -n "${CLOUDFLARE_ACCOUNT_NAME:-}" ]; then
    CLOUDFLARE_ACCOUNT_ID=$(printf '%s\n' "${accounts}" | awk -F'\t' -v n="${CLOUDFLARE_ACCOUNT_NAME}" '$2 == n { print $1; exit }')
    if [ -z "${CLOUDFLARE_ACCOUNT_ID}" ]; then
      echo "Error: no account named '${CLOUDFLARE_ACCOUNT_NAME}'. Accounts visible to this token:"
      printf '%s\n' "${accounts}" | sed 's/^/  /'
      exit 1
    fi
  elif [ "${count}" -eq 1 ]; then
    CLOUDFLARE_ACCOUNT_ID=$(printf '%s\n' "${accounts}" | cut -f1)
  else
    echo "Error: the API token can see ${count} accounts; set CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_ACCOUNT_NAME:"
    printf '%s\n' "${accounts}" | sed 's/^/  /'
    exit 1
  fi
  echo "Auto-selected Cloudflare account: $(printf '%s\n' "${accounts}" | awk -F'\t' -v id="${CLOUDFLARE_ACCOUNT_ID}" '$1 == id { print $2 }') (${CLOUDFLARE_ACCOUNT_ID})"
}

cd "${PROJECT_DIR}"

# Backup and inject values into wrangler.toml
WRANGLER_BACKUP="${WRANGLER_CONFIG}.bak.$$"
cp "${WRANGLER_CONFIG}" "${WRANGLER_BACKUP}"

restore() {
  if [ -f "${WRANGLER_BACKUP}" ]; then
    mv "${WRANGLER_BACKUP}" "${WRANGLER_CONFIG}"
  fi
}
trap restore EXIT

# sed -i behaves differently on macOS vs Linux
if [[ "$OSTYPE" == "darwin"* ]]; then
  SED_I="sed -i ''"
else
  SED_I="sed -i"
fi

eval "$SED_I 's|id = \"KV_NAMESPACE_ID\"|id = \"${CLOUDFLARE_KV_NAMESPACE_ID}\"|' '${WRANGLER_CONFIG}'"
eval "$SED_I 's|database_id = \"D1_DATABASE_ID\"|database_id = \"${CLOUDFLARE_D1_DATABASE_ID}\"|' '${WRANGLER_CONFIG}'"
eval "$SED_I 's|bucket_name = \"reearth-serve\"|bucket_name = \"${CLOUDFLARE_R2_BUCKET_NAME}\"|' '${WRANGLER_CONFIG}'"

# Empty outside a git repository: the next run then finds no record.
DEPLOYED_COMMIT=$(git rev-parse HEAD || true)

# The code of every package runs in the build, so it does not get the token.
# Empty and not unset, or the build tools would load it from .env.
if [ "${STEP}" != deploy ]; then
  echo "Building..."
  rm -rf build
  CLOUDFLARE_API_TOKEN="" npm run build
  echo "${DEPLOYED_COMMIT}" > build/commit
fi
if [ "${STEP}" = build ]; then
  exit 0
fi
is_built() {
  [ -f build/commit ] && [ "$(cat build/commit)" = "${DEPLOYED_COMMIT}" ] || return 1
  local id
  for id in "${CLOUDFLARE_KV_NAMESPACE_ID}" "${CLOUDFLARE_D1_DATABASE_ID}" "${CLOUDFLARE_R2_BUCKET_NAME}"; do
    grep -qsF "\"${id}\"" build/server/wrangler.json || return 1
  done
}
if ! is_built; then
  echo "Error: there is no build of this commit with these ids. Run '$0 build' first"
  exit 1
fi

resolve_account_id
export CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN
# Check the deploy order before migrations. Manual deploys bypass the check.
DECISION=$(npx tsx scripts/deploy-containers.ts decide "${DEPLOYED_COMMIT}")
if [ "${DECISION}" = skip ]; then exit 0; fi
if [[ ! "${DECISION}" =~ ^(immediate|none)\ [^[:space:]]+$ ]]; then
  detail=$(builtin printf '%s' "${DECISION:0:200}" | LC_ALL=C tr -c '[:print:]' ' ')
  builtin printf 'Error: unexpected container decision: %s\n' "${detail}" >&2
  exit 1
fi
read -r ROLLOUT RECORD <<< "${DECISION}"

# Apply D1 migrations before deploying code
echo "Applying D1 migrations..."
npx wrangler d1 migrations apply reearth-serve --remote

echo "Deploying..."
DEPLOY_OUTPUT=$(npx wrangler deploy --containers-rollout "${ROLLOUT}" \
  --var "DEPLOYED_COMMIT:${DEPLOYED_COMMIT}" --var "CONTAINER_ROLLOUTS:${RECORD}" 2>&1) || {
  echo "$DEPLOY_OUTPUT"
  echo "❌ wrangler deploy failed"
  exit 1
}
echo "$DEPLOY_OUTPUT"

if [ "${ROLLOUT}" = immediate ]; then
  npx tsx scripts/deploy-containers.ts wait "${RECORD}"
fi

echo "Done!"
