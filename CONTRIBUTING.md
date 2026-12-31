# Contributing

## Prerequisites

- Node.js 22+
- Docker (for archive extraction container)
- Cloudflare account (for deployment)

## Development

```bash
npm install
npm run dev        # Start dev server with HMR (port 5173)
```

`npm run dev` uses the public `BASE_URL` from `wrangler.toml`. To allow uploads
without a token locally, `.dev.vars` therefore needs both
`ANONYMOUS_UPLOAD_ENABLED="true"` and `ANONYMOUS_UPLOAD_IN_PRODUCTION="true"`;
with only the first, every API request answers 500.

### Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Start dev server with HMR |
| `npm run build` | Production build |
| `npm run deploy` | Build + deploy to Cloudflare |
| `npm run check` | Type check + unit tests |
| `npm run test` | Unit tests only |
| `npm run test:e2e:dev` | Start the Cloudflare dev server + run E2E tests + shut down |
| `npm run test:e2e:node` | Same suite against the Node runtime, no cloud credentials |
| `npm run test:s3` | S3 storage adapter, and the Node runtime on it, against an S3-compatible server in Docker |
| `npm run test:e2e:s3` | E2E tests of presigned uploads against the Node runtime on the same S3-compatible server |
| `npm run test:extractor-image` | Builds the archive extractor's image and extracts every format with it, against an S3-compatible server in Docker. Needs `zip`, `tar`, `bzip2`, `xz`, `zstd`, `7z` and `openssl`. `ARCHIVE_SETTINGS=on` turns the three archive settings on |
| `npm run test:e2e:accounts` | E2E suite for the optional external directory adapter ([`adapters/external-directory/README.md`](./adapters/external-directory/README.md)) |
| `npm run test:e2e:directory` | Node runtime against a mock external directory, plus the contract suite and its planted faults. Needs Node only |
| `npm run test:directory-contract` | Contract suite against the directory in `E2E_DIRECTORY_FIXTURE` ([`docs/external-directory/README.md`](./docs/external-directory/README.md)) |
| `npm run start:node` | Start the Node runtime (API only, port 8788) |
| `npm run test:e2e` | E2E tests (requires running dev server) |
| `npm run typecheck` | TypeScript type check |
| `npm run db:check` | Check migration files against `origin/main` (see Schema Migrations) |
| `npm run db:hash` | Rewrite both `atlas.sum` files after adding a migration |
| `npm run typegen` | Generate Wrangler + React Router types |
| `npm run cli -- <command>` | Run CLI commands |

### Compatibility cases

`e2e/compatibility.ndjson` holds examples from earlier releases. Append one JSON
line with `kind`, `input` and `expected`, ending in LF. Use the original writer
and synthetic keys unique to this file. Save a signed request and public key
instead of a private key. The secret scanner skips its two most general rules for
this file, so read each new line for real secrets. Update the count and reader in
`core/compatibility.test.ts`.

Keep every existing line in place. If the owner decides to end support for a
form, append `{"kind":"retired","input":{"line":N},"expected":"reason"}` with
the original line number and the reason. Leave the original count unchanged.
When reverting a change, keep its lines in the file. If other cases use a
retired case's data, retire only those that no longer work.
For a conflict, merge main, keep its lines first, then append yours and check
any new retirement numbers.

### Running E2E Tests

```bash
# One-liner: starts dev server, runs tests, shuts down
npm run test:e2e:dev

# Or manually in two terminals:
# Terminal 1
npm run dev

# Terminal 2
E2E_ENDPOINT=http://localhost:5173 npm run test:e2e
```

#### E2E Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `E2E_ENDPOINT` | `http://localhost:8787` | Dev server URL |
| `E2E_PRESIGNED` | (unset) | Set to `true` to enable presigned upload tests |
| `E2E_CONTAINER` | (unset) | Set to `true` to enable container extraction tests (requires Docker) |
| `E2E_THUMBNAILS` | (unset) | Set to `false` to skip thumbnail tests on a runtime without the jSquash wasm codecs |
| `E2E_SITE_HOST_SUFFIX` | (unset) | The suffix the server was started with; unset ⇒ the site-host suite is skipped |
| `E2E_COMPAT_GCS_HOST` | (unset) | The `COMPAT_GCS_HOST` the server was started with; unset ⇒ the compat credential and GCS API tests are skipped. The Go client scenarios (`e2e/compat-gcs/`) also need `go` 1.27 on `PATH`, and are skipped with a warning without it |
| `E2E_COMPAT_SIGNED_PATH_PREFIX` | (unset) | The `COMPAT_SIGNED_PATH_PREFIX` the server was started with; set, the `signed-put` scenario also writes through a URL rewritten under it |
| `E2E_MOCK_DOH` | (unset) | Base URL of the mock DoH resolver (`e2e/mock-doh.ts`); unset ⇒ the custom-domain verification tests are skipped |

`npm run test:e2e:node` starts `runtime/node` instead of wrangler and sets
`E2E_PRESIGNED=false`, `E2E_CONTAINER=false` and `E2E_THUMBNAILS=false`, since
that runtime has none of those three features by default. To run it on an
S3-compatible store, export `OBJECT_STORE_*` for an existing bucket and
`E2E_PRESIGNED=true`; `npm run test:e2e:s3` does that for the presigned upload
tests. The script also sets `SIGNING_SECRET`,
without which the password-protection suite (`e2e/access.test.ts`) would be
exercising the missing-secret path rather than the feature. Everything else
runs unchanged.

### Container Tests (Go)

```bash
cd container/archive-extractor
go test -v -race -count=1 ./...
```

Serve and the extractor test against the same zip and tar archives in `scripts/fixtures/`.
After a change to the tar fixtures or to the index format, write them again:

```bash
(cd scripts/fixtures/tar && go run . -out data)
(cd container/archive-extractor && go test -run TestIndexMatchesSharedFixtures -update .)
```

## Database

Metadata is stored in Cloudflare D1 (SQLite). Sessions and upload sessions use KV with TTL auto-expiration.

### Schema Migrations

The domain schema lives in `adapters/cloudflare/migrations/`. wrangler applies
it to D1 and records each applied file in D1's `d1_migrations` table.
`adapters/sql/migrations/` holds the `kv` and `queue_messages` tables, which
stand in for Cloudflare KV and Queues. The Node runtime and the unit tests
apply both directories. D1 must never get the second one.

[Atlas](https://github.com/ariga/atlas) checks the files but never applies
them (see [ADR-020](./docs/adr/020-atlas-migrations.md)). Each directory has an
`atlas.sum`, and `npm run db:check` runs these checks against `origin/main`
(set `DB_CHECK_BASE` to compare with another ref):

- every entry except `atlas.sum`, dotfiles and subdirectories included, is a
  file named `NNNN_name.sql`, and no two files share a prefix;
- a file on the base branch is unchanged;
- a new file sorts after the base branch's highest prefix;
- `atlas.sum` matches the files, and the files replay on SQLite;
- the new files contain no destructive change.

CI runs the same command, and deploy waits for it. The first run downloads the
Atlas binary pinned in `tools/atlas.lock`, so it needs network access. It needs
no Atlas account.

Upstream may remove old Atlas builds. CI caches the binary, but GitHub evicts
a cache that no run used for 7 days. If the pinned binary is gone upstream and
the cache is gone too, the `migrations` job fails and blocks deploy. Fix it
with a PR that bumps `tools/atlas.lock`: the version and all four sha256 lines,
each checked against a download of that binary.

To add a domain migration:

```bash
npx wrangler d1 migrations create reearth-serve <description>
# edit the new file, then:
npm run db:hash
npm run db:check
```

A Node-only migration goes in `adapters/sql/migrations/`, created by hand with
the next free prefix and a name that no domain migration uses.

Rules:

- **Never edit a merged migration.** Add a new one. A changed file replays
  differently on a fresh database, and `db:check` fails on it.
- **Renumber on a collision.** If another PR merged the same prefix first,
  rename your file to the next free prefix and rerun `npm run db:hash`.
- **Do not use `atlas migrate diff`.** Its output for this schema fails on D1,
  and its timestamp file names break the `NNNN` order.
- **Waive a destructive change only on purpose.** A table rebuild (create a new
  table, copy, drop the old one) trips the lint. Put a
  `-- atlas:nolint <code>` line that names each analyzer it waives, such as
  `DS102` for a dropped table, directly above the statement with no blank line
  between, and a comment line above it that says why. That waives the one
  statement. The same directive at the top of the file, followed by a blank
  line, waives the whole file; do not use that form. A bare
  `-- atlas:nolint` waives every analyzer and fails `db:check`.

```sql
-- Rebuild assets to change a column type; the data is copied above.
-- atlas:nolint DS102
DROP TABLE assets_old;
```

Other commands:

```bash
# Apply locally (development)
npx wrangler d1 migrations apply reearth-serve --local

# List pending migrations
npx wrangler d1 migrations list reearth-serve --remote
```

`scripts/deploy.sh` applies pending migrations to remote D1 before each
deploy. The E2E script (`scripts/e2e.sh`) clears the local state and applies
them to a local D1.

### Schema Changes

- **Backward-compatible changes** (add table, add nullable column): Apply migration first, then deploy code.
- **Breaking changes** (drop column, rename): Two-step deploy — first remove code references, then drop column in a separate migration.

## Deployment

### CI/CD

CI runs on every pull request and on push to `main`:
- TypeScript type check + unit tests
- Production build
- Go lint + tests for containers
- SQL and blob tests (`npm run test:libsql`) and the end-to-end tests of the Node runtime (`bash scripts/test-libsql.sh -- npm run test:e2e:node`) against a libSQL server in Docker
- Migration checks (`npm run db:check`)
- API breaks (`docs/openapi.json` compared with `main`), see [API breaks](#api-breaks)

Deployment is triggered on push to `main`, once the `CI` job passes, via `scripts/deploy.sh`:
1. `deploy.sh build` builds the code. This step does not get `CLOUDFLARE_API_TOKEN`
2. `deploy.sh deploy` applies the D1 migrations (`--remote`) and deploys the build to Cloudflare Workers

Before the migrations, `scripts/deploy-order.ts` compares the commit with the one production runs. Each deploy stores its commit in the Worker variable `DEPLOYED_COMMIT`.

| Production runs | The deploy job |
|---|---|
| A newer commit of `main` | Changes nothing and says so in the summary of the run |
| The same commit or an older one | Deploys |
| No recorded commit, or one that is not on `main` | Deploys with a warning, and so records its commit |
| Cannot be read, or `main` cannot be fetched | Changes nothing and fails. Run the job again |

A run uses the scripts of its own commit, so do not rerun a run on `main` from before this check: it still deploys its old commit. To return to an older version, revert on `main`: the revert is the newest commit. `npm run deploy` by hand records its commit too, without any uncommitted changes, but is not checked.

### API Breaks

CI stops a pull request that breaks clients of the API. To break the API on purpose, add a file to [`docs/api-breaks/`](docs/api-breaks/README.md) that says so. A push to `main` only reports breaks, but it fails, and does not deploy, when the comparison itself fails.

CI merges the pull request into `main` and compares the result with that `main`. A stacked pull request also shows the breaks of the ones below it that are not on `main` yet, together with the files that accept them. A change of its base branch starts no new CI run, so after the pull request below it is merged, change the base to `main`, then merge `main` into the branch and push. Otherwise every check still shows its old result.

A local run compares your branch with the commit where it left `main`, so merge `main` first to get the result of CI. Install Node 22 or later, jq and [oasdiff 1.46.0](https://github.com/oasdiff/oasdiff/releases/tag/v1.46.0), run `npm run openapi:update`, commit, and run this from the repository root:

```sh
git fetch --no-tags origin main
base=$(git merge-base HEAD refs/remotes/origin/main)
findings=$(mktemp)
bash scripts/openapi-findings.sh "$base" > "$findings"
node --experimental-strip-types scripts/openapi-breaks.ts check "$findings" "$base"
```

No output means that the check passes. If it stops at a break that you want, and neither your branch nor one below it has a file yet, write one:

```sh
node --experimental-strip-types scripts/openapi-breaks.ts draft "$findings" > docs/api-breaks/short-name.md
```

Replace the two comments in the file with words, commit it, and run the check again. After another break in the same branch, do not write the file again. Add the lines that the check prints to its findings.

The check can miss:

- a removed `anyOf` alternative, a schema replaced by a plain object, or a narrower range of response values
- server addresses, the meaning of a field, and any behavior that the document does not describe, such as refusing input that was ignored before
- everything, when the pull request changes the check: its job in `ci.yml`, `scripts/openapi-*`, `.oasdiff.*` or `oasdiff-levels.txt`

Look for these in the review, even when the check passes.

### Container rollouts

A full CI deploy records its commit, UTC start time and application names in `CONTAINER_ROLLOUTS`. CI keeps the containers and carries the record forward only when all these checks pass.

- Production runs one Worker version at a known commit of `main`. The recorded deploy began less than seven days ago at this commit or an ancestor.
- The applications, container sources, Wrangler configuration, lockfile, `.dockerignore`, `.gitattributes` and deploy scripts still match.
- Each application has exactly one rollout since that start time. It began within 30 minutes and completed. CI reads fresh history before it skips replacement.

The next deploy after seven days rebuilds the images for updates to packages installed during the build. Changing a pinned base image digest in a Dockerfile triggers replacement on the next deploy. To force replacement, run `npm run deploy` from current `main`. A manual deploy records `manual` instead of the commit, so CI requests replacement again next time.

The Worker is already live during the wait. The job checks every application while any rollout is unfinished, for up to 20 minutes. Once none is pending, the job warns if a rollout is still missing after two minutes, or at once if access is denied. This can happen when an image needs no change.

A reverted, replaced or second rollout fails the job immediately. An unfinished rollout fails the job at the 20-minute limit, even if it disappears. Check each application in Cloudflare Containers, fix the cause and rerun the deploy job for current `main`.

### GitHub Secrets

| Secret | Description |
|--------|-------------|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with Workers + Containers + R2 + KV + D1 permissions |
| `CLOUDFLARE_ACCOUNT_ID` | Optional. When unset, `scripts/deploy.sh` lists the accounts the token can see and uses the only one; with several, set this or `CLOUDFLARE_ACCOUNT_NAME` |
| `CLOUDFLARE_ACCOUNT_NAME` | Optional. Picks the account by name when the token can see more than one |
| `CLOUDFLARE_KV_NAMESPACE_ID` | KV namespace ID |
| `CLOUDFLARE_D1_DATABASE_ID` | D1 database ID |
| `CLOUDFLARE_R2_BUCKET_NAME` | R2 bucket name |

### Worker Secrets (wrangler)

Set via `npx wrangler secret put <NAME>`:

| Variable | Required | Description |
|----------|----------|-------------|
| `ASSET_TTL_SECONDS` | Yes | Asset expiry time in seconds (default: 3600, set in wrangler.toml) |
| `BASE_URL` | Yes | Public base URL for file download links (set in wrangler.toml) |
| `R2_S3_ENDPOINT` | Yes* | R2 S3-compatible endpoint (`https://<account-id>.r2.cloudflarestorage.com`) |
| `R2_ACCESS_KEY_ID` | Yes* | R2 API token access key ID |
| `R2_SECRET_ACCESS_KEY` | Yes* | R2 API token secret access key |
| `R2_BUCKET_NAME` | Yes* | R2 bucket name |
| `R2_SCOPED_CREDENTIALS` | No | `"true"` gives each run of the archive extractor temporary R2 credentials for its own objects (ADR-012 §2). Unset or `"false"` ⇒ it gets the key above. Any other value ⇒ no such run starts. A var, set in `wrangler.toml` |
| `OIDC_ISSUER_URL` | No | OIDC Issuer URL for JWT authentication |
| `OIDC_AUDIENCE` | No | JWT audience claim for token validation |
| `SERVICE_CLIENTS` | No | Programs that may sign in with a client-credentials token of the OIDC provider, as JSON; see [Programs](./README.md#programs). A listed program needs `OIDC_ISSUER_URL` and `OIDC_AUDIENCE`. Not a secret. An invalid value stops Node at startup; on Workers every `/api/` and `/files` request answers `500`. |
| `CERBOS_ENDPOINT` | No | Cerbos PDP endpoint URL (http or https) for authorization; starting policies in `docs/examples/cerbos/`. An outage answers 503 with `Retry-After: 5`. An invalid value stops Node at startup; on Workers every `/api/` and `/files` request answers `500`. |
| `CLEANUP_SCHEDULED` | No | `"true"` where a cron trigger runs the cleanup, so that failed jobs answer `willRetry: true` while Serve will start them again. Unset, any other value, or an `INTERNAL_API_SECRET` under 32 characters ⇒ `false`. A var, set in `wrangler.toml` next to its cron. `npm run dev` runs no cron: if your `.dev.vars` has the R2 keys and such a secret, add `CLEANUP_SCHEDULED="false"` |
| `SIGNING_SECRET` | No‡ | HMAC key for the viewer-authentication cookie of password-protected sites (ADR-013 B7), not used for delivery tokens (ADR-014 §4). Also signs GCS access tokens (ADR-019). At least 32 random characters: a shorter one is not used, which is logged. A secret (`wrangler secret put SIGNING_SECRET`), not a var |
| `DELIVERY_TOKEN_KEYS` | No | Delivery token key ring, `{"active":"<kid>","keys":{"<kid>":"<base64 secret>"}}`, at most two keys of 32 bytes or more. Generate a secret with `openssl rand -base64 32`. An invalid value stops Node at startup; on Workers every `/api/` and `/files` request answers `500`. |
| `CREDENTIALED_ORIGINS` | No | Comma-separated exact origins, besides Serve's own, whose pages may read a protected file with the visitor's cookie. An entry with a path, a wildcard or `null` fails at start |
| `SITE_HOST_SUFFIX` | No | Wildcard suffix site hosts live under, e.g. `.sites.example.net` (ADR-013 B1). Unset ⇒ site hosts and custom domains are off. Set in `wrangler.toml` once the zone is ready |
| `SITE_REGISTRABLE_DOMAIN` | With `SITE_HOST_SUFFIX` | The registrable domain the site hosts live under, e.g. `example.net`. The Worker refuses to serve when the suffix is not under it or when the `BASE_URL` host is |
| `SITE_DOMAIN_IS_PUBLIC_SUFFIX` | No | `"true"` skips the site-isolation check, for a domain on the Public Suffix List. Logged |
| `CF_API_TOKEN` | No† | Cloudflare API token with `Zone → SSL and Certificates: Edit` on the site-host zone, for Cloudflare for SaaS custom hostnames (ADR-013 B5) |
| `CF_ZONE_ID` | No† | The zone the custom hostnames are registered on (ADR-013 B5) |
| `SITE_FALLBACK_ORIGIN` | No | What a customer CNAMEs their domain at — Cloudflare for SaaS's fallback origin. Unset ⇒ the host of `BASE_URL` |
| `SITE_DNS_RESOLVER_URL` | No | DNS-over-HTTPS endpoint used for the custom-domain TXT check. Default `https://cloudflare-dns.com/dns-query` |
| `COMPAT_GCS_HOST` | No | Host the GCS-compatible API answers on (ADR-019), e.g. `storage.example.com`. A bare `host[:port]`; a scheme or path refuses to start, as does the host of `SITE_HOST_SUFFIX` or a parent of it. Key files name it as their token endpoint. Unset ⇒ the API is off and issuing a GCS credential answers 501 |
| `COMPAT_SIGNED_PATH_PREFIX` | No | Path an application puts in front of a V4 signed URL's path after signing. A signed request is checked against its path as received, then with the prefix removed (ADR-019 §4). Must start with `/` |
| `COMPAT_OBJECTS_HOST` | No | Read-only public objects host (ADR-019 §6), e.g. `objects.example.com` with `{bucket}.objects.example.com`. A bare `host[:port]`. Needs a wildcard certificate for the virtual-host form. May not equal, sit under or sit over the `BASE_URL` host, `COMPAT_GCS_HOST` or the `SITE_HOST_SUFFIX` base |
| `EXTERNAL_DIRECTORY_URL` | No | Optional adapter setting. Takes workspaces, members and decisions from an external directory; see [`adapters/external-directory/README.md`](./adapters/external-directory/README.md). Excludes `CERBOS_ENDPOINT` and needs `OIDC_ISSUER_URL` and `OIDC_AUDIENCE`. An invalid or blank value stops Node at startup; on Workers every `/api/` and `/files` request answers `500`. |
| `ACCOUNTS_URL` | No | Old name of `EXTERNAL_DIRECTORY_URL`, still accepted with a warning. See [Renaming `ACCOUNTS_URL`](./adapters/external-directory/README.md#renaming-accounts_url) |
| `REQUIRE_EXTERNAL_DIRECTORY` | No | `"true"` makes a missing external directory setting a config error, so a lost secret does not select the local directory. Releases that do not know this setting ignore it |
| `ADMITTED_WORKSPACES` | No | Comma-separated workspace ids. Requires `EXTERNAL_DIRECTORY_URL`. People, programs and service keys can use only [listed workspaces](./docs/external-directory/README.md#limiting-serve-to-named-workspaces). Unset admits all workspaces. |

\* Required for presigned URL uploads and archive extraction containers.

‡ Required only to protect a site. Unset, an asset cannot be given a password
(`501` on the PATCH) and one that already has one answers `503` instead of
serving its bytes — fail closed, the same rule `INTERNAL_API_SECRET` follows.

† Both or neither. With both, a verified custom domain is registered on the
zone and gets a DV certificate automatically; with neither, the customer is
told to CNAME at the fallback origin and the operator terminates TLS
themselves (which is what the Node runtime always does).

### Initial Setup

```bash
# Create R2 bucket
npx wrangler r2 bucket create reearth-serve

# Create KV namespace
npx wrangler kv namespace create reearth-serve
# → Set the returned ID as CLOUDFLARE_KV_NAMESPACE_ID

# Create D1 database
npx wrangler d1 create reearth-serve
# → Set the returned ID as CLOUDFLARE_D1_DATABASE_ID

# Apply D1 schema
npx wrangler d1 migrations apply reearth-serve --remote

# Create R2 S3 API token (Cloudflare Dashboard → R2 → Manage R2 API Tokens)
# → Set R2_S3_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY via wrangler secret put

# Enable Cloudflare Containers (Dashboard → Workers & Pages → Containers)

# Create extraction queues
npx wrangler queues create reearth-serve-extraction
npx wrangler queues create reearth-serve-extraction-dlq

# Deploy
npm run deploy
```

### Local Deploy

```bash
cp .env.example .env
# Fill in CLOUDFLARE_KV_NAMESPACE_ID, CLOUDFLARE_D1_DATABASE_ID,
# CLOUDFLARE_R2_BUCKET_NAME. CLOUDFLARE_ACCOUNT_ID is optional: it is
# auto-selected from the API token when the token sees exactly one account.
npm run deploy
```

## Architecture Decisions

Architecture Decision Records are in [`docs/adr/`](./docs/adr/).
