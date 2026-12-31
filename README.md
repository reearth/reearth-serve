# Re:Earth Serve

Asset hosting built on Cloudflare Workers + R2 + D1 — upload any file or a 200 GB-class archive through the CLI/API, and every file (or extracted archive entry) gets served over HTTP with versioning, range requests, and thumbnails.

![demo](./docs/demo.gif)

## ✨ Features

- ⚡ **CLI First** — Run `upload myfile.geojson` and instantly get a public URL. No authentication required in demo mode. Both CLI and API are available, making it easy to integrate with CI/CD pipelines and AI agents.
- 🔄 **Asset Versioning** — Upload new content to an existing asset without changing its ID or URL. Each version is immutable; set an active version or default to the latest. Rollback by switching the active version.
- 📦 **Archive Extraction** — ZIP, tar, tar.gz and tar.bz2 uploads are automatically extracted and served as individual files. 7z, tar.xz and tar.zst uploads are too when `ACCEPT_MORE_ARCHIVE_FORMATS` is on (off by default). Supports 200 GB-class archives (tested with a 250 GiB PLATEAU CityGML zip), checkpoint-based resume, per-entry retries, and root folder auto-stripping. Deflate zip entries are transmuxed to gzip objects without recompression, so extraction is network-bound rather than CPU-bound. Only an entry whose data is cut into very many small blocks, or is followed by other bytes, is compressed again. The extractor refuses an archive with more than 1,000,000 entries, or one that would expand past 4 TiB or 100 times its own size (never less than 1 GiB), or whose decoders need more than 1.5 GiB for their dictionaries (`MAX_DECODER_MEMORY_BYTES`; a tar.zst may have a window of at most half of it), and the job's error names the cap. These are the container image's defaults; Serve does not forward settings for them, and none of them follows the memory of the container. The image also sets `GOMEMLIMIT=5GiB`, the memory at which Go collects garbage more often; a `CONTAINER_LAUNCHER` replaces it with 80% of the memory it gives the container. See [ADR-010](./docs/adr/010-large-archive-extraction-hardening.md) and [ADR-011](./docs/adr/011-recompression-free-extraction.md).
- 📡 **HTTP Range Requests** — Full support for `Range` headers (HTTP 206), enabling partial file reads. Works with PMTiles, Cloud-Optimized GeoTIFF (COG), and other formats that rely on byte-range access — no full download needed.
- 🚀 **Presigned URL Uploads** — Large files (>100MB) bypass the Worker body size limit via presigned URLs for direct-to-R2 uploads with automatic multipart splitting.
- 🗜️ **Gzip Compression** — The CLI compresses compressible files (JSON, GeoJSON, CSV, 3D Tiles, glTF, MVT, etc.) locally before upload. The compressible-extension list comes from [`@reearth/compressible`](https://github.com/reearth/compressible) (curated from jshttp/mime-db). On download, gzip-stored files are decompressed on-the-fly. Range requests on compressed files are also supported, except that a range starting more than 64 MiB into the file gets `200` with the whole file, because gzip decodes only from its start.
- 🔐 **Authentication & RBAC** — JWT-based authentication via any OIDC-compliant IdP, with workspace-scoped role-based access control (owner/admin/editor/viewer). Optional Cerbos PDP integration for policy-based authorization.
- 🖼️ **Image Thumbnails** — Uploaded JPEG/PNG/WebP/GIF images get up to four WebP thumbnails generated asynchronously, none larger than the image (`xs` 64px, `sm` 128px, `md` 512px, `lg` 1280px). A request reads the stored file and resizes nothing. `xs` is sized to fit comfortably inside CesiumJS's TextureAtlas on mobile (≈800 unique billboards on a 2048 atlas). Images up to 1024 × 1024 pixels (and 4 MiB) run through jSquash WASM in the Worker; larger ones, GIFs and WebP other than plain lossy go to a libvips container. Accessible via `/files/:id/_thumbs/:size.webp` or `?thumb=:size` on a single-file URL. See [ADR-009](./docs/adr/009-image-thumbnail-generation.md).

## Quick Start

```bash
npm install
npm run dev        # Start dev server (React Router + Cloudflare Workers)
```

### Upload a file (CLI)

```bash
npm run cli -- upload myfile.geojson
# → http://localhost:5173/files/abc123/myfile.geojson
```

### Upload a folder as a site (CLI)

```bash
npm run cli -- upload ./dist --site --name my-map
# → http://localhost:5173/files/abc123/dist.zip
#   Site: https://abc123.sites.example.net/
#   Named site: https://my-map.sites.example.net/
```

`upload <dir>` zips the directory (stored, not deflated) into a temp file and uploads that as `<dirname>.zip`, so the whole path from a build output to a URL is one command. `--site` turns on the SPA fallback, `--name <slug>` claims a named site host, and `--password` prompts for a shared password — all three need a project, so run `project use <id>` first.

By default, `upload` and `asset create` print only the URLs. With `--json`, the result includes the URLs and the asset with any settings applied by `--site` or `--password`.

### Upload a file (API)

```bash
curl -i -X POST http://localhost:5173/api/v1/assets \
  -H "Content-Type: application/geo+json" \
  -H "X-Filename: myfile.geojson" \
  -H "Content-Length: $(wc -c < myfile.geojson)" \
  --data-binary @myfile.geojson
```

For direct uploads of assets and versions, percent-encode the UTF-8 filename once in `X-Filename`. Send `東京.txt` as `%E6%9D%B1%E4%BA%AC.txt`, a space as `%20`, and a literal `%` as `%25`. The server decodes once and returns 400 for malformed encoding or an invalid name. Upload sessions still take the original filename in JSON.

**Breaking change.** Update the server first and all direct upload clients the same day. Raw non-ASCII names and malformed escapes return 400. An old client that sends `a%20b.txt` gets `a b.txt`.

**Breaking change.** Direct uploads accept only `gzip` or `identity` in `Content-Encoding`, in upper or lower case. Any other value, including a list, returns `415 unsupported_media_type`. Send a file that has another encoding uncompressed or as gzip. A body labelled `GZIP` must now be gzip data. `identity` means the same as no header. `X-Original-Size` must contain only digits and be at most 9007199254740991. Any other value returns `400 invalid_request`. You can leave out both headers or send them empty.

Named URLs reject filenames containing the literal text `%2F`, so `file cp` and `file sync` cannot fetch them. Only single files can use `/files/{id}` instead.

When calling with `Authorization: Bearer <jwt>`, add
`X-Project-Id: <projectId>` — authenticated uploads must be project-scoped
and the caller needs `create_asset` on that project (see [Authorization](#authorization)). Anonymous
(demo-mode) uploads omit both headers and are tracked by `X-Session-Id`. Read
that ID from the response headers of the first upload, which `-i` prints, and
keep it secret. Send it in `X-Session-Id` on later requests. Response bodies for
assets and versions do not include it.

**Asset and version responses.** Unset fields are left out, including in `currentVersion`. A missing `expiresAt` means the asset never expires. A missing `activeVersionId` means no version is pinned. Values inside `userMeta` stay as sent, including `null`.

**Storage by hash.** `BLOB_STORAGE_ENABLED` decides whether bytes are stored by their hash, and it is off by default. While it is off, every upload is stored under `assets/…`, nothing is deduplicated, and a presigned upload whose hash the store did not confirm records no `sha256` and no `integrity`: a wrong hash on a multipart upload is then not noticed. What is said below about `pending` uploads, `integrity-verification` jobs, the backfill and shared bytes applies only while it is on. Before turning it on, read [Rollout in ADR-017](./docs/adr/017-content-addressed-blobs-and-integrity.md#7-rollout): from then on you can only go back to a release that reads storage by hash.

**Integrity.** Add `-H "X-Content-SHA256: $(shasum -a 256 myfile.geojson | cut -d' ' -f1)"` to have the store verify the body: a mismatch answers `422` and nothing is stored, a malformed value `400`. The hash is of the bytes sent (after gzip, for a `Content-Encoding: gzip` upload). Without the header Serve hashes the body itself. Either way the asset (or version) records `sha256` and `integrity: "verified"`, and `/files` sends the hash back as `X-Content-SHA256` whenever it serves those stored bytes, so a consumer can check what it fetched. It sends no hash while an upload is `pending`, or once its bytes were replaced through its upload URL. It notices that by the store's entity tag, if one was recorded when the upload completed. Presigned upload sessions take the same hash as a `sha256` field: a single PUT requires it and signs it into the URL as `x-amz-checksum-sha256`, together with `If-None-Match: *` (send every header in the session's `headers`; if the answer is lost, send the PUT again, and go on to the completion if it gets 412, because an object is then already there); a multipart upload, or a single PUT whose checksum the store did not confirm, records it as `integrity: "pending"`, as does a multipart upload that declared nothing. A pending upload is servable. An `integrity-verification` job (listed under `/api/v1/jobs`) then hashes the stored object once: on a match, or when nothing was declared, the asset becomes `integrity: "verified"` with the computed `sha256`; on a mismatch the asset is deleted with its bytes and anything extracted from it, and the job ends `failed` with `error: "SHA-256 mismatch"`. While a declared upload is still pending, uploading a new version to it answers `409`. If the job runs out of retries, the answer has the code `verification_stopped` and names the job; run it again with `POST /api/v1/jobs/{id}/retry`. Presigned sessions also take `contentEncoding` (`gzip` or `identity`): the encoding the client will upload, which the server stores as stated and echoes back. A client that declares `sha256` should send it, so it never has to guess whether the server would gzip; without it the server decides by file name and size, as before. `skipExtraction: true` on a session stores an archive without extracting it, like the `X-Skip-Extraction: true` header on a direct upload. The upload errors a client acts on carry a stable `code` alongside `detail`. Examples include `checksum_mismatch` (422), `upload_under_verification`, `verification_stopped` and `blob_unavailable` (409).

**Assets stored before hashes were recorded.** Assets and versions uploaded before Serve recorded hashes have no `sha256` or `integrity` (the fields are omitted). With `BLOB_STORAGE_ENABLED` on, set `INTEGRITY_BACKFILL_ENABLED=true` (a `[vars]` entry in `wrangler.toml`, or the environment variable on Node) and the cleanup cron hashes them a few at a time: each row gets an `integrity-backfill` job (listed under `/api/v1/jobs`) that reads the stored object once, the way verification does (on Cloudflare the Worker hashes an object of up to 32 MiB itself, and the extractor container a larger one), and records its hash with `integrity: "verified"`. `INTEGRITY_BACKFILL_BATCH_SIZE` (default `2`) caps how many of these jobs are open at once, since one for a large object takes an extractor instance. A backfill never deletes or rejects anything: a row whose object is missing keeps no hash and its job ends `failed` with the reason, and a row is never picked twice (`POST /api/v1/jobs/{id}/retry` runs one again).

**Where declared uploads are stored.** With `BLOB_STORAGE_ENABLED` on, a direct upload that declares its hash is stored once per workspace at `blobs/{workspaceId}/{sha256}/{random}` (`p_{projectId}` for a project with no workspace, `_demo_{sessionId}` for a demo upload, so anonymous sessions never share bytes); an undeclared one stays at `assets/{assetId}/…` as before. A presigned session always uploads to `assets/{assetId}/…`, declared or not. Nothing about this is visible to clients: URLs are unchanged, responses do not name the key, and storage usage is still counted per asset and version. Assets and versions with the same declared bytes in a workspace share one object, which is deleted by the cleanup cron 24 hours after the last of them is gone.

**Uploading bytes the workspace already has.** The answer is the same as for new bytes, whether `BLOB_STORAGE_ENABLED` is on or off; with it on, the upload may end sooner. Every upload sends the whole file and the server reads all of it; the response, the jobs and the usage counters are the same either way. What a duplicate saves while it is on is storage, after the fact: a direct upload whose bytes the workspace already stores is checked in full and then not written again, and a presigned upload is moved onto the stored copy once its hash is confirmed (at `complete`, or when its verification job matches), its own object being deleted by the cleanup cron a day later. An empty body with `X-Content-SHA256` is an upload of an empty file: it answers `422` unless the hash is the SHA-256 of zero bytes, and `400` with `Content-Encoding: gzip`, whatever the workspace holds. Bytes stored in other workspaces never count. In the rare case a direct upload cannot be stored because of a concurrent change on the server, it answers `409` (`blob_unavailable`); upload again. See [ADR-017](./docs/adr/017-content-addressed-blobs-and-integrity.md).

Point the CLI at a deployment with `REEARTH_SERVE_ENDPOINT=https://api.example.com` (or `--endpoint` per command). Values for the Re:Earth deployment are in [docs/examples/reearth](./docs/examples/reearth/README.md).

## Architecture

| Component | Technology |
|-----------|-----------|
| Runtime | Cloudflare Workers |
| Storage | Cloudflare R2 (zero egress) |
| Metadata | Cloudflare D1 (SQLite) |
| Sessions | Cloudflare KV (TTL auto-expiry) |
| Queues | Cloudflare Queues (extraction, thumbnails) |
| Containers | Cloudflare Containers (Go) |
| API | Hono |
| UI | React Router (SSR) + Tailwind CSS |
| CLI | Commander.js + tsx |

### Optional adapters

- [External directory](./adapters/external-directory/README.md). Set `EXTERNAL_DIRECTORY_URL` to take workspaces, members and decisions from an external directory. The [contract](./docs/external-directory/README.md) says what the directory must do.

### Project Structure

| Directory | Description |
|-----------|-------------|
| `core/` | Provider-independent Hono routes, domain logic and port interfaces |
| `adapters/cloudflare/` | Cloudflare adapters (D1, KV, R2, Queues, Containers) and the composition root |
| `adapters/cloudflare/migrations/` | D1 schema migrations (the domain schema) |
| `adapters/sql/` | Provider-independent SQL layer: repositories, atomic writes, `SqlKeyValue`, `SqlJobQueue` |
| `adapters/sql/migrations/` | `kv` / `queue_messages` tables — applied only where Cloudflare KV and Queues do not exist |
| `adapters/memory/` | In-memory and `node:sqlite` adapters (tests, local runtimes) |
| `adapters/s3/` | File storage and presigned URLs on an S3-compatible store (Node runtime) |
| `adapters/webcrypto/` | WebCrypto adapters shared by every runtime (delivery token HMAC) |
| `runtime/cloudflare/` | Cloudflare Worker entrypoint (`wrangler.toml` `main`) |
| `runtime/node/` | Plain Node entrypoint (API only) |
| `shared/` | Shared types (Zod schemas) and API path constants |
| `app/` | React Router frontend |
| `cli/` | CLI client (Commander.js) |
| `container/archive-extractor/` | Archive extraction container (Go): zip, the tar family and 7z → R2 |
| `container/thumbnail/` | Thumbnail container (Go, libvips) for the images that the Worker does not decode itself. It gets signed URLs for one image and its thumbnails, and no object store key |
| `e2e/` | E2E tests |
| `docs/adr/` | Architecture Decision Records |

### Storage Design

| Store | Backend | Entities | Rationale |
|-------|---------|----------|-----------|
| D1 | SQLite | Assets, Jobs, Projects, Workspaces, Members, Storage Usage, Events, Webhooks | Strong consistency, atomic operations, relational queries |
| KV | Key-Value | Sessions, Upload Sessions | TTL auto-expiration for ephemeral data |
| R2 | Object Storage | File content | Zero egress cost, Range request support |

See [ADR-003](./docs/adr/003-kv-to-d1-migration.md) for the D1 migration rationale, [ADR-005](./docs/adr/005-asset-versioning.md) for asset versioning, [ADR-006](./docs/adr/006-derived-asset-and-asset-edge.md) for derived assets and dependency graphs, [ADR-007](./docs/adr/007-webhooks-and-event-log.md) for webhooks and event logging, and [ADR-020](./docs/adr/020-atlas-migrations.md) for how migrations are checked.

### Running on Node (API only)

The same `core/` code also runs on a plain Node process, with no Cloudflare
services at all (see [ADR-012](./docs/adr/012-multi-cloud-portability.md)). The
[self-hosting guide](./docs/self-hosting.md) covers one machine with Docker, AWS and
Google Cloud, and lists the settings that matter there. This is a preview: do not
keep your only copy of a file on it yet.

```bash
npm run start:node   # http://localhost:8788
```

It serves **`/api/*` and `/files/*` only**. The React Router UI is not served —
SSR on Node is out of scope, and any other path returns 404 saying so.

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `8788` | Listen port |
| `BASE_URL` | `http://localhost:$PORT` | Public base URL used in generated file links |
| `SQLITE_PATH` | `:memory:` | SQLite database file; in-memory by default. A file survives restarts: each boot applies only pending migrations and refuses to start if an applied one was edited (ADR-020). A file created before the ledger is refused; recreate it |
| `INTERNAL_API_SECRET` | (unset) | Shared secret for `/api/internal/*`, except the erasure route, and for `POST /internal/cron`; unset ⇒ both refuse every request |
| `CLEANUP_SCHEDULED` | (unset) | `"true"` when something calls `POST /internal/cron` regularly, which the server cannot see. Failed jobs then answer `willRetry: true` while the server will start them again. Unset, `"false"`, or no `INTERNAL_API_SECRET` ⇒ always `false`, also when a cron does start jobs again. Any other value fails at startup. The files in `deploy/` set it. On Cloudflare it is a `[vars]` entry in `wrangler.toml`, any other value counts as unset, and the secret needs at least 32 characters |
| `EVENT_ERASURE_SECRET` | (unset) | Secret of `POST /api/internal/events/erasures` alone (ADR-007 §3): 32 characters or more, and not the value of `INTERNAL_API_SECRET`. Unset, too short or the same ⇒ that route answers 503 |
| `SIGNING_SECRET` | (unset) | HMAC key for the password cookie of protected sites (ADR-013 B7); at least 32 random characters. Unset or shorter ⇒ protected assets answer 503, setting password protection returns 501, and a GCS access token is refused |
| `CREDENTIALED_ORIGINS` | (unset) | Comma-separated exact origins, besides Serve's own, whose pages may read a protected file with the visitor's cookie; an entry with a path, a wildcard or `null` fails at startup |
| `DELIVERY_TOKEN_KEYS` | (unset) | Delivery token key ring, `{"active":"<kid>","keys":{"<kid>":"<base64 secret>"}}`: at most two keys of 32 bytes or more. Unset ⇒ delivery tokens are off; an invalid value fails at startup |
| `WEBHOOK_SECRET_KEYS` | (unset) | Key ring that encrypts the signing secrets of webhooks, `{"active":"<kid>","keys":{"<kid>":"<base64 of 32 bytes>"}}`, at most two keys (ADR-007 §9). Unset or unusable ⇒ webhooks are off and answer 501. Once webhooks are on, do not go back to a release before #132 (`cb5a3175`), because it sends deliveries that were ended |
| `WEBHOOK_ALLOWED_INTERNAL_HOSTS` | (unset) | Comma-separated host names whose addresses a webhook may have although they are internal (ADR-007 §6) |
| `EVENT_LIVE_DAYS` / `EVENT_ARCHIVE_DAYS` | `30` / `1825` | How many days an event stays in the database before it is exported, and how many days after that it is kept in the warehouse. Without an exporter it stays in the database for both together. An invalid value fails at startup |
| `ANONYMOUS_UPLOAD_ENABLED` | (unset) | `"true"` to allow uploads without a token. Alone it works only when `BASE_URL` is loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`); on any other host startup fails unless `ANONYMOUS_UPLOAD_IN_PRODUCTION` is set too. Alone it also makes the server listen on loopback only (`127.0.0.1` and `::1`, not the rest of `127.0.0.0/8`), so other machines, and clients outside a container, cannot connect. Behind a proxy on the same host, set `BASE_URL` to the public URL: the proxy still reaches a loopback server |
| `ANONYMOUS_UPLOAD_IN_PRODUCTION` | (unset) | `"true"` keeps anonymous upload on when `BASE_URL` is not loopback, and keeps the server listening on every interface while it is on |
| `TRUST_PROXY` | (unset) | `"true"` only behind a proxy that replaces `X-Forwarded-For`, whose first entry is then the client. For proxies that append to it, set `TRUSTED_PROXY_HOPS` to their number instead: behind Cloudflare `1`, plus one for each further proxy that appends. With neither, the client is the socket address. `CF-Connecting-IP` is always ignored |
| `ASSET_TTL_SECONDS` | `3600` | TTL for assets that belong to no project |
| `OIDC_ISSUER_URL` / `OIDC_AUDIENCE` | (unset) | JWT verification (JWKS from discovery `jwks_uri`, fallback `{issuer}/.well-known/jwks.json`); unset ⇒ demo mode |
| `SERVICE_CLIENTS` | (unset) | Programs that may sign in with a client-credentials token, `{"<client id>":{"sub":"<subject>","workspaces":["<workspace id>"],"role":"viewer"}}` with role `viewer` or `editor` (see [Programs](#programs)). A listed program needs `OIDC_ISSUER_URL` and `OIDC_AUDIENCE`. Not a secret. An invalid value fails at startup; on Cloudflare it does not stop the deploy, and API and file requests then answer 500 |
| `SITE_HOST_SUFFIX` | (unset) | Site-host suffix, e.g. `.localhost:8788` (must start with `.`, port included); unset ⇒ site hosts and custom domains off |
| `SITE_REGISTRABLE_DOMAIN` | (unset) | Required with `SITE_HOST_SUFFIX`: the registrable domain the site hosts live under. Startup fails unless the suffix is under it and `BASE_URL` (also required then) is not, because hosts under one registrable domain are the same site to a browser |
| `SITE_DOMAIN_IS_PUBLIC_SUFFIX` | (unset) | `"true"` skips that check, for a domain on the Public Suffix List (and for `localhost`); logged at startup |
| `SITE_DNS_RESOLVER_URL` | `https://cloudflare-dns.com/dns-query` | DNS-over-HTTPS endpoint the custom-domain TXT check is asked of |
| `SITE_FALLBACK_ORIGIN` | (unset) | What a customer CNAMEs their domain at; unset ⇒ the host of `BASE_URL` |
| `COMPAT_GCS_HOST` | (unset) | Host the GCS-compatible API answers on (ADR-019), e.g. `storage.example.com`; a bare `host[:port]`, and a scheme or path refuses to start, as does the host of `SITE_HOST_SUFFIX` or a parent of it; key files name `<scheme of BASE_URL>://<host>/token` as their token endpoint. Unset ⇒ the API is off and issuing a GCS credential answers 501 |
| `COMPAT_SIGNED_PATH_PREFIX` | (unset) | Path an application puts in front of a V4 signed URL's path after signing, such as `/uploads`. A signed request is checked against its path as received, then with the prefix removed (ADR-019 §4). Must start with `/`; anything else fails at startup |
| `COMPAT_OBJECTS_HOST` | (unset) | Read-only public objects host of ADR-019 §6, e.g. `objects.example.com` (with `{bucket}.objects.example.com`); a bare `host[:port]` like `COMPAT_GCS_HOST`. Serves `GET` and `HEAD` of an object's key to anonymous visitors through `/files` (see [Public objects host](#public-objects-host)); every other method, `OPTIONS` included, answers 405. It may not equal, sit under or sit over the `BASE_URL` host, `COMPAT_GCS_HOST` or the `SITE_HOST_SUFFIX` base; startup fails if it does. Unset ⇒ off |
| `CERBOS_ENDPOINT` | (unset) | Cerbos PDP base URL (http or https); unset ⇒ the built-in policy table decides (see [Authorization](#authorization)). Any other value fails at startup |
| `AUTHORIZATION_SLOW_LOG_MS` | (unset) | Logs each decision on a workspace, or on a project in one, that takes at least this many milliseconds (ADR-016). Decisions for storage compatibility credentials are not logged. The line names no caller, workspace or project. `0` logs every decision; unset ⇒ none. Any value but a whole number fails at startup. On Cloudflare it is a `[vars]` entry in `wrangler.toml`; a wrong value there does not stop the deploy, and API and file requests then answer 500 |
| `REQUEST_LOG` | (unset) | `"true"` writes one JSON line for each request, except those for the web pages: the route's pattern, the class of the status, the time until the response headers, and the number and time of the calls to the database, the object store, the key-value store, the queues and an external directory. For a file, it also has the kind of storage the file came from and the access mode of its asset. The line names no caller, address, asset or file ([ADR-022](./docs/adr/022-request-log.md)). Unset ⇒ none. Any other value fails at startup. On Cloudflare it is a `[vars]` entry in `wrangler.toml`; a wrong value there does not stop the deploy, but API and file requests then answer 500, and scheduled runs and queue messages fail |
| `OBJECT_STORE_*` | (unset) | S3-compatible bucket for uploaded files (see [File storage](#file-storage)); unset ⇒ files stay in memory and are lost on restart |
| `CONTAINER_LAUNCHER` | `none` | What runs archive extraction and the thumbnails of large images: `docker` here, `ecs` or `cloud-run` in the images for those clouds. With `none`, archives are not extracted. See the [self-hosting guide](./docs/self-hosting.md#settings) |
| `SERVE_ALL_ARCHIVES_ON_ARRIVAL` | (unset) | `"true"` to list and serve archives other than zip before their extraction finishes (see [File Delivery](#file-delivery)). On Cloudflare this and the next two are `[vars]` entries in `wrangler.toml` |
| `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` | (unset) | `"true"` to read a file that a finished extraction left out from the original archive |
| `ACCEPT_MORE_ARCHIVE_FORMATS` | (unset) | `"true"` to treat `.7z`, `.tar.xz`, `.txz`, `.tar.zst` and `.tzst` uploads as archives. Otherwise they are single files |
| `BLOB_STORAGE_ENABLED` | (unset) | `"true"` to store uploads by hash, once per workspace (ADR-017 §7). Turn it on only when every instance runs a release that reads this storage: from then on you can only go back to such a release, even after turning it off |
| `INTEGRITY_BACKFILL_ENABLED` | (unset) | Needs `BLOB_STORAGE_ENABLED`. `"true"` to have the cron hash assets and versions stored before hashes were recorded (ADR-017 P4); hashing runs in process on this runtime |
| `INTEGRITY_BACKFILL_BATCH_SIZE` | `2` | How many backfill jobs may be open at once |
| `ORIGINAL_VERSIONS` | `off` | `on` makes the original upload of every asset its version 0, so it can be listed and made active again after an overwrite. The cron adds it to existing assets, with one event for each. `undo` takes it back. Set either only when no older release is serving ([ADR-005](./docs/adr/005-asset-versioning.md#rollout-and-rollback)). On Cloudflare it is a `[vars]` entry in `wrangler.toml` |
| `STORAGE_QUOTA_PROJECT_BYTES` / `STORAGE_QUOTA_WORKSPACE_BYTES` / `STORAGE_QUOTA_ANONYMOUS_BYTES` | (unset) | Most bytes that each project, each workspace, and all anonymous uploads together may hold (see [Storage usage and quotas](#storage-usage-and-quotas)). A whole number of bytes from 1 to 2^53 - 1; unset ⇒ no limit. Any other value fails at startup. On Cloudflare they are `[vars]` entries in `wrangler.toml`; a wrong value there does not stop the deploy, and API and file requests then answer 500 |

Cloudflare drives the cron trigger and the queue consumers for you; on Node the
operator does. One tick (event expiry and webhook upkeep, cleanup, both queue drains, and the
`kv` expiry sweep) runs on demand:

```bash
curl -X POST -H "Authorization: Bearer $INTERNAL_API_SECRET" \
  http://localhost:8788/internal/cron
```

When something runs it regularly, set `CLEANUP_SCHEDULED=true`. Otherwise
`willRetry` is `false` for every failed job.

`npm run check:node` checks the settings without starting the server. The process
makes thumbnails of images up to `THUMBNAIL_MAX_MEGAPIXELS` (default `16`) itself.
Archives, larger images, GIFs, and WebP other than plain lossy need a
`CONTAINER_LAUNCHER`.

#### File storage

By default, files and metadata are in memory and are lost when the process
exits. To keep uploads across restarts, set both `SQLITE_PATH` and an
S3-compatible bucket. The bucket must already exist. The startup log says where
files are kept.

```bash
SQLITE_PATH=./serve.sqlite \
OBJECT_STORE_ENDPOINT=https://s3.eu-west-1.amazonaws.com \
OBJECT_STORE_REGION=eu-west-1 \
OBJECT_STORE_BUCKET=my-serve-files \
OBJECT_STORE_ACCESS_KEY_ID=... \
OBJECT_STORE_SECRET_ACCESS_KEY=... \
  npm run start:node
```

| Variable | Default | Description |
|----------|---------|-------------|
| `OBJECT_STORE_ENDPOINT` | (required) | URL of the store: scheme, host and optional port, without the bucket |
| `OBJECT_STORE_BUCKET` | (required) | Bucket name |
| `OBJECT_STORE_ACCESS_KEY_ID` / `OBJECT_STORE_SECRET_ACCESS_KEY` | (required) | Access key for that bucket |
| `OBJECT_STORE_REGION` | `auto` | Region that requests are signed for. It must match the bucket's region, or a store that checks it refuses every request |
| `OBJECT_STORE_PATH_STYLE` | `true` | `true` puts the bucket in the URL path, `false` in the host name |
| `OBJECT_STORE_PUBLIC_ENDPOINT` | `OBJECT_STORE_ENDPOINT` | URL of the store in presigned upload URLs, when clients reach it under another name than the server does |
| `OBJECT_STORE_ALLOW_HTTP` | `false` | `true` allows an `http://` endpoint on a host other than loopback. Files and presigned URLs then cross the network unencrypted |

Startup fails if any of these is set and a required one is missing, or if an
`OBJECT_STORE_*` name is unknown. It does not contact the store, so a wrong key,
region or bucket name shows up at the first upload.

With a bucket configured, `POST /api/v1/assets/uploads` and
`POST /api/v1/assets/:id/uploads` (a new version) return presigned URLs, and
clients upload straight to the store. Without one, they answer 501.

Prepare the bucket as follows:

- Choose a store that accepts `If-None-Match: *` on a presigned `PUT`. The URL of
  a single upload is signed for it, so a store that refuses the header takes
  only multipart and direct uploads.
- Use a bucket for Serve alone, and keep it private. Serve reads the files itself.
  An object's key is made of the same parts as the file's public URL, so in a
  public bucket a password-protected or restricted file could be read without
  Serve's access check.
- Grant the access key `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and
  `s3:AbortMultipartUpload` on the objects under `assets/*`, `blobs/*` and
  `compat-staging/*`, and `s3:ListBucket` on the bucket. Serve writes nowhere
  else. It uses `compat-staging/*` only for resumable uploads through the
  GCS-compatible API (`COMPAT_GCS_HOST`). The cleanup cron lists `blobs/` even
  while `BLOB_STORAGE_ENABLED` is off. Without `s3:ListBucket`, S3 answers 403
  instead of 404 for a missing file, and Serve reports an error.
- Add a lifecycle rule that aborts incomplete multipart uploads after 2 days or
  more. Serve aborts an upload that a client abandons only under a storage
  quota, and upload URLs
  can be valid for up to 24 hours.
- If the bucket keeps object versions, add a lifecycle rule that removes
  noncurrent versions. Until it does, files that Serve deleted remain in the
  bucket.
- A file that was uploaded with a presigned URL but never completed stays in the
  bucket until the cleanup cron removes it, about a day after the URL expired,
  or an hour after it under a storage quota.
- If browsers use the presigned URLs, add a CORS rule that allows `PUT` from
  your page's origin with the `Content-Type`, `Content-Encoding`,
  `x-amz-checksum-sha256` and `If-None-Match` headers, and exposes `ETag`, which completing a
  multipart upload needs.

## API

### Updating servers and clients

Follow this list when a server or client is from before 31 December 2026. It is called old here. Regenerate clients from [the OpenAPI document](./docs/openapi.json). Test scripts and generated clients against both response formats. Upgrade servers first, then update the CLI and switch clients to the new request format.

- Job details and retry used to return the job directly. Accept that form and `{"job": ...}`. Extraction already used the wrapper.
- An old server gives `lastRun.startedAt` in seconds, a new one in milliseconds. Treat a value below 100000000000 as seconds. `lastRun.endedAt` was already in milliseconds.
- Do not match the text of a job's `error`. An old server returned the stored text, a new one returns a short reason.
- An old server stops at 200 projects or local workspace members without a cursor. An old CLI stops after one page even when the server returns a cursor. Upgrade both and [follow cursors](#public-api-apiv1) in scripts.
- Allow missing fields on projects, assets, versions and jobs. A project without a workspace has no `workspaceId`; it used to be `null`. In a file list, `hash` is present only when it can be an MD5. Treat both a missing `expiresAt` and the old `0` as no expiry. When the server is up to date, [send `null` in PATCH](#public-api-apiv1) to clear a description, metadata or a project asset's expiry.
- Read the anonymous session ID only from the `X-Session-Id` response header. For direct uploads, [percent-encode `X-Filename` once](#upload-a-file-api).
- Before upgrading, check the [event migration instructions](./docs/adr/007-webhooks-and-event-log.md#renaming-asset-events). Replace the old access and active version filters with the [current event names](#cli).

### Public API (`/api/v1`)

Assets, versions, jobs and webhook deliveries accept `limit` from 1 to 100 (default 20). Projects and local workspace members accept 1 to 200 and default to 200. Use decimal digits without leading zeros. Omit `cursor` on the first request. If the response includes a `cursor`, send it as a URL-encoded query parameter with the same filters. Stop when the response has no cursor. Empty or invalid values return `400 invalid_request`.

For requests that take a body other than a file, the limit is 2 MiB (2,097,152 bytes). A larger body returns 413. GET and HEAD ignore the body. The limit counts the bytes that arrive, whatever `Content-Length` says. It holds for the internal API and the event exporter too, and not for the two routes that take a file, `POST /api/v1/assets` and `POST /api/v1/assets/:id`. The largest bodies are metadata, of which D1 stores at most 2,000,000 bytes in one value, and the list of 10,000 upload parts, about 700 KB. JSON that escapes or indents its text counts with the escapes and spaces.

**Asset and version PATCH.** Omit a field to keep its value. Send `null` to clear an asset's `description` or the `userMeta` of an asset or version. An empty description and `{}` for metadata remain values. The response omits cleared fields on the object you changed. Setting `activeVersionId` to `null` selects the latest version.

Each version, including version 0, keeps its own `userMeta` when you clear the asset's copy, so send `{"userMeta":null}` to `PATCH /api/v1/assets/{id}/versions/{versionId}` to clear that version's copy.

For an asset's `expiresAt`, send `null` for never or a positive whole number of Unix milliseconds. Zero and negative numbers return `400 invalid_request`. A past time makes the file eligible for cleanup. A PATCH cannot extend or remove the deadline of an asset without a project. Extraction progress can still extend that deadline.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/health` | Health check |
| `POST` | `/api/v1/assets` | Upload a file (streaming) |
| `GET` | `/api/v1/assets` | List assets (`?limit=20`) |
| `GET` | `/api/v1/assets/:id` | Get asset metadata (includes `currentVersion`, `versionCount`) |
| `PATCH` | `/api/v1/assets/:id` | Update asset (`description`, `userMeta`, `expiresAt`, `activeVersionId`) |
| `POST` | `/api/v1/assets/:id` | Upload new version to existing asset |
| `GET` | `/api/v1/assets/:id/versions` | List versions (newest first, paginated) |
| `GET` | `/api/v1/assets/:id/versions/:vid` | Get version metadata |
| `PATCH` | `/api/v1/assets/:id/versions/:vid` | Update version (`userMeta`) |
| `DELETE` | `/api/v1/assets/:id/versions/:vid` | Delete a specific version |
| `PUT` | `/api/v1/assets/:id/active-version` | Set active version (`{"versionId":"…"}`, or `{"versionId":null}` for latest) |
| `GET` | `/api/v1/assets/:id/files` | List files of the active version (NDJSON stream, `?prefix=` filter). A single file includes `hash` only if its entity tag has 32 hexadecimal digits. It lists its recorded `sha256` and `integrity` when present and omits them if the object's tag differs from its recorded completion tag, unless the file has moved to a shared blob. A readable zip lists on arrival. Without a list, the response is `409` (see [File Delivery](#file-delivery)) |
| `DELETE` | `/api/v1/assets/:id` | Delete asset and all versions |
| `POST` | `/api/v1/assets/uploads` | Create presigned upload session (`sha256` required unless multipart) |
| `POST` | `/api/v1/assets/:id/uploads` | Create presigned upload session for a new version of an asset (`sha256` required unless multipart) |
| `POST` | `/api/v1/assets/uploads/:id/complete` | Complete upload session: answers with the new asset, or with the new version. Completing it again answers with the version, or with the asset as it is now, if the caller may still create and read it. After `400 invalid_parts`, correct the parts and retry. The file may take `size` bytes, or `size + ceil(size / 7) + 1024` for a gzip upload. A larger one answers `422`, and the cleanup cron deletes it |
| `DELETE` | `/api/v1/assets/uploads/:id` | Cancel an upload session that will not be completed. `503` when the object store did not confirm the abort of the parts |
| `POST` | `/api/v1/assets/:id/extract` | Extract the asset's first upload. `400` if it is not an archive. `409` if it was already extracted or deleted, or if the asset or its job changed meanwhile. `429` with `Retry-After` when it was started again three times this hour |
| `POST` | `/api/v1/assets/:id/thumbnails` | Generate the asset's thumbnails again: of the current version, or of the asset when it has no versions. `202` when queued, `501` when this server cannot generate them |
| `POST` | `/api/v1/assets/:id/versions/:versionId/thumbnails` | Generate one version's thumbnails again |
| `POST` | `/api/v1/assets/:id/signed-urls` | Mint a delivery token for a restricted asset (`{ prefix?, versionId?, expiresIn? }`) |
| `GET` | `/api/v1/assets/:id/hosts` | List the asset's site hosts (named subdomains and custom domains) |
| `GET` | `/api/v1/assets/:id/hosts/:hostname` | Get one host, with the DNS still to publish while a custom domain is unverified |
| `POST` | `/api/v1/assets/:id/hosts` | Claim a name or register a custom domain (`{ hostname, kind? }`). A taken name, a custom domain on cooldown or the project limit returns 409, a server without `SITE_HOST_SUFFIX` 501 |
| `POST` | `/api/v1/assets/:id/hosts/:hostname/verify` | Check a custom domain's TXT record and publish it |
| `PATCH` | `/api/v1/assets/:id/hosts/:hostname` | Disable/enable a name and toggle previews (`{ disabled?, previews? }`) |
| `DELETE` | `/api/v1/assets/:id/hosts/:hostname` | Release a host. The project keeps its subdomains (410). Verified custom domains are held for 30 days. Unverified domains are free at once (404) |
| `GET` | `/api/v1/jobs` | List jobs (`?limit=20`) |
| `GET` | `/api/v1/jobs/:id` | Get job status and progress |
| `POST` | `/api/v1/jobs/:id/retry` | Retry a failed job, at most three times an hour together with `/extract`. `409` when it is completed, nothing is left to run, it changed meanwhile or this server does not run its type, `429` with `Retry-After` past the limit |
| `GET` | `/api/v1/me` | Get current user info + every workspace the user belongs to |
| `GET` | `/api/v1/projects` | List projects you created that have no workspace or are in a workspace you still belong to. With `?workspaceId=`, list all projects in that workspace. Service clients must send `workspaceId` or they get an empty list. |
| `POST` | `/api/v1/projects` | Create project |
| `GET` | `/api/v1/projects/:id` | Get project, with its `storageUsage` (`null` while nothing has been counted) |
| `DELETE` | `/api/v1/projects/:id` | Delete project (409 while it still has an asset) |
| `GET` | `/api/v1/projects/:id/hosts` | List active hosts. Use `?released=true` for released names the project still holds, newest first |
| `GET` | `/api/v1/projects/:id/compat/buckets` | List the project's storage compatibility buckets (ADR-019) |
| `POST` | `/api/v1/projects/:id/compat/buckets` | Create a bucket (`{ name, mount?, defaultObjectAccess? }`); names are unique across the server, and `storage`, `upload`, `download` and `batch` are refused (400) because the GCS API's paths start with them. `defaultObjectAccess` is `restricted` unless set to `public` |
| `PATCH` | `/api/v1/projects/:id/compat/buckets/:bucket` | Change `defaultObjectAccess` for objects created after the change; existing objects keep their access. Admin or above |
| `DELETE` | `/api/v1/projects/:id/compat/buckets/:bucket` | Delete an empty bucket and revoke its credentials (409 while it maps a key) |
| `GET` | `/api/v1/projects/:id/compat/credentials` | List credentials, revoked ones included; never the private key |
| `POST` | `/api/v1/projects/:id/compat/credentials` | Issue a key file for one bucket (`{ bucket, role, label? }`, role `viewer` or `editor`); shown once |
| `DELETE` | `/api/v1/projects/:id/compat/credentials/:credentialId` | Revoke a credential. When its workspace is deactivated in an external directory, an operator revokes it with [`npm run keys:revoke`](./docs/external-directory/README.md#deactivating-a-workspace) |
| `POST` | `/api/v1/workspaces` | Create workspace |
| `GET` | `/api/v1/workspaces/:id` | Get workspace, with its `storageUsage` (`null` while nothing has been counted) |
| `DELETE` | `/api/v1/workspaces/:id` | Delete workspace |
| `GET` | `/api/v1/workspaces/:id/members` | List members by joining time, then user ID. An external directory returns all members without a cursor regardless of `limit`, and an empty page for a valid `cursor` |
| `POST` | `/api/v1/workspaces/:id/members` | Add member |
| `PATCH` | `/api/v1/workspaces/:id/members/:userId` | Update member role |
| `DELETE` | `/api/v1/workspaces/:id/members/:userId` | Remove member |
| `GET` | `/api/v1/doc` | OpenAPI 3.1 JSON spec |
| `GET` | `/api/v1/docs` | Scalar interactive API reference |

**Job responses.** Job details, retry, and extraction return `{"job": ...}`. The list returns `{"jobs": [...]}` with a `cursor` when another page is available. All job times, including `lastRun.startedAt`, are Unix milliseconds. Empty fields are omitted. Pending and running jobs omit `error`, `completedAt`, and `lastRun.endedAt`. A failed job can include one short reason in `error`.

To wait for extraction, poll `GET /api/v1/jobs/{id}` with the archive's `jobId` until `job.status` is `completed`, until it is `failed` with `willRetry: false`, or until your deadline passes. Check `failedFiles` for missing entries. `willRetry` is only on failed jobs. `true` means that the server will start the job again by itself, usually within about ten minutes. `false` means that the server does not promise to start it again. The job can still change after `false`: the server or somebody else can start it again, and a late report can complete an extraction. An older server does not send the field, so keep your deadline there. `retryCount` does not tell you whether a failure is final.

The OpenAPI document requires a bearer token for `/me`, projects and workspaces. Assets and jobs also allow anonymous sessions. Without a bearer token, a malformed `X-Session-Id` returns `401 invalid_session` even on routes that require sign-in. Health needs no credentials. File delivery (`/files/{id}/{path}`) has its own access rules.

Sizes, counts and numeric timestamps use `int64` in the document. Asset responses round positive fractional expiry times up to the next millisecond and cap them at 9007199254740991. Asset and version responses omit `originalSize` unless it is a nonnegative safe integer. Stored values and cleanup times stay the same.

Response fields marked with `x-extensible-enum` can gain new values, so clients must accept values they do not recognize. Request enums stay closed. Use `enumComponent()` for a request list and `responseEnum()` for a response list. For example, `Role` lists the roles a client can send and `RoleValue` lists the roles it can expect to receive. Only request schemas use `x-enum-varnames` to prefix Go constants such as `RoleOwner`.

Shared models, request bodies and response envelopes use named `components.schemas` via `component()` in `shared/api.ts` and `shared/openapi.ts`. Repeated parameters are shared `components.parameters`: path IDs (`Id`, `VersionId`, `UserId`), list queries (`Limit`, `Cursor`, `WorkspaceFilter`, `ProjectFilter`) and upload headers (`ProjectIdHeader`, `FilenameHeader`, …). `core/openapi.ts` swaps every inline parameter identical to one of them for a `$ref`, so routes need no wiring; a copy that differs (say, in its description) stays inline and fails the duplicate-parameter test. Error responses work the same way: routes write `jsonError("Asset not found")`, and any response used by more than one operation must be one of the shared `components.responses` in `core/openapi.ts` (`Unauthorized`, `BadRequest`, `AssetNotFound`, …), which it is swapped for. Success bodies use `jsonResponse(description, schema, examples?)`. `core/openapi.ts` also holds the upload header parameters, `schemaRef()` for pointing at a named schema, and the document metadata. When a handler starts reading a header or returning a new status, declare it in that route's `describeRoute`. Request/response examples (single PUT and multipart upload sessions, completion, upload results, the NDJSON file listing, health) live in `core/openapi-examples.ts`, typed against the shared API types. `npm run check` lints the generated document with Redocly's recommended OpenAPI 3.1 rules plus strict example validation (`core/openapi.test.ts`) and fails on any error.

#### REST API errors

An error that Serve answers under `/api/v1` uses `application/problem+json` (RFC 9457). For example, a missing route returns HTTP 404.

```json
{"title":"Not Found","status":404,"code":"route_not_found","detail":"Route not found."}
```

The OpenAPI document lists stable `code` values in `x-error-codes`. The `title` and `detail` may change.
Handle an unfamiliar code by its HTTP status. The `errors` array lists at most 20 validation errors in the order reported.
Each entry has a dot-separated `field` path, a `code`, and a `detail`. A `HEAD` response has no body.

Except for health and documentation, `/api/v1` returns `400 invalid_request` for unknown query parameters (names are case-sensitive) and for `If-Match` or `Idempotency-Key` on writes.

Send JSON with `Content-Type: application/json` or `application/<name>+json`, where `<name>` contains only ASCII letters, digits, dots, hyphens and underscores. Other or missing types on nonempty JSON requests return `415 unsupported_media_type`. PATCH and PUT require a body. A write that takes no body rejects any bytes with `400 invalid_request`.

JSON request bodies under `/api/v1` reject unknown fields, including those inside objects and array items. For example, `{"acess":"restricted"}` returns `400 invalid_request` with `field` set to `acess` and `code` set to `unrecognized_keys`. Each unknown name has its own entry, truncated to 128 characters. Nested fields use paths such as `parts.0.size`. Keys inside `userMeta` are unrestricted. A new member's `userId` can have at most 255 characters.

### Internal API (`/api/internal`)

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/internal/jobs/:id/status` | Container → Worker job status update |
| `GET` | `/api/internal/assets/:id/exists` | Container → Worker asset existence check |
| `POST` | `/api/internal/events/erasures` | Operator request to erase a person (`{"userId"}`) or a project (`{"projectId"}`) from the event log |

The first two endpoints require `Authorization: Bearer $INTERNAL_API_SECRET` — set it via `wrangler secret put INTERNAL_API_SECRET` in production, with at least 32 random characters. A container sends a signed grant for its own job instead. Without the secret, or with a shorter one, Serve starts no extraction containers. Without it, the Worker also rejects those requests.

**After upgrading from a version whose containers got the secret itself.** Older containers held `INTERNAL_API_SECRET` while they read uploaded archives. Containers now get a grant that is signed with it. Replace the secret once:

1. Check that the current secret has at least 32 characters.
2. Deploy the new version.
3. Wait until the containers that started before the deploy have ended.
4. Set a new secret with `wrangler secret put INTERNAL_API_SECRET`, and give it to everything else that calls these endpoints.

Do step 4 while no extraction runs. A running container cannot report with a grant from the old secret, and its job then starts again.

The erasure endpoint takes `Authorization: Bearer $EVENT_ERASURE_SECRET` and no other credential. Set it to a value of its own, 32 characters or more, via `wrangler secret put EVENT_ERASURE_SECRET`. Until then it answers 503. See [ADR-007](./docs/adr/007-webhooks-and-event-log.md), section 3.

### GCS compatibility API (ADR-019)

With `COMPAT_GCS_HOST` set, Serve answers part of the Google Cloud Storage JSON and XML APIs on that host, over the assets of the project a bucket belongs to. An application points the Go client at it with `option.WithEndpoint("https://<host>/storage/v1/")` and a key file a project admin issues through `POST /api/v1/projects/{id}/compat/credentials`. The host is recognised before site hosts, and no other route answers on it.

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/token` | OAuth jwt-bearer grant: an RS256 assertion signed with the key file, `aud` the key file's `token_uri`, at most one hour long, with a `scope` claim naming a storage scope (`invalid_scope` otherwise). Answers an access token valid for one hour. A form over 64 KiB answers 413 |
| `POST` | `/upload/storage/v1/b/{bucket}/o?uploadType=multipart` | Write an object from a `multipart/related` body (JSON metadata, then the bytes), buffered up to 32 MiB (413 above). A new key becomes a new asset; an existing key gets a new version of its asset, which becomes the live version even if the REST API pinned an older one. A declared `crc32c` or `md5Hash` that does not match the bytes answers 400 |
| `POST` | `/upload/storage/v1/b/{bucket}/o?uploadType=media&name={key}` | Write an object from the raw body. `Content-Length` is required (411 without it), and a body longer or shorter than it answers 400 with nothing stored |
| `POST` | `/upload/storage/v1/b/{bucket}/o?uploadType=resumable&name={key}` | Begin a resumable upload, the path the Go client takes for objects of 16 MiB and more. The body is the object's JSON metadata. Answers 200 with a `Location` that carries `upload_id`; the session lasts 7 days |
| `POST` or `PUT` | the `Location` URL | Send one chunk with `Content-Range: bytes a-b/*`, or the last one with `bytes a-b/total` (`bytes */total` with no body when the size is a multiple of the chunk size). Each chunk is staged under its own key in `compat-staging/{upload_id}/` and the hashes advance with it. Every chunk but the last holds at least 256 KiB, and an upload holds at most 900 chunks; another chunk answers 400. On Cloudflare one chunk holds at most 2 GiB and an upload 4.995 GiB, on Node an upload holds 5 TiB: a chunk or a declared total above that answers 413 before it is read. A chunk that does not start where the upload ends answers 400; a chunk already received is acknowledged again. The first total a chunk declares is kept, and a chunk that declares another answers 400. An incomplete upload answers 308 with `Range: bytes=0-N`, or 200 with `X-Http-Status-Code-Override: 308` when the request sends `X-GUploader-No-308: yes`. The last chunk checks `X-Goog-Hash` (400 with nothing stored on a mismatch), then writes the object the same way as `multipart` and answers its metadata. A precondition that fails at that write ends the session: it and every later request on it answer 412, and the staged chunks are dropped. `Content-Range: bytes */*` with no body asks for the status. Only the credential that began the session may continue it (404 for any other) |
| `DELETE` | the `Location` URL | Cancel the upload: answers 499, drops the staged chunks, and the session then answers 404 |
| `GET` | `/storage/v1/b/{bucket}/o/{key}` | Object metadata. `generation` comes from the bucket's high mark, so it is unique in the bucket, deleted keys included, and a newer live version always has a higher one. A version uploaded through the REST API gets the next generation when the layer first reads it, and a REST pin to an older version answers that version's generation; `md5Hash` and `crc32c` appear only when Serve hashed the stored bytes on write. A missing key answers 404, which the client reads as `ErrObjectNotExist` |
| `GET`, `HEAD` | `/{bucket}/{key}`, `/storage/v1/b/{bucket}/o/{key}?alt=media`, `/download/storage/v1/b/{bucket}/o/{key}` | Read an object through `/files` delivery: `ETag` and `If-None-Match` (304), one `Range` (206, or 416 past the end), and a gzip-stored object sent whole, as stored to a client that accepts gzip and decompressed otherwise, whatever the `Range`, as GCS does. Another stored encoding is sent as stored with its `Content-Encoding`. The `ETag` is the one `PUT` answers. A credential with `read_asset` reads password and restricted assets too. Answers `x-goog-generation`, `x-goog-metageneration`, `x-goog-stored-content-length` and `x-goog-stored-content-encoding`, and `x-goog-hash` only on a 200 sent in the stored encoding. `Cache-Control` is `private`. A `generation` other than the live one, or a missing key, answers 404 |
| `GET` | `/storage/v1/b/{bucket}/o` | List objects with `prefix`, `delimiter=/`, `startOffset`, `endOffset`, `maxResults` (decimal digits only) and `pageToken`. A page holds at most 200 items. `matchGlob`, `versions=true` and any other delimiter answer 501 |
| `DELETE` | `/storage/v1/b/{bucket}/o/{key}` | Delete the whole asset while the checked version is live. A conditional delete of a file extracted from an archive answers 501. Without conditions, a missing key answers 204 |
| `PUT`, `POST` | `/storage/v1/b/{bucket}/o/{key}/acl/allUsers`, `/storage/v1/b/{bucket}/o/{key}/acl` | Grant `allUsers` `READER`, as `ACL().Set(ctx, storage.AllUsers, storage.RoleReader)` sends it: the asset becomes `public` (ADR-014), so `/files` and the objects host serve it anonymously. Needs `update_asset` (an `editor` credential; a `viewer` gets 403). Answers the `storage#objectAccessControl` entry. A repeat changes nothing. A password asset answers 409 and keeps its password |
| `DELETE` | `/storage/v1/b/{bucket}/o/{key}/acl/allUsers` | Revoke the `allUsers` grant: a `public` asset becomes `restricted`, and the objects host answers its missing-key 404 again. Answers 204, also when no grant was there, and leaves a password asset as it is. Needs `update_asset` |
| `PATCH` | `/storage/v1/b/{bucket}/o/{key}/acl/allUsers` | Update an existing `allUsers` `READER` entry, which changes nothing. A `restricted` or password asset has no entry and answers 404 |
| `GET` | `/storage/v1/b/{bucket}/o/{key}/acl`, `/storage/v1/b/{bucket}/o/{key}/acl/allUsers` | List the object's ACL, or read the `allUsers` entry: one `allUsers` `READER` entry exactly when the asset is `public`, and none (404 for the entry) when it is `restricted` or password protected. Needs `read_asset` |
| `PUT` | `/{bucket}/{key}` | XML API write from the raw body, with a bearer or a V4 signed URL. `Content-Length` is required (411 without it). `Content-Type` and `Content-Encoding` become the object's, and each `x-goog-meta-{name}` header its metadata entry `{name}`. A body whose MD5 differs from `Content-MD5` answers 400 `BadDigest` and writes nothing. A body outside `x-goog-content-length-range: {min},{max}` answers 400 `EntityTooSmall` or `EntityTooLarge`. `x-goog-if-generation-match` is a precondition (412), checked again when the bytes have arrived, and the other `x-goog-if-*` preconditions answer 501. Answers 200 with `ETag`, `x-goog-generation` and `x-goog-hash` |

Object reads, metadata updates and deletes accept `generation` (404 unless live), `ifGenerationMatch` (412 on mismatch) and `ifGenerationNotMatch` (304 on a matching read, 412 on a matching update or delete). XML reads also accept `x-goog-if-generation-match`. A missing object answers 404 on a conditional request. Empty, repeated or malformed generation values answer 400. Metageneration conditions and the XML `x-goog-if-generation-not-match` header answer 501.

Object ACLs carry only what an ADR-014 access mode can enforce. Every ACL call checks the credential, the bucket and the key before it looks at the entity, the query or the body, so a `viewer` gets 403 on a write and a credential of another bucket the unknown-bucket 404, whatever it sent. A write applies only while the asset still has the mode it was decided on: one that meets a concurrent access change, such as a password set over the REST API, answers 503 and changes nothing; the application retries it, because the Go client does not. Any entity other than `allUsers` (`user-*`, `group-*`, `domain-*`, `project-*`, `allAuthenticatedUsers`), and `allUsers` with `OWNER` or `WRITER`, answers 501 on every ACL route and changes nothing. So do `generation` and the `ifGeneration*` and `ifMetageneration*` preconditions whenever they appear, empty or repeated values included, because Serve keeps one access mode per asset and no ACL per generation. A body whose `entity` or `bucket` differs from the path, or whose `role` is not a GCS role, answers 400. A V4 signed URL never authorizes an ACL call: it answers 501, so an ACL call needs a bearer. An ACL call on a key that resolves to no object, a folder mount and a key inside it included, answers 404. Objects listings and `objects.get` carry no `acl` field. On the XML API, a `GET` or `PUT` with `?acl`, `?uploadId`, `?upload_id`, `?compose`, `?retention`, `?legalHold` or `?encryption` answers 501 `NotImplemented` and writes nothing. So does a `PUT` with `x-goog-copy-source` or `x-amz-copy-source`, because copies are not implemented there. Resumable uploads go through `/upload/storage/v1` as above, never an XML `upload_id`.

Every call except `/token` takes `Authorization: Bearer` with that access token or with a self-signed RS256 JWT whose `kid` is the credential id. The credential is read on every request, so revoking it stops its tokens at once. A token scoped `devstorage.read_only` or `cloud-platform.read-only` acts as `viewer` whatever the credential's role, so it can read but not write, delete or touch a resumable upload's chunks. A bucket that does not exist or lies outside the credential's grant answers 404, a call above the credential's role 403, and every operation not built yet 501 in the GCS error shape. Two writers on one new key cannot both create an asset, and an overwrite or delete of a key holds that key until it finishes. The second writer, or a delete that meets a write in progress, gets a retryable 503. One request at a time writes a resumable upload's object; a retry that meets that write answers 503, and takes it over only once it has stopped for 10 minutes. A retry after a crash finishes the one write, or answers what it wrote, and never writes the object again after a delete. The scheduled cleanup drops expired upload sessions with their staged chunks, and claims and leases left by a writer that stopped. The access token is signed with `SIGNING_SECRET`; without one of at least 32 characters `/token` answers 503.

**Visibility.** A new object is `restricted` (ADR-014) unless its write asks for public access or its bucket's `defaultObjectAccess` is `public`. `predefinedAcl=publicRead`, an `allUsers` `READER` entry in the object's `acl`, or `x-goog-acl: public-read` makes it `public`; `private`, `projectPrivate`, `bucketOwnerRead` and `bucketOwnerFullControl` (and their `x-goog-acl` forms) keep it `restricted` on either kind of bucket. An empty `acl` grants no reader, so it keeps the object `restricted`. Any other ACL value or entity, a `predefinedAcl` given twice, or an ACL in a place or spelling the request does not read answers 400 with nothing stored: an XML `PUT` reads only the `x-goog-acl` header, the request that starts a JSON upload reads only the `predefinedAcl` query parameter and the `acl` of its body, and a chunk of a resumable upload reads none. On a V4 signed JSON upload, an `acl` in the body answers 400, because the signature does not cover the body; sign `predefinedAcl` instead. For the same reason a `name` only in the body answers 400; sign `name`. The access is set when the object is created, so changing the bucket's default never changes an existing object. A new version keeps its object's access; an ACL that contradicts it answers 400. A restricted object stays readable through this API to its credential, on `/files` to project members, and on `/files` and the public objects host to delivery-token holders. A Re:Earth CMS with `REEARTH_CMS_ASSET_PUBLIC=true`, its default, sends no ACL and needs a `public` bucket. The default and its PATCH route ship in one deploy, so an existing bucket reads as `restricted` from the first request after it. PATCH such a bucket to `public` right after that deploy; an object written in between stays `restricted` until an object ACL or the REST API changes it. A CMS with `REEARTH_CMS_ASSET_PUBLIC=false` publishes through the object ACL routes (`ACL().Set` and `ACL().Delete`) in the ACL rows above, so it needs a `restricted` bucket.

A V4 signed URL (`X-Goog-Algorithm=GOOG4-RSA-SHA256`) authorizes one request in place of the bearer, as the Go client's `bucket.SignedURL` writes it. Serve checks the signature with the signing credential's stored public key, so it covers the method, the path, every query parameter and each signed header, and a URL signed for a `PUT` of one key does nothing else (403 `SignatureDoesNotMatch`). The client signs the endpoint's hostname without its port, so Serve verifies against the `COMPAT_GCS_HOST` hostname, never the `Host` it received. A URL past `X-Goog-Date` plus `X-Goog-Expires` (at most 7 days) answers 400 `ExpiredToken`, and the URL of a revoked or unknown credential the 403 `SignatureDoesNotMatch` of a wrong signature. A URL with an impossible `X-Goog-Date` or more than 64 query parameters answers 400. The `PUT` applies the signed headers as it applies a bearer request's headers, so a URL signed for a `Content-MD5`, a length range or `x-goog-if-generation-match: 0` takes only that body or that first write. A signed `x-goog-acl` sets the object's access as on a bearer write, and an unsigned one on a signed URL answers 400, so the holder of an upload URL cannot make the object public. A URL that signs any other `x-goog-*` header answers 501 `NotImplemented`. When an application rewrites a signed URL onto another base path before handing it to a browser, set `COMPAT_SIGNED_PATH_PREFIX` to that path. Serve checks the signature against the path as received, then against the path with the prefix removed, and writes the object the verified path names. The signature covers the path, so a bucket named like the prefix's first segment keeps working, and no URL reaches the object of the other reading. The rewritten host must still reach `COMPAT_GCS_HOST`. Only path-style URLs work: a virtual-hosted-style URL on `{bucket}.{COMPAT_GCS_HOST}` answers 501 `NotImplemented`. Both runtimes resolve `.` and `..` path segments before Serve reads the path, so a URL for a key with such a segment verifies only when its slashes are sent as `%2F`. A browser `PUT` from an origin listed in `CREDENTIALED_ORIGINS` gets a CORS preflight answer and a readable response; other origins get no CORS headers.

### Public objects host

With `COMPAT_OBJECTS_HOST` set, `https://{bucket}.<host>/{key}` and `https://<host>/{bucket}/{key}` serve the object a key names, read only and with no credential (ADR-019 §6). An application whose public URL is `publicBase + key` moves by pointing `publicBase` here. An application makes an object readable here with an `allUsers` `READER` ACL through the GCS API, and unreadable again by deleting that ACL (see the ACL rows above). The key resolves to its asset, and the read then takes the asset's `/files` path: ETag, `Range`, the cache policy and the ADR-014 access modes apply, and HTML, SVG, XHTML, XML and JavaScript download as attachments with `Content-Security-Policy: sandbox` as on the apex, since every bucket shares the host. A password asset takes `Authorization: Basic` sent with the request, and a restricted one a delivery token as `serve_token` or `X-Serve-Token`. An OIDC bearer is not a proof here. Keys are names, not capabilities, so a read without a valid proof answers the same `no-store` 404 as a missing key, with no challenge. A storage outage answers 5xx. A new object answers 404 here until its write, its bucket's `defaultObjectAccess`, an object ACL or the REST API makes it public (see **Visibility** above). On a deployment that ran the GCS API before that default existed, finish ADR-019's rollout step for assets with no stored access mode before setting this host. Every other query parameter is ignored. An archive is served as its own file, so its `_headers`, `_redirects`, entries and SPA fallback do not apply. Only exact keys resolve; a folder mount answers 404 until folder mounts are built. An unknown bucket and an unknown key answer the same `no-store` 404. Every method but `GET` and `HEAD` answers 405 with `Allow: GET, HEAD`, CORS preflights (`OPTIONS`) included. A browser read that needs no preflight still works, a single simple `Range` included, and a delivery token travels in the query. No API, `/files` or `/token` route answers on it.

### File Delivery

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/files/:id/:filename` | Download file (CORS `*`, Range support) |
| `GET` | `/files/:id/:filename/*` | Download extracted archive file |
| `GET` | `/files/:id` / `/files/:id/` | Single-file asset: the file. Archive asset: its `index.html` |
| `GET` | `/files/:id/dir/` | `dir/index.html` from an archive (`/files/:id/dir` redirects here with 301) |
| `HEAD` | any of the above | Headers only |
| `GET` | `/files/:id/_thumbs/:size.webp` | Thumbnail of a single file (`xs`/`sm`/`md`/`lg`). An archive serves its own entry at this path. |
| `GET` | `/files/:id/:filename?thumb=:size` | Same thumbnail for a single file. On an archive, `thumb` is an ordinary query parameter. |
| `POST` | `/files/:id/_serve/auth` | Password form of a protected asset (`/_serve/auth` on a site host) — sets the cookie and redirects back |

When a response carries an upload's own stored bytes (the single file, or an archive fetched by its filename; whole, ranged, or gzip passed through) and the upload is `integrity: "verified"` and was not replaced since, it sends `X-Content-SHA256: <hex>`, listed in `Access-Control-Expose-Headers`. Extracted entries, decompressed bodies, thumbnails and `404.html` pages carry none, nor do assets uploaded before ADR-017.

File delivery never reads or mints an anonymous session. `/files` responses carry no `X-Session-Id`, and the request's `X-Session-Id` header is ignored.

Assets support **versioning** — uploading to an existing asset (`POST /api/v1/assets/:id`, or a presigned session from `POST /api/v1/assets/:id/uploads`) creates a new version while keeping the asset ID and URL stable. Each asset can have an explicit active version; if unset, the latest version is served. File URLs (`/files/:id/:filename`) resolve the active/latest version automatically. Version IDs can also be used directly in file URLs. Demo mode assets (no project) auto-expire after 1 hour. Project assets are permanent. See [ADR-005](./docs/adr/005-asset-versioning.md).

**File lists.** `GET /api/v1/assets/:id/files` lists the active version. For an older version served from two extraction folders, Serve lists the older manifest only while the version folder holds no files. Once it holds a file, even a filtered list returns `409` until delivery switches to a single folder. A readable list returns `200` with an empty body for an empty archive or a prefix with no matches. If no list is available, Serve returns `409` with `files_not_ready` while extraction is pending or running, or `files_not_readable` if extraction finished, failed or was skipped. An automatic or manual retry can return the code to `files_not_ready`. If the reader refuses an indexed archive other than zip, Serve returns `409` even with a manifest because the index may recover. An unrecovered storage error before streaming returns `500`. Discard interrupted lists. `file ls`, `file cp -r` and `file sync` exit with code 1 on either error or an interrupted list. No local files change, even with `--delete`.

**Listing a zip on arrival.** After extraction, the list comes from the manifest. When available, `hash` gives the MD5 of the uncompressed entry and `sha256` describes the stored bytes. With `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` on (off by default), entries that extraction left out follow the manifest if the original can be listed. If the reader refuses the zip, Serve lists the manifest alone. Before extraction finishes, even if the manifest already exists, Serve reads the zip's central directory in place and lists every file entry with its uncompressed size and a `crc32:<8 hex>` hash, the CRC-32 the zip records. The listing and the extractor name entries by one rule, so every listed path is the path the extracted file is served at: separators normalized, a lone root folder named after the archive stripped, paths that escape the root dropped, and the last of duplicate names kept. A zip that the extractor refuses because of a cap still lists, and its files are served in place, unless its central directory is over 128 MiB. Names without the UTF-8 flag are read as UTF-8 when they are valid UTF-8, then from the Info-ZIP Unicode Path field, then as Shift_JIS when every remaining name of the archive is valid Shift_JIS, and as CP437 otherwise. A name counts as Shift_JIS only when it avoids the bytes that decoders read differently (0x80, the user-defined area, and 0x1A, 0x1C and 0x7F). The shared fixtures in `scripts/fixtures/zip/data/` hold both sides to the same answers. The end record is found the way Go's `archive/zip` finds it, and a zip whose entry count disagrees with its central directory cannot be listed in place. Without a container index (below), a cold listing reads the last MiB of the zip, plus the central directory when it lies before that. The parsed directory stays in memory per isolate. For 24 hours after a signed upload starts, a list compares the original’s current tag from `HEAD` with the cached directory’s tag if the upload recorded a completion tag. A mismatch triggers a fresh read. Shared blobs need no such check. With an index, a repeat listing reads again the parts that no longer fit in memory. When the parsed entries would take more than 32 MiB, Serve keeps only where each entry's record is: a lookup then costs one small read, and a listing reads the directory once and gives the entries in roughly the directory's order. When very many names in it repeat, a listing can take more reads. A zip that could take more than four still serves entries but cannot list them in place. After extraction, listing such a zip with `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` on returns `409 files_not_readable` even for a prefix with no matches. The order of a listing is not part of the API. Serve cannot list a zip in place if its central directory exceeds 128 MiB, the file is truncated or the bytes are not a zip. `reearth-serve file sync` compares a `crc32:` hash together with the size, by computing CRC-32 locally. `file sync` and `file cp -r` skip an entry that `/files` cannot serve yet (404) or cannot decode (501), report how many, and finish with the rest. See [ADR-018](./docs/adr/018-servable-on-arrival.md).

**Static site hosting.** Zip a built frontend (the `dist/` folder of a Vite/Next/Astro export; a single root folder is stripped automatically), upload it, and `/files/:id/` serves its `index.html`. Nested `index.html` files resolve on trailing-slash URLs, and a directory URL without the slash redirects to it so relative links keep working. The extractor assigns `Content-Type` for web payloads (HTML, JS/MJS, CSS, WASM, SVG, fonts, source maps, web manifests, media). A site renders only on a site host (below). On the apex `/files/:id/…` form, which every asset shares one origin with, a file is `inline` only when its type is one a browser shows without running script (images, `text/plain`, `text/csv`, JSON and GeoJSON, glTF, vector tiles, `application/octet-stream`, MP4/WebM, MP3/Ogg). HTML, SVG, XML, JavaScript, PDF and every other type download as an `attachment` with `Content-Security-Policy: sandbox`. Every `/files` response sends `X-Content-Type-Options: nosniff`. See [ADR-013](./docs/adr/013-static-site-hosting.md).

**Serving a zip on arrival.** `GET /files/:id/<path>` serves a zip entry the moment the upload completes, read in place from the original. An archive whose extraction finished serves its extracted objects exactly as before. It reads the original for an entry they lack only when `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` is on; off, which is the default, that entry answers `404`. A zip that is pending, failed, left `ready` by a failed extraction or uploaded with extraction skipped is read only in place, and only its own entries and control files answer: nothing stored for an earlier upload of the asset stands in. A stored entry is sent as is, and a `Range` on it costs one bounded read of the original. A deflate entry is sent as one gzip member (a 10-byte header, the entry's raw deflate bytes and an 8-byte trailer from the CRC-32 and size the zip records) to a client that accepts gzip and sent no `Range`, and decoded on the fly otherwise, by the same rules as a gzip-stored file. The ETag is derived from the original's ETag and the entry's CRC-32. A directory's `index.html`, the slash redirect, `404.html` and the SPA fallback come from the cached central directory, and `_headers` and `_redirects` come from upload finalisation (below). An encrypted entry or one compressed with a method other than store and deflate answers `501`. An entry whose bytes do not fit its central directory record answers `502` before any body: a contradicting local header, a stored entry whose compressed size differs from its size, a non-empty deflate entry with no compressed bytes, a deflate entry that takes up more than twice its size plus 1 MiB, or data that would run past the start of the central directory. So does an entry of an archive that keeps changing while it is read. A `Range` the entry cannot satisfy answers `416` with `Content-Range: bytes */<size>` and reads nothing. Once the directory is cached, an entry costs one storage read; a cold request adds one read of the zip's last MiB, plus one of the central directory when it lies before that. Without a usable index, a central directory over 8 MiB, and up to the limit of 128 MiB, is read twice. If the original was replaced since its directory was cached, the request reads the directory again once. See [ADR-018](./docs/adr/018-servable-on-arrival.md).

**Upload finalisation.** Every zip upload, whether a single `PUT`, a presigned or multipart upload, or a new version, does two things after the original is stored and before its row is written. First, it records the zip's central directory in the row's `container` field, on the version for a version upload and on the asset otherwise. When the central directory fits the 1 MiB tail read, `container` says `skipped: "small"`, because a cold request already reads the whole directory in one read. When it has at most 100,000 entries and 20 MiB, Serve writes a container index (a sorted entry table) at `<root>/_archive/container.v1`, or beside the blob when the zip is stored by hash, where assets that share the blob can share it. The row records its key, so a cold request on a large zip reads a few small slices of the index instead of the whole directory. Above that, or when the entry table would take more than 32 MiB or the index's list of pages more than 16 MiB, `container` says `skipped: "too-large"`, and requests read the directory as before. A central directory over 128 MiB records no `container`. `container` also records the directory's `offset` and `size` and the stripped root folder (`rootPrefix`). Readers take the index key from the row and never derive it. The API does not show the key: `container.index` names the format of the index, `container.v1`. A cold request trusts the index only when a HEAD of the original, sent beside the first index read, reports the size and ETag the index was built for, so an original replaced at the same key is never answered from its old index. A missing, stale, truncated, unreadable or malformed index, or one whose claimed lengths exceed the index object, falls back to the central directory, so correctness never depends on it. Second, it parses `_headers` and `_redirects` in place into the row's `hosting`, so a site's rules apply from its first request. A failure in either step is logged and the upload still succeeds. When the first step fails, the row has no `container`, and without stored rules the original is read for them on each request, as before. When only the second fails, the site has no rules until extraction parses them. Rows written before finalisation behave as they did. `node scripts/perf/archive-finalise.mjs` measures the added upload latency and the cold first-entry reads. See [ADR-018](./docs/adr/018-servable-on-arrival.md).

**Archives other than zip.** By default, a tar, tar.gz or tar.bz2 waits for extraction to produce a file list, and an entry answers `404` unless the extraction has already stored it. Three settings change what Serve does with archives. All are off unless their value is exactly `true`:

- **`SERVE_ALL_ARCHIVES_ON_ARRIVAL`** lists and serves an archive of any accepted format from the original, or from a repacked copy, until its extraction finishes. A small tar or tar.gz can be read at once. Any other archive can be read when the extraction job has written its index, which it does before it extracts the first file. A tar.bz2, tar.xz, tar.zst or 7z, and a few kinds of tar and tar.gz, are first repacked into a second copy, which is kept as long as the original.
- **`SERVE_MISSED_ENTRIES_FROM_ORIGINAL`** checks the original for entries missing from the manifest after extraction. A path that does not exist then costs a lookup in the original.
- **`ACCEPT_MORE_ARCHIVE_FORMATS`** extracts 7z, tar.xz and tar.zst uploads.

With either of the first two on, Serve starts the extractor with `ARCHIVE_INDEX=true`, and the extractor reads an archive that is not a zip once or twice more to write the index. An archive stored before that has no index. Entries read from the original pass the same access checks as extracted files. ADR-018 lists [the costs](./docs/adr/018-servable-on-arrival.md#settings) and the archives that [cannot be read this way](./docs/adr/018-servable-on-arrival.md#2-archive-containers-zip-now-every-format-by-design-speed-in-three-levels).

**Files that could not be stored.** An extraction can finish without some files. Its job is then `completed`, `failedFiles` says how many files are missing, and `error` summarizes the count. When a run reaches the end of the archive and every file failed, the job shows `failed` with `No file could be extracted`. If retries remain, the cron starts another run. Once the job exhausts its five retries, the API reports `Max retries (5) exceeded`. An empty archive completes with zero files.

**When the object store refuses uploads.** After 20 refused uploads with none stored in between, or when the last uploads of a run are refused, the run stops and the job shows `failed`. While the job has retries left, the cron starts the next run, which continues from there. These stops, and those after 10,000 retries in one run, happen at most three times for a job. After that, refused files count as missing. See [ADR-010](./docs/adr/010-large-archive-extraction-hardening.md).

**Failure classes.** Only failed jobs report a `failureClass`. It describes the impact (ADR-018 §6). `missing-feature` means a feature is absent until the job succeeds. `slower-reads` means the asset still serves and reads cost more. Integrity verification uses `rejected-version` because a hash mismatch deletes the upload. Extracting a zip is `slower-reads`, so a zip whose extraction fails for good stays `ready` as long as its central directory can be read. One that cannot is `failed`, with `missing-feature`. Its job is `failed`, and its entries are read in place from the original. Restart its extraction with `POST /api/v1/jobs/:id/retry` (`reearth-serve job retry <id>`) or `POST /api/v1/assets/:id/extract`. The extract route refuses only an archive whose extraction completed. Extracting an archive of another format is `missing-feature`, because Serve does not read it in place by default, so a final failure marks the asset or version `failed`. With `SERVE_ALL_ARCHIVES_ON_ARRIVAL` on, a failure of one that can be read in place is recorded as `slower-reads`, as for a zip. A job created before this field existed gets its class on its next status write. `reearth-serve job show` prints it as `Failure class:`. See [ADR-018](./docs/adr/018-servable-on-arrival.md).


**Zipping is optional.** `reearth-serve upload ./dist` packs the directory itself and uploads `dist.zip`, so there is no manual zip step. The archive is **stored, not deflated** — the extractor transmuxes deflate into gzip on the way into storage anyway, so compressing locally would spend CPU on bytes the server immediately undoes. `.DS_Store`, `Thumbs.db`, `.git/` and `node_modules/` are left out at any depth, symbolic links are skipped with a warning rather than followed (a link out of the tree would publish something the user did not mean to), paths keep forward slashes, and the output is byte-for-byte reproducible for the same input. Directories over 4 GiB or 65 535 files need ZIP64 and are refused with a message saying to zip them by hand; sites are not that. See [ADR-013 C2](./docs/adr/013-static-site-hosting.md).

**SPA fallback and `404.html`.** A single-page app routes on the client, so `/about` only exists once its JavaScript has loaded — reloading that URL asks the server for a file that is not in the archive. Turn the fallback on and the miss is answered with the archive's root `index.html` at status `200` instead:

```bash
reearth-serve asset update <assetId> --spa on    # …--spa off to turn it back off
```

It is **opt-in**, because the default has to stay right for the other use case: a 3D Tiles viewer asking for a tile that is not there must see a `404`, not an HTML body. For the same reason the fallback is withheld from any path whose last segment looks like a file (`\.[a-z0-9]{1,8}$` — `.js`, `.json`, `.png`, `.b3dm`): a `200` HTML body in place of a missing chunk breaks a bundler's dynamic import far more confusingly than a `404` does, and client-side routes are extensionless anyway. Real directories still redirect to their slash form first, so nothing that exists is shadowed by the app shell.

Independently of the flag, if the archive has a root **`404.html`** it is served — with status `404`, `Cache-Control: no-store` and no `ETag` — for any miss the SPA fallback did not take. The status stays `404`, so an error page cannot mislead a loader the way a `200` can. Site (archive) assets in a project only; the flag is a property of the asset, so it applies on every URL form (`/files/:id/…`, ID and named hosts, previews). See [ADR-013 C1](./docs/adr/013-static-site-hosting.md).

**Headers and redirects.** Two Netlify-style control files at the root of the archive configure the site. For a zip they are parsed once at upload finalisation, and for every archive again when extraction finishes, and stored on the version, so a redeploy replaces them and nothing is parsed per request. Only a zip whose row has neither `container` nor stored rules, such as one uploaded before finalisation existed, has them read from the original on each request until it is extracted. Neither file is ever served: `/_headers` and `/_redirects` answer `404` like any other miss.

`_headers` attaches response headers to paths. A line starting with `/` opens a block; indented `Name: value` lines belong to it; `#` comments and blank lines are ignored. Patterns are an exact path, a trailing `/*` prefix wildcard, or `:placeholder` segments that match one segment each. Later rules override earlier ones for the same header.

```
/*
  X-Frame-Options: DENY
  Referrer-Policy: no-referrer
/admin/*
  Content-Security-Policy: default-src 'self'
```

`_redirects` is `from to [status]`, one rule per line, first match wins. The status is `301`, `302`, `307`, `308` or `200`; `200` is a **rewrite** — the other file's bytes are served at the requested URL, which is how a single-page app is routed (`/* /index.html 200` does nearly the same job as `--spa on`, but also answers for a missing `.js` or tile, and the two can coexist). A trailing `!` makes a rule **forced**: without it the rule only fires when `from` is not a real file, so a catch-all rewrite never shadows the site's own assets. `:splat` in the target stands for whatever a trailing `*` matched, and `:name` for a `:name` segment.

```
/old-page   /new-page       301
/blog/*     /news/:splat    301!
/*          /index.html     200
```

Two things a rule may not do. It may not **redirect off the site**: targets must be paths inside the same archive (no `https://…`, no `//host`), because a site is served from a hostname Serve gave it and bouncing visitors elsewhere from that name is a phishing primitive. And it may not set a header delivery owns (`Cache-Control`, `ETag`, `Last-Modified`, `Vary`, `Content-Type`, `Content-Length`/`-Encoding`/`-Range`, `Accept-Ranges`, `Set-Cookie`, `WWW-Authenticate`, `Content-Disposition`, `X-Content-Type-Options`, `X-Content-SHA256`, `Refresh`, `Clear-Site-Data`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `Upgrade`, `Trailer`, `Location`, `Content-Location`, `Strict-Transport-Security`, `Alt-Svc`, `NEL`, `Report-To`, `Reporting-Endpoints`, `Service-Worker-Allowed`, `Accept-CH`, `Critical-CH`, `Expires`, `Pragma`, any `*-Cache-Control`, `Surrogate-Control`, `Cache-Tag`, `X-Accel-*` and the like, or any `Access-Control-*`), since those are decided per request by the cache policy, the ETag machinery, the inline allowlist and the asset's access mode, or their effect outlives the response. `X-Robots-Tag` *is* allowed, though a preview host still forces `noindex`. Which of the other headers apply depends on the host. The apex is shared by every asset, so a rule can set only these seven on `/files/…`: `X-Robots-Tag`, `X-Frame-Options`, `Permissions-Policy`, `Content-Language`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Embedder-Policy` and `Cross-Origin-Resource-Policy`. A site host applies those and every other name that is not refused, `Content-Security-Policy`, `Referrer-Policy` and `Link` among them.

Limits: 64 KB per file, 100 header rules with at most 20 headers each, 2 KB per header value, 500 redirect rules, 2,048 characters per redirect target, and 256 KB of parsed rules in total. Exceeding a size or count limit ignores that whole file (a half-applied rule set is worse than none), and exceeding the total drops the rules of both files. A single malformed or refused line, an over-long target included, only costs that line, except that a malformed path line in `_headers` costs its whole block. Either way the reason is recorded and shown by `reearth-serve asset version show <assetId> <versionId>` and in `GET /api/v1/assets/:id/versions/:versionId`, or for a first upload, which has no version, in `hosting` of `GET /api/v1/assets/:id` — a rule that was refused is invisible on the site itself, so that is where to look for it. See [ADR-013 C3](./docs/adr/013-static-site-hosting.md).

**Site hosts.** With `SITE_HOST_SUFFIX` set (e.g. `.sites.example.net`, with `SITE_REGISTRABLE_DOMAIN=example.net` and the API on another registrable domain such as `api.example.com`), every asset also has its own hostname: `https://<assetId>.sites.example.net/` serves exactly what `/files/<assetId>/` serves, and a version ID in place of the asset ID gives a pinned, immutable preview (marked `X-Robots-Tag: noindex`). Root-relative paths resolve there, and each site is its own origin, so a hosted page cannot reach the API, the UI or another asset same-origin. Nothing but files is reachable on a site host: `/api/v1/health` is looked up as a file inside the archive. Archive uploads get a `siteUrl` in the response and the CLI prints it. Enabling it needs zone-side setup (a wildcard DNS record, a certificate covering `*.sites.example.net`, and a Worker route); see the comment in `wrangler.toml` and [ADR-013 B1](./docs/adr/013-static-site-hosting.md). Once a suffix is configured, **the apex is the only hostname that is not a site**: every other `Host` is looked up in the site-hosts table (custom domains cannot be recognised any other way) and answers a plain-text `404` if it has no row, so the UI, `/api/v1/health` and the docs are reachable on the apex alone.

**Protecting a site.** A staging site or an internal dashboard can be put behind a shared password (ADR-013 B7):

```bash
reearth-serve asset protect <assetId> --password   # prompts twice, never echoes
reearth-serve asset protect <assetId> --off        # remove it
```

- **What a visitor sees.** A branded password page (`401`, `no-store`, `noindex`) with a form that posts to `/_serve/auth` on the site host (or `/files/<id>/_serve/auth` on the apex). On success the response sets an `HttpOnly` cookie good for 7 days and sends the visitor back where they were. Changing the password signs everyone out — the cookie carries a version that the change increments. A form over 64 KiB answers `413` and tries no password.
- **Tools use HTTP Basic.** `curl -u :<password> …`, QGIS, Cesium's `Resource` headers and `file cp --password` all work: the username is ignored and only the password is checked. A request that does not look like a browser navigation (no `text/html` in `Accept`) gets `401` with `WWW-Authenticate: Basic` and a JSON body instead of the page, so a client that knows what to do with the header sees it — and a browser does not, which is what keeps the native credential dialog from covering the branded page.
- **It is a property of the asset, not of one hostname.** Every URL form is protected at once: `/files/<id>/…`, `<id>.serve…`, the named host, `v<n>--`/`latest--` previews, custom domains, thumbnails, `Range` requests and `HEAD`. Protecting only the pretty hostname would be theatre — the asset ID is printed in every `siteUrl`.
- **CORS caveat.** A cookie read is answered with credentialed CORS (the echoed `Origin` plus `Access-Control-Allow-Credentials: true`) only when the `Origin` is Serve's own or is listed in `CREDENTIALED_ORIGINS`. Every other read, Basic included, gets `Access-Control-Allow-Origin: *` without credentials. So a page on another origin embeds a protected tileset by sending Basic, or by being listed. Public assets keep `*`. This is the one place protection changes how an asset is consumed, which is why `access` is visible in the API response.
- **Caching.** Responses keep their usual lifetimes but become `private`, with `Vary: Cookie, Authorization`, so no shared cache stores them.
- **Limits.** Site (archive) assets in a project only. Demo assets are always public, and a plain dataset is restricted to members instead (below). Ten wrong passwords from one IPv4 address or IPv6 /64 in 15 minutes get `429`, as do 500 from all visitors together, who can then enter a password again after 15 minutes at most; a visitor with a cookie is not affected. And it does not hide the asset's *existence*: a protected URL answers `401`, not `404`. A shared password is a speed bump for staging, not a control for sensitive data.
- **Operator setup.** Set `SIGNING_SECRET` (`wrangler secret put SIGNING_SECRET`, or the env var on Node). A server without this setting cannot enable password protection (`501`), while a file protected before the server lost the setting remains unavailable at its address (`503`).

**Restricted assets.** Any project asset, a single file or an archive, can be limited to the members of its project and to people with a delivery token ([ADR-014](./docs/adr/014-asset-access-control.md)):

```bash
reearth-serve asset protect <assetId> --restricted   # or PATCH {"access":"restricted"}
reearth-serve file cp <assetId>:data.geojson .       # members download with their login token
```

- **Proof.** A delivery token (below), or `Authorization: Bearer <OIDC access token>` on the apex `/files/…` path from a member whose role holds `read_asset`. A site host ignores bearers and accepts only a token.
- **Answers.** No valid proof: `401` JSON with `WWW-Authenticate: Bearer, ServeToken` (`ServeToken` alone on a site host), browser navigations included. A signed-in caller who may not read it: `404`, the same as a missing asset. A token that verifies but does not cover the path or version: `403`, unless a bearer is also sent, which then decides. Two different tokens: `400`. Directory or Cerbos outage: `503` with `Retry-After: 5`. All refusals are `no-store`, and the bytes are never read before the decision.
- **Caching and CORS.** A member's read is `private` with `Vary: Authorization, X-Serve-Token` and `Access-Control-Allow-Origin: *` without credentials. Misses and redirects are `no-store`. Every `/files` response exposes `WWW-Authenticate` and `Retry-After` to cross-origin scripts.
- **No secret needed.** Restricting does not need `SIGNING_SECRET`. Bearer reads need an OIDC issuer, and tokens need `DELIVERY_TOKEN_KEYS`; with neither, a restricted asset answers `401` to everyone.
- **Not a recall.** Restricting does not take back what shared caches already hold from when the asset was public, so restrict before sharing URLs.

**Delivery tokens.** A browser viewer cannot attach a bearer to an `<img>` or a tile request, so a member mints a token that covers a path prefix and hands it to the viewer ([ADR-014 §4](./docs/adr/014-asset-access-control.md)). They are the recommended integration for browser viewers, because CORS stays `*`.

```bash
reearth-serve asset sign <assetId> tiles/ --expires 24h   # prints the token, its expiry and a URL template
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"prefix":"tiles/","expiresIn":86400}' https://api.example.com/api/v1/assets/<assetId>/signed-urls
# → {"token":"…","expiresAt":1767312000000,"urlTemplate":"https://api.example.com/files/<assetId>/{path}?serve_token=…"}
```

- **Mint.** `POST /api/v1/assets/:id/signed-urls` with `{ prefix?, versionId?, expiresIn? }`. `id` is an asset ID or a version ID; a version ID, or `versionId` in the body, pins the token and the template to that version. `expiresIn` is 60 to 604 800 seconds, 3 600 by default and at most for a [program](#programs), and `expiresAt` is Unix milliseconds. `prefix` is a decoded path (one leading `/` is stripped; `.`, `..`, backslashes and NUL are refused). The caller needs `read_asset`. Answers: `501` when `DELIVERY_TOKEN_KEYS` is unset, `404` without access, and `400` for a password-protected asset or an invalid request. A `versionId` that is unknown or belongs to another asset returns `404 version_not_found`. If the URL and body name different versions of the same asset, the answer is `400 invalid_request` on `versionId`. Every response, preflights and auth refusals included, carries `Access-Control-Allow-Origin: *`.
- **Carry.** The `serve_token` query parameter (no preflight, and Cesium and PMTiles copy it to every child request) or the `X-Serve-Token` header (kept out of URLs and logs). Tokens open restricted assets only; a public or password asset ignores them.
- **Match.** A prefix covers a path at a segment boundary: `tiles` covers `tiles` and `tiles/a`, `tiles/` covers `tiles/a` but not `tiles`, and neither covers `tiles-old/a`. For a single file or a thumbnail, Serve matches the source filename of the version it serves, whatever the URL path. For an archive, Serve matches the request path decoded once. In both cases, `..`, a backslash or a double-encoded `%252F` answer `400`. Redirects Serve builds inside the asset (a directory's trailing slash, `_redirects`) keep a query token.
- **Response.** `Access-Control-Allow-Origin: *` without credentials, `Cache-Control: private` with `max-age` no longer than the token's remaining life (`immutable` only at a version-ID URL), and `Referrer-Policy: no-referrer`.
- **Key rotation, in two deploys.** `DELIVERY_TOKEN_KEYS` holds at most two keys. Add the new key as the inactive one and deploy, so every instance can verify it. Then make it active and deploy. Wait the longest token life (7 days at most) and remove the old key. To revoke a leaked key, remove it at once; every token it signed stops working, and clients mint again.

**Named sites.** An ID-shaped host is correct but not printable, so an archive asset in a project can also be given a name:

```bash
reearth-serve asset host add <assetId> kawasaki-flood-map   # → https://kawasaki-flood-map.sites.example.net/
reearth-serve asset host list <assetId>                     # hostname, state, URL
reearth-serve project hosts <projectId> --released           # hostname, state, release time
reearth-serve asset host disable <assetId> kawasaki-flood-map   # or --all for every name
reearth-serve asset host enable <assetId> --all
reearth-serve asset host update <assetId> kawasaki-flood-map --previews on
reearth-serve asset host show <assetId> kawasaki-flood-map    # state, kind, verification, URL
reearth-serve asset host remove <assetId> kawasaki-flood-map
```

New names are 3–50 characters of `[a-z0-9-]` with no leading or trailing hyphen and no `--` anywhere (`--` is reserved for preview hosts, and 50 characters leave room for their prefix), are not made up of 16 or more hexadecimal digits, and are not on the reserved list (`v<n>`, and words such as `www`, `api`, `admin` and `latest`, which are also blocked as hyphen-delimited parts, so `api-v2` is out). An existing name of more than 50 characters or of 17 or more hexadecimal digits keeps working, but once it is released nobody can claim it again; `asset host disable` takes its site down and keeps the name. Claiming requires **editor or above** on the asset's **project**: demo-mode assets cannot hold a name, and only archives can, since a single file has no site. A project can have 20 active names, including disabled names.

A new subdomain requires **fewer than 100 released subdomains and fewer than 20 active hosts**.
Reclaiming a subdomain moves it from released to active. Releasing it moves it back.
At 119 subdomains in total, only an operator can make room by freeing at least one.
The project can still release names and delete assets. Custom domains count only toward the active limit.

Use `project hosts <projectId> --released` to see released subdomains and verified custom domains still in their 30-day wait.
Add `--json` for the full list as JSON. Without `--released`, the command shows active hosts.
Older servers may reject the filter. If a server ignores it, the CLI reports an error when it receives active hosts.
An empty response still displays as an empty list.

Use `asset host disable` to pause a site. The host answers `503` with `Retry-After: 3600`.
Removing the name or deleting the asset **releases** the name. The host answers `410`.
Only the same project can claim that subdomain again, immediately, for any of its archives.
The site starts enabled with previews off and normally serves immediately.
If a lookup overlaps the claim, visitors may still see `410` for up to a minute.
The name stays held even if the project is deleted.
Only an operator can [free a released subdomain](./docs/self-hosting.md#free-a-released-site-name) for another project.

Deploy this version to all servers and cleanup jobs before issuing the first name.
An older version can still remove released names.

ID hosts and `/files/:id/` are unaffected by any of this. See [ADR-013 B2–B3](./docs/adr/013-static-site-hosting.md).

**Preview hosts.** A name can also serve its own version history, under `--` (a wildcard certificate covers one label, so `v3.name.serve…` would need a second one): `v3--kawasaki-flood-map.sites.example.net` is version 3, pinned, and `latest--kawasaki-flood-map.sites.example.net` is the newest version, whatever the active one is. It is never cached as immutable, because it moves on the next upload. Every file a preview serves has `X-Robots-Tag: noindex`, so only the production name is indexed. Version numbers are sequential and therefore guessable, so previews are **off by default** and are turned on per name (`asset host update <id> <name> --previews on`); the ID-form hosts (`<versionId>.sites.example.net`) stay available for review either way. `v0` is the original upload, where the asset has a version 0 (see `ORIGINAL_VERSIONS`) and previews were turned on since that exists. `v01` and anything else on the left of the `--` are `404`; a disabled name's previews are `503` and a released name's `410`, like the name itself. See [ADR-013 B4](./docs/adr/013-static-site-hosting.md).

**Custom domains.** A site can also be served from a hostname the customer owns
(`https://map.city.example.jp/`), as the `custom` kind of the same table. Three
steps, and the domain does not resolve until `verify` passes:

```bash
reearth-serve asset host add <assetId> map.city.example.jp --custom
#   prints the two DNS records to publish:
#     _reearth-serve-verify.map.city.example.jp  TXT    reearth-serve-verify=<token>
#     map.city.example.jp                        CNAME  api.example.com
reearth-serve asset host verify <assetId> map.city.example.jp
reearth-serve asset host show <assetId> map.city.example.jp   # certificate: pending | active
```

1. **Add the TXT record.** Registration returns the record name and value, which
   stay the same when the project claims the domain again. The row is stored
   unverified, and until it is verified the
   hostname answers a plain-text `404` — not a `503`, which would admit that
   somebody had registered it here. Only a verified claim holds a domain: when
   another project claimed it without verifying, publish the record in the
   `409 name_taken` response and claim the domain again.
2. **CNAME the domain** at the apex (or at `SITE_FALLBACK_ORIGIN`, the
   Cloudflare for SaaS fallback origin, when one is configured). The `add`
   output names the target.
3. **Run `verify`.** The TXT record is read over DNS-over-HTTPS; one record at
   the name carrying the token is the proof, so the domain's other TXT records
   (SPF, other vendors') are no obstacle. Verification then starts certificate
   issuance — a Cloudflare for SaaS custom hostname where `CF_API_TOKEN` and
   `CF_ZONE_ID` are configured, nothing at all where they are not (the operator
   terminates TLS, which is what the Node runtime always does) — and the
   hostname starts serving. DNS lookups are limited to 10 per project and
   hostname per hour. At the limit, claims and verification return `429`
   (`rate_limited`) with `Retry-After: 3600`.

The hostname must be a real DNS name of at least two labels and may not be
under `SITE_HOST_SUFFIX` or equal to the apex. Authorization, the active
quota and disable/enable are exactly as for a name. Releasing a verified domain gives up its
certificate and starts a 30-day wait, even for the same project. A
domain that was never verified has no cooldown. When a domain moves to another
project, delete the old TXT record. **Previews are
not available**: `v<n>--` has no meaning on a domain the customer owns, so
`PATCH {previews: true}` is a `400` — use the subdomain form for review. See
[ADR-013 B5](./docs/adr/013-static-site-hosting.md).

**Caching.** Every file response carries an `ETag`; `If-None-Match` answers `304`. Asset-ID URLs follow the active version, so every file and thumbnail at them is `max-age=0, must-revalidate` — switching the active version is a blue/green cut-over that every file honours on its next request, and rolling back is switching again. Version-ID URLs (`/files/:versionId/...`) are immutable and cached for a year; use them where a long-lived cache matters (a tileset pulled by a viewer). The URLs of version 0, thumbnails included, are immutable only from 24 hours after the upload. While an upload's declared hash is still being checked, its files and thumbnails at the version-ID URL are `max-age=0, must-revalidate`. The files of an archive are another exception: their version-ID URLs are `max-age=0, must-revalidate` too until an extraction completes, because files and the site's rules are still to come, and an extracted copy has another `ETag` than an entry read in place. It stays so when the extraction failed or was skipped. The uploaded archive itself does not wait for the extraction, except in the versions uploaded before 2026-11-08 that [ADR-005](./docs/adr/005-asset-versioning.md) describes. Gzip-stored files send `Vary: Accept-Encoding`. Thumbnails that are generated again keep their URLs, so a browser that cached one at a version-ID URL can show the old copy for up to a year.

Uploaded JPEG/PNG/WebP/GIF images get up to four WebP thumbnails generated automatically: `xs` (64 px), `sm` (128 px), `md` (512 px), `lg` (1280 px). `xs` is sized to fit comfortably inside Cesium's billboard TextureAtlas on mobile. Generation is asynchronous via a queue and serves static from R2 thereafter — see [ADR-009](./docs/adr/009-image-thumbnail-generation.md).

Once an image has thumbnails, the asset or version in the API has `thumbnails: { generatedAt, sizes }`. `sizes` lists the ones that exist: a small image has fewer than four.

To generate thumbnails again, for example when they are missing, send `POST /api/v1/assets/:id/thumbnails` for the active version (the latest when none is set), or `POST /api/v1/assets/:id/versions/:versionId/thumbnails` for a given one. Both need permission to update the asset. They answer `202` with `requestedAt`. The work is done when `thumbnails.generatedAt` is at least that value on the version that was asked for. For the active version, that is `currentVersion.thumbnails` in the asset response, or `thumbnails` on the asset itself when it has no versions. One version is accepted once in five minutes, and one project (or one session, for assets without a project) 60 times in each window of an hour. Beyond that the answer is `429` with `Retry-After`. A file that never gets thumbnails answers `422`, a source file that is gone `409`, and a server that cannot make thumbnails for this image `501`. After a `503`, try again.

## Storage usage and quotas

`GET /api/v1/projects/:id` and `GET /api/v1/workspaces/:id` include `storageUsage`:

```json
{ "totalSize": 1234567, "assetCount": 5, "updatedAt": 1710000000000 }
```

`totalSize` is the bytes of the uploaded files, every version included. Extracted files and thumbnails are not counted, and a file that is stored once by hash counts for each asset and version that has it. So the bucket can hold more or less than this. The field is `null` while nothing has been counted. The lists of projects and workspaces do not have it. Scheduled runs recount all counters, a part in each run, at most once a day.

An operator can limit projects, workspaces and anonymous uploads with the three `STORAGE_QUOTA_*` settings [above](#running-on-node-api-only). All are off by default. An upload that does not fit answers `413` with the problem detail `Storage quota exceeded for this project` (or `this workspace`, or `anonymous uploads`). The GCS-compatible API answers its own `413`, and the S3-compatible API `403` with the code `QuotaExceeded`. What is stored already can still be read and deleted. A presigned upload holds the room for its declared size from its start. If nobody completes it, the cleanup gives the room back and deletes the bytes from an hour after its URLs expired, which is at least two hours after the start. An upload in parts that is cancelled gives it back at once. One anonymous upload can hold at most a quarter of the anonymous limit, rounded up. Set a limit only when no release without this rule uses the database, and do not go back to one afterwards. See [ADR-004](./docs/adr/004-storage-usage-tracking.md).

## Authorization

One policy table, `POLICY` in `core/auth/permissions.ts`, gives each action on a workspace or a project the lowest role that may perform it. Assets and jobs take their project's permissions. A project outside any workspace belongs to its creator alone. The table decides each workspace route and each route on one project, asset, job or upload. Lists filtered by `?workspaceId` (projects, assets, jobs) and the unscoped project, asset and job lists are decided per workspace, by workspace `read` or workspace membership, never per project. An unscoped asset or job list covers every workspace the caller belongs to, with no cap on the count, plus the caller's projects outside any workspace. An unscoped project list shows the projects the caller created, minus those in a workspace the caller has left.

| Kind | Action | viewer | editor | admin | owner |
|------|--------|:---:|:---:|:---:|:---:|
| `workspace` | `read` | ✓ | ✓ | ✓ | ✓ |
| `workspace` | `delete` |  |  |  | ✓ |
| `workspace` | `manage_members` |  |  | ✓ | ✓ |
| `workspace` | `create_project` |  |  | ✓ | ✓ |
| `project` | `read` | ✓ | ✓ | ✓ | ✓ |
| `project` | `delete` |  |  |  | ✓ |
| `project` | `read_asset` | ✓ | ✓ | ✓ | ✓ |
| `project` | `create_asset` |  | ✓ | ✓ | ✓ |
| `project` | `update_asset` |  | ✓ | ✓ | ✓ |
| `project` | `manage_hosts` |  | ✓ | ✓ | ✓ |
| `project` | `delete_asset` |  | ✓ | ✓ | ✓ |
| `project` | `extract_asset` |  | ✓ | ✓ | ✓ |
| `project` | `read_job` | ✓ | ✓ | ✓ | ✓ |
| `project` | `retry_job` |  | ✓ | ✓ | ✓ |
| `project` | `manage_webhooks` |  |  | ✓ | ✓ |
| `project` | `manage_compat` |  |  | ✓ | ✓ |

A denied caller gets 404 on asset, job, upload and project routes, so the answer does not confirm that the target exists. Project create, workspace delete, the member routes, the event log, the webhook routes and the storage compatibility routes that change state answer 403 to a member who lacks the role. Nobody can grant, change or remove a role above their own. Deleting a workspace that still has projects answers 409. Delete its projects first. The event log and the webhook routes need `manage_webhooks`.

Set `CERBOS_ENDPOINT` to send each decision to your own Cerbos PDP. Serve sends resource kind `workspace` or `project`, the workspace or project id as the resource id, `attr.workspaceId`, and the caller's workspace role as its one principal role. Serve refuses a role below the table's minimum without asking Cerbos, so a policy can deny more than the table but never allow more. A policy that denies one project does not hide that project's rows from the workspace-scoped or unscoped lists. [`docs/examples/cerbos/`](./docs/examples/cerbos/) holds policies that mirror the table, and `npm run check` fails if they drift from it. To run them:

```bash
docker run --rm -p 3592:3592 -v "$PWD/docs/examples/cerbos:/policies" \
  ghcr.io/cerbos/cerbos:0.40.0 server --config=/policies/.cerbos.yaml
CERBOS_ENDPOINT=http://localhost:3592 npm run start:node
```

Serve fails closed when Cerbos cannot decide. A timeout, a refused connection or a non-2xx answer returns `503` with the problem detail `Authorization service unavailable` and `Retry-After: 5`, never an allow.

Workspaces and memberships live in Serve's own D1 or SQLite directory, and Serve binds them to the caller once per request, after token verification. Health, the OpenAPI routes, `/files` and `/api/internal/*` skip that step, so a token there costs no directory lookup. The one exception is a read of a restricted asset with a bearer: the file handler verifies the token, binds the caller and checks `read_asset` itself, and a caller the directory does not know gets `404` there, not `401`.

**Upgrade note.** Earlier releases sent Cerbos the kinds `asset`, `job`, `project` and `workspace`, with actions such as `create` and `read`. A policy written for those names denies every check after this release. Replace it with the policies in `docs/examples/cerbos/`.

### Programs

A program can call Serve with a client-credentials token from your OIDC provider. List its client in `SERVICE_CLIENTS`, with the `sub` its tokens carry, the workspaces it works in and the role `viewer` or `editor`:

```json
{ "nightly-import": { "sub": "nightly-import@clients", "workspaces": ["<workspaceId>"], "role": "editor" } }
```

- **Client.** Give the program a client of its own that only supports client credentials. Its tokens must be issued for `OIDC_AUDIENCE` and name the client in `azp`, or in `client_id` when there is no `azp`. A person's token issued through a listed client is refused.
- **Rights.** The program uses the project, asset and job routes of its workspaces like a member with that role. It cannot create or delete projects, or see or change workspaces and members. `GET /api/v1/projects` lists projects for it only with `?workspaceId`.
- **Traces.** Its events name it as `client:<client id>`. A delivery token it mints can ask for an hour at most.
- **Stopping it.** Turn off the client at your OIDC provider, then remove the entry and deploy. Until it expires, a token the client still holds then counts as a person's: it has what somebody gave to that `sub` as a person, and it can create a workspace of its own unless an external directory manages them. So do not add the `sub` of a program as a member, and remove it if it is one.

[ADR-016](./docs/adr/016-external-directory-authorization.md) decision 11 has the rules, and what a removed program leaves behind.

## CLI

The CLI (`npm run cli --`) provides subcommands for managing assets and files. Set `REEARTH_SERVE_ENDPOINT` to change the target server (default: `http://localhost:8787`).

```bash
# Upload
npm run cli -- upload myfile.geojson
npm run cli -- upload --direct myfile.geojson   # skip presigned URLs
npm run cli -- upload ./dist                    # zip a directory and upload it as <dirname>.zip
npm run cli -- upload ./dist --site             # …and turn the SPA fallback on
npm run cli -- upload ./dist --site --name my-map   # …and claim my-map.sites.example.net
npm run cli -- upload ./dist --password         # …and protect it (prompts twice)

# Asset management
npm run cli -- asset list
npm run cli -- asset list --limit 50 --cursor <cursor>
npm run cli -- asset show <id>
npm run cli -- asset update <id> --description "My dataset" --user-meta '{"tag":"v1"}'
npm run cli -- asset update <id> --clear-description --user-meta null --clear-expiry
npm run cli -- asset update <id> --spa on       # SPA fallback: unknown routes get index.html
npm run cli -- asset delete <id>
npm run cli -- asset protect <id> --password    # prompts twice; protects a site
npm run cli -- asset protect <id> --restricted  # project members, and holders of a delivery token
npm run cli -- asset sign <id> [prefix] --expires 24h [--version-id <vid>]  # mint a delivery token
npm run cli -- asset protect <id> --off         # public again

# Versioning
npm run cli -- asset upload <id> ./updated-data.geojson   # upload new version (presigned where the server offers it)
npm run cli -- asset upload <id> ./data.geojson --direct  # in one request through the server
npm run cli -- asset upload <id> ./data.zip --wait 0      # fail at once if the first upload is still being verified
npm run cli -- asset versions <id>                        # list versions
npm run cli -- asset version list <id>                    # alias for above
npm run cli -- asset version show <id> <vid>              # version details
npm run cli -- asset version update <id> <vid> --user-meta '{"note":"fixed"}'
npm run cli -- asset version update <id> <vid> --user-meta null
npm run cli -- asset version delete <id> <vid>            # delete specific version
npm run cli -- asset set-version <id> --vid <vid>         # set active version
npm run cli -- asset set-version <id> --latest            # reset to latest

# File operations
npm run cli -- file ls <id>                     # list files
npm run cli -- file ls -l <id> tiles/           # detailed list with prefix filter
npm run cli -- file cp <id>:tileset.json .       # download single file
npm run cli -- file cp -r <id>:tiles/ ./out     # recursive download
npm run cli -- file cp -rf <id>:tiles/ ./out    # recursive + overwrite
npm run cli -- file sync <id> ./local           # SHA-256 / MD5 / CRC-32 comparison
npm run cli -- file sync --delete <id> ./local  # sync + remove extra local files
npm run cli -- file thumb <image-id> --size xs        # download xs thumbnail (default md)
npm run cli -- file thumb <image-id> --size md --url  # print URL without downloading
npm run cli -- file thumb <id> --regenerate     # generate all sizes again, for the active version
npm run cli -- file thumb <id> --regenerate --version-id <vid>   # for this version
npm run cli -- file cp -r <id> ./out --password   # protected asset: prompts, then sends Basic
REEARTH_SERVE_SITE_PASSWORD=… npm run cli -- file sync <id> ./local   # same, non-interactive
# Without a password, `file cp` and `file sync` send your login token, which opens a restricted asset

# Job management
npm run cli -- job list
npm run cli -- job show <id>
npm run cli -- job retry <id>

# Project management
npm run cli -- project list                      # fetch every page before printing
npm run cli -- project create <name>             # in the default workspace, when one is set
npm run cli -- project create <name> --workspace <id>
npm run cli -- project show <id>                 # with its storage usage
npm run cli -- project delete <id>               # refused while the project still has an asset
npm run cli -- project use <id>                 # set default project

# Workspace management
npm run cli -- workspace list
npm run cli -- workspace create <name>
npm run cli -- workspace show <id>              # with its storage usage
npm run cli -- workspace delete <id>
npm run cli -- workspace use <id>               # set default workspace
npm run cli -- workspace member list            # Fetch all pages
npm run cli -- workspace member add <userId> --role editor
npm run cli -- workspace member update <userId> --role admin
npm run cli -- workspace member remove <userId>

# Event log and webhooks, of the default project or --project <id>
# Without WEBHOOK_SECRET_KEYS on the server, all but `event list`, `webhook listen` and `webhook trigger --forward-to` answer 501
npm run cli -- event list --type asset.access_changed
npm run cli -- event list --type asset.active_version_changed
npm run cli -- event list --type "asset.version.*"
npm run cli -- webhook create --url https://hooks.example.com/serve --events "asset.*"   # prints the signing secret once
npm run cli -- webhook list                     # also get, update, enable, disable, delete, rotate-secret
npm run cli -- webhook deliveries <webhookId> --status failed
npm run cli -- webhook listen --forward-to http://localhost:3000/hook         # forward new events to this machine
npm run cli -- webhook trigger asset.version.created --to <webhookId>         # send a made-up event
npm run cli -- webhook replay --failed --to <webhookId>                       # send failed events again, at most 100 a call

# Authentication
npm run cli -- login --issuer <url> --client-id <id> --audience <value>
npm run cli -- config set oidcAudience <value>  # also oidcIssuer, clientId; "" removes one
npm run cli -- whoami
npm run cli -- logout

# Global options
npm run cli -- --endpoint https://example.com upload myfile.geojson
npm run --silent cli -- --json asset show <id>  # --silent keeps the npm banner out of script output
```

With `--json`, a failure exits with code 1 and writes one line to standard output with `ok: false`, an `error` message and, when available, `status`, `code` and field `errors`. If `file ls` fails partway through, that line follows the files already listed. A failed `health` check prints the server's response only for HTTP 200 with `ok: false`. HTTP errors use the usual failure line.

Use `asset.access_changed` and `asset.active_version_changed` in event and webhook commands. The old names and their prefixes are no longer accepted. See the [webhook upgrade instructions](./docs/adr/007-webhooks-and-event-log.md#renaming-asset-events).

`login` opens the browser and waits up to five minutes for the answer on `http://localhost:18920/callback`, so register that URL with the provider. `--audience` is the API audience to request: set it to the server's `OIDC_AUDIENCE`. Some providers, such as Auth0, return an opaque access token without it, and `login` then fails and saves nothing. `REEARTH_SERVE_OIDC_ISSUER`, `REEARTH_SERVE_CLIENT_ID` and `REEARTH_SERVE_OIDC_AUDIENCE` work in place of the flags, and a successful login saves all three values for the next one. When the provider lists the `offline_access` scope, `login` requests it and the CLI renews the access token by itself. The tokens are stored in `~/.config/reearth-serve/credentials.json`, readable by you only.

**Hashes on upload.** Every CLI upload declares the SHA-256 of the bytes it sends (`X-Content-SHA256` on a direct upload, `sha256` on an upload session), and the store verifies it on a direct upload, and on a single presigned `PUT` if it supports that. When the answer to a single `PUT` is lost, the CLI sends it again, and takes a 412 to mean that the file arrived. The store does not check a multipart upload: with `BLOB_STORAGE_ENABLED` on a job verifies it afterwards, with it off nothing does (see [ADR-017](./docs/adr/017-content-addressed-blobs-and-integrity.md)). The hash is computed before the first request. A file of up to 1 GiB is read into memory and hashed there; a larger one is streamed from disk twice, once to hash it (with a `hashing …` progress line) and once to upload it. The CLI decides whether to gzip a file and says so (`Content-Encoding`, or `contentEncoding` on a session), and the hash covers the gzipped bytes; files over 1 GiB are sent as they are. Every upload sends the whole file: the server never says whether the workspace already has those bytes.

**When the server answers 409.** The CLI reads the error's `code`:

- `upload_under_verification` (`asset upload` right after a large presigned first upload): the CLI waits for the asset's verification to finish, polling the asset every 5 to 60 seconds, then uploads the version. `--wait <minutes>` (default 30, `0` to fail at once) bounds the wait. If the asset disappears meanwhile, its first upload failed verification and was deleted, and the CLI says so.
- `verification_stopped` (that verification ran out of retries): the CLI stops at once and prints the job to run again with `job retry <id>`.
- `blob_unavailable` (a concurrent change on the server kept the upload from being stored): the CLI uploads again at once, up to twice.

`file sync` compares the size and verified SHA-256 of an unencoded file. Otherwise it checks the listing's `md5:` value or, for an entry read in place, its CRC-32 and size. A single file's tag with a part count is not listed as `hash`. Without a comparable hash, sync downloads the file again.

For files stored with gzip, sync can skip an unchanged gzip tile when the listing includes a verified SHA-256 and a matching MD5. Without a verified SHA-256, it downloads the tile every time. A single file can also download every time if its MD5 describes the compressed bytes.

With a nonempty listing, `file sync --delete` removes extra local files. After the downloads, it keeps listed files and all hard links to them. A replacement is a new file, so a hard link to the old one can be removed. All symbolic links stay, even dangling ones, but an unlisted link does not protect its target.

Before downloading files, `file sync` and `file cp -r` check that each local path points below the destination folder. If the check rejects a name, the command stops with an error that shows the name and leaves the folder unchanged. Existing symbolic links are still followed.

Before fetching the list, `--delete` refuses an empty destination argument. It also refuses if a symbolic link before `..` makes it unclear which folder is meant and at least one of the two folders exists. Give the folder directly, or use `.` for the current directory.

## Roadmap

See [ROADMAP.md](./ROADMAP.md) for the full development roadmap.

## Contributing

The end-to-end tests, also those with an external directory, compare each `/api/v1` and `/files` answer they receive with the OpenAPI document of the running server. A status, media type, field or value the document does not name fails the test, so change the answer or its `describeRoute`.

CI also stops a change that makes a request ask for more than its budget:

```bash
npm run perf:budgets:check   # compares calls, rows read, processor time and the size of the Worker with their budgets
npm run perf:budgets:update  # records the calls of each request again, after a change that is meant
```

Both run on your machine and need no credentials. See [Request budgets](./scripts/perf/budgets/README.md) for what is measured and what to do when the check fails.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, scripts, deployment, testing, and database migrations.
