# Re:Earth Serve — Roadmap

> **Spatial Data Delivery Layer for the Re:Earth Ecosystem**
>
> Re:Earth Serve delivers processed spatial data under the correct security model, cleanly separating static file hosting (file-layer access control) from tile services (service-layer access control).

---

## Target Users

Re:Earth Serve targets two distinct user groups with tailored interfaces:

### Primary Segments

| Priority | Segment | Examples | Key Needs |
|----------|---------|----------|-----------|
| **Highest** | Government & municipal DX | PLATEAU projects, smart city initiatives, urban planning | Security accountability, procurement compliance, Re:Earth ecosystem integration |
| **High** | GIS SaaS & geospatial startups | Re:Earth Visualizer users, Mapbox alternative seekers | Cost efficiency, flexible integration, Japanese-language support |
| **Medium** | Enterprise (construction, infrastructure, real estate) | Large companies with internal spatial data delivery needs | Large-scale operations, security requirements, SLA |
| **Supplementary** | Research & academic institutions | Geospatial data sharing and publication | Low cost, open data integration |

### Two Interfaces: Web UI + CLI/API

Re:Earth Serve provides two parallel interfaces to serve both non-engineers and engineers:

| Interface | Target Users | Use Cases |
|-----------|-------------|-----------|
| **Web UI** | Non-engineers, GIS analysts, municipal staff, project managers | Asset management, tileset configuration, visual preview, project settings — no coding required |
| **CLI / API** | GIS engineers, plugin developers, CI/CD pipelines, AI agents | Automation, scripting, bulk operations, integration with Re:Earth Flow and external systems |

Both interfaces share the same underlying API. The Web UI is built on React Router (SSR) and will be developed after the API stabilizes (Phase 2+). The CLI is available from Phase 0.

---

## System Architecture: serve + untiled

Re:Earth's spatial data delivery is split into two independent systems with a clear responsibility boundary:

### Re:Earth Serve — Asset Lifecycle & Delivery

Serve is the **storage, versioning, and delivery** layer. It manages assets, their versions and access control, and serves files directly to end users. It keeps an event log for each project and sends webhooks (Phase 5).

**Serve owns:**
- Asset CRUD, versioning, and file storage (R2)
- Access control (authentication, authorization, project/workspace scoping)
- Event log, webhook subscriptions, and webhook delivery (Phase 5)
- Archive extraction (zip, tar family, 7z → files within the same asset version)
- Storage usage per project and workspace, recounted at most once a day, with optional quotas ([ADR-004](./docs/adr/004-storage-usage-tracking.md))
- File serving (`/files/:id/:filename`) with version resolution

Whether Serve also owns a dependency graph between assets is undecided: [ADR-006](./docs/adr/006-derived-asset-and-asset-edge.md) proposes one and [ADR-015](./docs/adr/015-engine-boundary-and-built-in-derivations.md) proposes leaving it to applications. Neither is built.

**Serve also runs a small built-in derivation set at upload time**: archive extraction and image thumbnails. Header metadata extraction, GeoTIFF → COG and GeoJSON → FGB are candidates and are not built. A derivation is admitted only if its output is determined by the input format alone, is deterministic and bounded, is one generation deep, and is structural rather than interpretive. See [ADR-015](./docs/adr/015-engine-boundary-and-built-in-derivations.md).

**Serve does NOT do:**
- Interpretive transformation (anything with a model, a style, a colour map, or a parameter the user would choose)
- Tile rendering or generation, including request-time tile extraction
- Tile caching
- Multi-source outputs (bundling, compositing, reverse indexes)
- Any GDAL / tippecanoe / py3dtiles processing beyond the admitted set

### Re:Earth Untiled — Tile Processing & Rendering

untiled is the **transformation and tile serving** engine. It is meant to subscribe to serve's webhook events, perform format conversions and tile generation, upload results back to serve, and serve tile requests with its own caching layer.

**untiled owns:**
- On-demand tile rendering (COG, pre-tiled sources, terrain, compositing)
- Interpretive format conversion (CityGML → 3D Tiles, etc.; structural conversions such as GeoTIFF → COG may move into Serve's built-in set per ADR-015)
- Vector tile generation (tippecanoe)
- 3D Tiles generation (py3dtiles, citygml-tools)
- Tile response caching (KV/CDN, managed independently of serve)
- MapLibre Style JSON rendering
- External tile service proxy & cache
- Terrain tile composition (geoid–ellipsoid height)

**Integration pattern (planned, as ADR-006 describes it).** Serve does step 1 today: it records `asset.created` for a new asset and `asset.version.created` for a new version, and sends them to the project's webhooks when webhooks are on. It does not accept the status changes of steps 2 to 6, and `asset.version.ready` in step 8 is not an event type. ADR-015 would replace steps 2 to 6 with a slot registration and change the event in step 8.
1. User uploads source data to serve → serve emits `asset.version.created` webhook
2. untiled receives webhook → picks up transformation job via serve's status API
3. untiled transitions status: `dirty → pending` (optimistic lock)
4. untiled processes data (GDAL, tippecanoe, etc.)
5. untiled uploads result to serve as a new DerivedAsset version
6. untiled transitions status: `pending → ready`
7. untiled purges its tile cache if needed
8. serve emits `asset.version.ready` webhook → downstream consumers notified

```
┌─────────────────────────────────────────────────┐
│                  Re:Earth Serve                  │
│                                                  │
│  Assets ─→ Versions ─→ Files (R2)               │
│    │                                             │
│    ├── Asset Edges (DAG)          (undecided)    │
│    ├── Status State Machine       (undecided)    │
│    ├── Webhooks & Event Log                      │
│    ├── Access Control                            │
│    └── File Serving (/files/:id/:filename)       │
│                                                  │
│  webhook ↓ events          ↑ upload results      │
└──────────┬─────────────────┴─────────────────────┘
           │                 │
┌──────────▼─────────────────┴─────────────────────┐
│                 Re:Earth Untiled                  │
│                                                  │
│  Format Conversion (GDAL, tippecanoe, ...)       │
│  On-Demand Tile Rendering                        │
│  Tile Cache (KV/CDN — serve is unaware)          │
│  Tile Serving (/{z}/{x}/{y}.{format})            │
└──────────────────────────────────────────────────┘
```

### Why Separate?

| Concern | Benefit of Separation |
|---------|----------------------|
| **Scaling** | Serve scales at the edge (Workers, 300+ locations). untiled scales compute (Containers, GPU). Different resource profiles. |
| **Deployment** | Serve can deploy independently of untiled. Tile rendering changes don't affect file delivery. |
| **Failure isolation** | A GDAL crash in untiled doesn't affect file serving in serve. |
| **Evolution** | Tile formats and processing tools change rapidly. Storage and access control are stable. Separate repos evolve at different speeds. |
| **Testing** | Serve can be fully tested without GDAL/tippecanoe. untiled can be tested with mock assets. |

---

## Architecture Overview

- **Runtime**: Cloudflare Workers
- **Object Storage**: Cloudflare R2 (egress-free)
- **Metadata Store**: Cloudflare D1 (SQLite)
- **Session/Cache Store**: Cloudflare KV
- **Queues**: Cloudflare Queues (archive extraction, thumbnails, and webhook delivery where its queue is set up)
- **Containers**: Cloudflare Containers (archive extraction in Go, thumbnails with libvips for larger images, GIFs, and lossless, transparent or animated WebP)
- **Framework**: Hono (lightweight HTTP framework for Workers)
- **Other platforms**: the same core also runs on Node.js with SQLite and an S3-compatible bucket, on one machine with Docker, on AWS or on Google Cloud, as a preview ([self-hosting guide](./docs/self-hosting.md), [ADR-012](./docs/adr/012-multi-cloud-portability.md))

### Why Cloudflare?

| Advantage | Detail |
|-----------|--------|
| **Zero egress cost** | R2 has no bandwidth charges — potentially 100× cheaper than traditional cloud for tile delivery |
| **Edge computing** | Workers run in 300+ locations worldwide, minimizing latency |
| **Region hints** | R2 and Workers can be pinned to specific jurisdictions (data sovereignty) |
| **Integrated stack** | R2 + KV + D1 + Queues + Containers + Cron Triggers cover all infrastructure needs |

---

## Serve Phases

### Phase 0 — MVP: Ephemeral Asset Hosting (API + CLI) ✅

Minimal viable file delivery service. No UI, no auth, no tile processing.

This section records what Phase 0 shipped. Later phases replaced two parts of it: metadata moved from KV to D1 ([ADR-003](./docs/adr/003-kv-to-d1-migration.md)), and Phase 3 added uploading a new version to an existing asset.

#### Capabilities

- [x] **Upload**: `POST /api/v1/assets` — upload a file (raw body streaming), receive a public URL
- [x] **Download**: `GET /files/:id/:filename` — serve the file with correct `Content-Type`, `Content-Encoding`, and `Range` request support (HTTP 206)
- [x] **Delete**: `DELETE /api/v1/assets/:id` — remove an asset immediately
- [x] **Immutable assets**: once uploaded, an asset cannot be overwritten — upload or delete only
- [x] **Auto-expiration**: assets expire after 1 hour; a scheduled worker cleans up R2 objects
- [x] **CORS**: `Access-Control-Allow-Origin: *` on all asset responses
- [x] **CLI**: `reearth-serve <file>` uploads the file and prints the public URL
- [x] **Presigned URL upload**: `POST /api/v1/assets/uploads` creates a presigned upload session; supports S3 multipart for large files (>100MB)
- [x] **Gzip compression**: compression is the uploader's responsibility — CLI compresses compressible files locally; server stores as-is and decompresses on download when needed

#### Data Model (KV)

```
Key:   asset:{id}
Value: { id, filename, contentType, size, createdAt, expiresAt }
TTL:   3600s (auto-expire)
```

#### API Summary

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/v1/assets` | Upload a file (raw body streaming) |
| `GET` | `/api/v1/assets/:id` | Get asset metadata |
| `DELETE` | `/api/v1/assets/:id` | Delete an asset |
| `POST` | `/api/v1/assets/uploads` | Create presigned upload session (`sha256` required unless multipart) |
| `POST` | `/api/v1/assets/uploads/:id/complete` | Complete upload session |
| `GET` | `/files/:id/:filename` | Download file (CORS `*`, Range support) |
| `GET` | `/api/v1/health` | Health check |

---

### Phase 1 — Zip Upload & Static Site Hosting ✅

Upload a `.zip` archive; the server extracts it and serves the contents as a directory.

- [x] Zip extraction via Cloudflare Containers or in-worker decompression
- [x] Extraction of tar, tar.gz and tar.bz2; of 7z, tar.xz and tar.zst with `ACCEPT_MORE_ARCHIVE_FORMATS` (off by default)
- [x] Files of a zip listed and served from the upload on, before its extraction finishes ([ADR-018](./docs/adr/018-servable-on-arrival.md)); of the other accepted formats with `SERVE_ALL_ARCHIVES_ON_ARRIVAL` (off by default), once they can be read in place
- [x] Files that an extraction left out served from the original with `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` (off by default)
- [x] Index file resolution (`/files/:id/` and `dir/` → `index.html`; `dir` → 301 to `dir/`)
- [x] Enables uploading pre-built tile packages (XYZ directory structure, 3D Tiles tileset, etc.)
- [ ] Directory listing (deliberately absent; see ADR-013)

---

### Phase 1.5 — Frontend Hosting (AI-generated apps, one zip → one site) ✅

Municipal and enterprise users increasingly generate frontend apps with AI but have no Netlify / Cloudflare Pages to put them on. Serve already extracts and serves archives; this phase closes the gap to "upload a zip, get a working site". Design: [ADR-013](./docs/adr/013-static-site-hosting.md) (Parts A–C implemented).

**One caveat on the tick:** sign-in for the visitors of a site host is left to a later ADR (B7). OIDC bearer tokens work on the API host, but a site host has no OIDC sign-in and no cookie for a member yet (ADR-014, Follow-ups). Everything else in Parts A, B and C is built.

**Part A — delivery semantics** ✅

- [x] Index resolution & directory redirects — `/files/:id/` serves `index.html`; `dir` → 301 `dir/`
- [x] `HEAD` on file URLs
- [x] Cache policy — `ETag` / `If-None-Match` → 304; every file at an asset-ID URL revalidates on each use, version-ID URLs are immutable except in the cases of ADR-013 A2; `Vary: Accept-Encoding`
- [x] Web content types — fonts, source maps, web manifests, media, plain text in the extractor's table, plus `/etc/mime.types` in the (now distroless, non-root) container image for the long tail

**Part B — site hosts**

- [x] B1 Per-asset origin — `https://<id>.sites.example.net/` so root-relative paths resolve and hosted pages are origin-isolated from the API and from each other; site hosts serve nothing but files. Enabled by `SITE_HOST_SUFFIX`; the zone-side wildcard DNS record, certificate and Worker route are an ops step, so the variable stays commented out in `wrangler.toml` until they exist
- [x] B2 Named sites — `https://<name>.sites.example.net/` via a `site_hosts` table: DNS-label validation, no `--`, not ID-shaped, reserved list, editor-only, project assets only (archives only), per-project quota of 20.
- [x] B3 Publish state (enabled, disabled, released). Disable answers `503` with a "temporarily unavailable" page (`no-store`, `noindex`, `Retry-After: 3600`) and keeps the name held; release answers `410` and keeps the subdomain with its project even after project deletion. Asset deletion releases names. `PATCH …/hosts/:hostname` and `asset host disable|enable <id> <name>|--all`; a released name cannot be patched (409)
- [x] B4 Preview hosts — `v<n>--<name>` (resolves to the version ID: pinned, and immutable except in the cases of ADR-013 A2) and `latest--<name>` (newest version, but revalidating because the host moves), both `noindex`; per-name `previews` flag, **off by default**, toggled with `PATCH …/hosts/:hostname {previews}` / `asset host update <id> <name> --previews on|off`
- [x] B5 Custom domains use the `custom` kind of `site_hosts`. Registration returns the `TXT _reearth-serve-verify.<host>` record plus the CNAME target; the hostname answers `404` until `POST …/hosts/:hostname/verify` finds the record over DNS-over-HTTPS, which then starts certificate issuance and makes it resolve. No previews (`PATCH {previews: true}` is a `400`); authorization, quota and disable are shared with B2–B3, and a verified domain has a 30-day release cooldown. Only a verified claim holds a domain. Releasing a verified domain deprovisions its certificate. `asset host add --custom|verify|show`. **Ops:** Cloudflare for SaaS must be enabled on the zone and `CF_API_TOKEN` + `CF_ZONE_ID` set (both or neither) for certificates to be issued at all, with `SITE_FALLBACK_ORIGIN` set to the zone's fallback origin so customers CNAME somewhere stable; without them the no-op provisioner treats a verified hostname as live and the operator terminates TLS. The Node runtime always uses this arrangement. Migration `0005_site_hosts_verification.sql` must be applied
- [x] B6 Hosts API and CLI — resolution order (ID → `--` → `site_hosts`, with a 60 s KV cache in front) ✅, `GET`/`POST /api/v1/assets/:id/hosts`, `DELETE …/hosts/:hostname`, `GET /api/v1/projects/:id/hosts` ✅, `asset host add|list|show|remove|verify|disable|enable|update` ✅, `PATCH …/hosts/:hostname` ✅, `GET`/`POST …/hosts/:hostname[/verify]` ✅, the `--` preview branch ✅. Claim, verify, disable, enable, preview changes and release are events in the log (ADR-007) ✅
- [x] B7 Viewer authentication: `password`. A `members` mode is left to a later ADR, when a site needs sign-in for its visitors. **Sites only:** `access: "password"` on the asset (the flat field ADR-014 §1 makes canonical), settable on *archive* assets in a project — demo assets are always public, and a plain dataset uses `restricted` instead (Phase 1.6). Enforced by `resolveAccess` in the file handler before any storage I/O, on every URL form at once (`/files/:id/…`, ID and named hosts, `v<n>--`/`latest--`, custom domains, thumbnails, `Range`, `HEAD`): branded password page + `HttpOnly` signed cookie for browsers, `Authorization: Basic` for tools, PBKDF2-SHA256 at 100k iterations (the workerd cap), 10 failures per IP per 15 minutes, `private` caching with `Vary: Cookie, Authorization`, credentialed CORS. `PATCH /api/v1/assets/:id {access, password}` and `asset protect <id> --password|--off`. **Ops:** migration `0006_asset_access.sql` must be applied and `SIGNING_SECRET` set — unset, protecting is refused and a protected asset answers `503`.

**Part C — site behaviour & tooling**

- [x] C1 SPA fallback — `spa` on the asset (a flat 0/1 column, like `access`, not a key in caller-owned `userMeta`): an extensionless miss inside an extracted archive serves the root `index.html` at `200` with the moving HTML cache policy, on every URL form. Withheld from file-shaped paths (`\.[a-z0-9]{1,8}$`) so a missing tile or chunk still 404s, and it runs only after the access check and the directory-redirect probe. Independently, a root `404.html` answers any remaining miss with status `404`, `no-store` and no `ETag`. Archive assets in a project only. `PATCH /api/v1/assets/:id {spa}` and `asset update <id> --spa on|off`. **Ops:** migration `0007_asset_spa.sql` must be applied
- [x] C2 CLI directory upload — `upload ./dist [--site] [--name <slug>] [--password]` zips, uploads, configures and claims in one step. A dependency-free **stored** zip writer (`cli/zip.ts`): forward-slash paths, `.DS_Store` / `Thumbs.db` / `.git` / `node_modules` skipped at any depth, symbolic links skipped with a warning, reproducible output, ZIP64 refused with a "zip it yourself" message past 4 GiB or 65 535 files. Uploaded as `<dirname>.zip` through the existing presigned/direct path, so it is an ordinary archive asset. The three flags are project-only and a demo upload gets a note rather than a server error
- [x] C3 `_headers` / `_redirects` — Netlify-style control files at the archive root, read and parsed by the **Worker** when a zip is uploaded and when an extraction completes, and stored on the version (or, for a one-version asset, the asset) as system `meta.hosting`. `_headers`: path blocks with indented `Name: value` lines, exact / `:placeholder` / trailing-`*` patterns, and two lists that keep the handler's own headers in charge: a site host refuses the names delivery owns and those whose effect outlives the response (`Cache-Control`, `ETag`, `Vary`, `Content-Type`, `Set-Cookie`, `Strict-Transport-Security`, `Access-Control-*`, …), and the shared apex applies only seven names. `_redirects`: `from to [status]` with `301/302/307/308/200`, `:splat`, first-match-wins, and `!` for Netlify's forced (non-shadowing) form; **targets must be paths inside the same site**. Caps: 64 KB per file, 100 header rules × 20 headers, 2 KB per value, 500 redirect rules, 256 KB of stored JSON — past any of them the file is ignored (both files, for the last) and a warning is recorded. A redirect target over 2,048 characters costs only its line. Warnings are visible in `GET /api/v1/assets/:id/versions/:vid` and in `asset version show`. No migration: `meta` already exists on both rows

---

### Phase 1.6 — Asset Access Control & Data Sales

Private datasets, password-protected sites (ADR-013 B7) and partner data marketplaces are one mechanism: an access mode on the asset and a proof on the request. A later ADR can add grants for people outside the workspace. The storefront, catalogue and payments stay with the partner. Design: [ADR-014](./docs/adr/014-asset-access-control.md).

- [x] `access` mode on project assets (`public` / `password` / `restricted`); `resolveAccess` in the file handler with zero cost for public assets. `public` ✅, `password` ✅ (archives, ADR-013 B7), `restricted` ✅ for an OIDC bearer from a member with `read_asset` on the apex (`PATCH {access: "restricted"}`, `asset protect --restricted`, `file cp`/`file sync` send the login token), and for a delivery token on the apex and site hosts
- [ ] Later ADR, when somebody outside a workspace must read a restricted asset for longer than a delivery token lasts: Grants, `asset_grants` for `user` / `email` / `api_key` principals on an asset or a whole project, with expiry, revocation, `source`/`ref` for the partner's order, events and webhooks
- [ ] Signed URLs: prefix-scoped HMAC delivery tokens (`?serve_token=` or `X-Serve-Token`) so a viewer loads a whole restricted tileset with one token and CORS stays `*`. Member tokens ✅: `POST /api/v1/assets/:id/signed-urls`, `asset sign`, two-key rotation. Pending: binding a token to a grant, so that revoking the grant revokes the token
- [ ] Later ADR, when a program cannot get a token from the OIDC provider (ADR-016 decision 11): API keys, workspace-scoped machine credentials (`rs_live_…`, hashed at rest) for pipelines, partner storefronts and the untiled service account
- [ ] Grants/keys/signed-URL API and CLI. `asset protect --restricted` ✅, `asset sign` ✅, `file cp` / `file sync` with a login ✅. Pending: `asset grant`, `workspace api-key`, and `file cp` / `file sync` with a key
- [ ] Marketplace flow — batch grants, project-level grants, `email` principals matched on verified claims, per-principal transfer metering hook (Phase 6)

---

### Phase 2 — Authentication, Projects & Asset Management ✅

Introduce user identity, project scoping, and persistent assets.

- [x] **Auth**: OIDC bearer tokens from any provider set with `OIDC_ISSUER_URL`. API keys are Phase 1.6
- [x] **Projects**: logical grouping of assets with per-project settings
- [x] **Asset settings**: custom metadata, configurable TTL or permanent storage. Access modes on the asset are Phase 1.6
- [x] **Access control**: file-layer access control (URL visibility), distinct from service-layer. `/files/` checks a request only when the asset's `access` mode asks for it (ADR-013 B7, Phase 1.6)
- [x] **OIDC server integration**: tokens are verified against the provider's published keys
- [x] **User and workspace directory**: users, workspaces and members are kept in Serve's own database by default. An external directory is an optional adapter, behind the interface in `core/tenancy/port.ts`
- [x] **Cerbos integration**: optional, enabled by setting `CERBOS_ENDPOINT`. Example policies are in [`docs/examples/cerbos/`](./docs/examples/cerbos/). Running the Cerbos server is up to the operator

---

### Phase 3 — Asset Versioning ✅

Full version management — upload new content as a new Version, rollback to previous Versions, set an active version. File URLs remain stable across version updates.

- [x] **Version entity**: files belong to Versions, not directly to Assets (ADR-005), except the original upload, whose facts stay on the asset (see below)
- [x] **Overwrite upload**: `POST /api/v1/assets/:id` creates a new version under an existing asset
- [x] **Active version**: per-asset configurable; defaults to latest
- [x] **Version resolution**: `/files/:id/:filename` resolves asset ID → active/latest version → file
- [x] **Description field**: human-readable description per asset for UI display
- [x] **System/user metadata split**: `meta` (system, read-only) and `user_meta` (caller, read-write) on assets and versions
- [x] **MetadataStore update method**: `update(id, patch)` pattern for mutable asset fields
- [x] **Version CRUD API**: list, get, update, delete versions; set active version
- [x] **CLI version commands**: `asset upload`, `asset update`, `asset versions`, `asset version list/show/update/delete`, `asset set-version`
- [x] **Presigned upload for overwrite**: presigned sessions scoped to existing assets (`POST /api/v1/assets/:id/uploads`)
- [x] **Version number of the original upload**: it is version 0, an ID on the asset's row. Off until `ORIGINAL_VERSIONS=on`. This replaces the earlier plan to migrate it to version 1

**ADR**: [005 — Asset Versioning](./docs/adr/005-asset-versioning.md)

---

### Phase 4 — Derived Assets & Dependency Graph

Introduce asset subtypes (uploaded, derived, composite, external) and a dependency DAG for tracking transformation lineage and cascading invalidation.

> **Undecided.** Nothing in this phase is built, and the list below is ADR-006's design. ADR-015 (Proposed) would replace it, and ADR-006 has the comparison.
>
> **What ADR-015 proposes ([ADR-015](./docs/adr/015-engine-boundary-and-built-in-derivations.md)):** the engine records lineage but never acts on it. A single-source result is registered as a **slot** on its source version (filled by the engine's built-in set or by an application such as untiled or Re:Earth Flow); a multi-source result is a new asset carrying a loose `derivedFrom` link. Edges, dirty propagation and the status state machine are application scope until a later ADR re-admits them; the internal write-back API stays, narrowed to slot registration and `derivedFrom`.

- [ ] **Asset subtypes**: `type` field distinguishes uploaded / derived / composite / external
- [ ] **Asset Edges**: directed dependency graph (DAG) between assets
- [ ] **Dirty propagation**: parent update cascades `dirty` status to all descendants
- [ ] **Status state machine**: `dirty → pending → ready/failed` with optimistic locking
- [ ] **Source version tracking**: derived/composite versions record which parent versions they were built from
- [ ] **Edge CRUD API**: register, query, update, delete dependencies
- [ ] **DAG traversal API**: query dependents (downstream) and dependencies (upstream)
- [ ] **Cyclic dependency detection**: enforced at edge creation time

**ADR**: [006 — Derived Asset and Asset Edge](./docs/adr/006-derived-asset-and-asset-edge.md)

---

### Phase 5 — Webhooks & Event Log

A durable event log per project, and webhooks that are told about its events. The event log is always on. Webhooks are built and off: their routes answer `501` until the operator sets a usable `WEBHOOK_SECRET_KEYS`. The export to a warehouse is built, but no deploy script deploys it and it has not run on Cloudflare yet.

- [x] **Event log**: changes to a project's assets, versions, site hosts and webhooks, written in the same batch as the change, with actor attribution. ADR-007 lists what is not recorded yet
- [ ] **Event warehouse**: events older than 30 days exported to Basin Catalog, kept for 5 years, then deleted. The exporter is a separate Worker (`runtime/event-exporter/`). Still open: the checks on Cloudflare that ADR-007 lists. Without the exporter, events stay in the database for the whole period
- [x] **Webhook subscriptions**: per-project CRUD for HTTP endpoints with event type filters
- [x] **Signed delivery**: HMAC-SHA256 signatures on every webhook payload, as Standard Webhooks defines them
- [x] **Delivery**: the database holds what is owed. On Cloudflare one optional queue wakes the sender; without it, the scheduled run makes at most 200 attempts every ten minutes. On Node the process wakes itself
- [x] **Retry**: five attempts with growing delays, and automatic disabling of an endpoint that keeps failing or answers `410`. There is no dead letter queue: a failed delivery stays in the log and can be replayed
- [x] **Delivery log**: one entry per delivery, with its attempts and last result, queryable for 30 days
- [x] **CLI: listen**: forward events to a local development server (Stripe CLI-inspired)
- [x] **CLI: trigger**: send synthetic test events
- [x] **CLI: replay**: send past events again (by ID, or the ones that failed)

**ADR**: [007 — Webhooks and Event Log](./docs/adr/007-webhooks-and-event-log.md)

---

### Phase 6 — Enterprise Features

Production hardening and monetization infrastructure.

- [ ] **Usage metering**: storage size, transfer volume, request counts — for billing integration
- [ ] **Data residency**: paid plan option to pin R2 storage to a specific country/region
- [ ] **SLA tiers**: uptime guarantees for enterprise customers
- [ ] **ISMAP consideration**: for Japanese government procurement, a non-Cloudflare deployment path may be required (Workers are not yet ISMAP-listed). The Node.js runtime is the start of one; see [ADR-012](./docs/adr/012-multi-cloud-portability.md)

---

### Phase 7 — Web UI

Web-based management interface for non-engineer users.

- [ ] **React Router (SSR)** application
- [ ] **Asset management**: upload, browse, version history, active version switching
- [ ] **Dependency graph visualization**: visual DAG of derived/composite asset relationships
- [ ] **Webhook management**: create, edit, test, delivery log viewer
- [ ] **Event log viewer**: searchable, filterable event history
- [ ] **Project/workspace settings**: storage usage dashboard, member management
- [ ] **Tile preview**: visual preview of tilesets served by untiled

---

### Performance

Work on speed that belongs to no single phase.

- [x] **Request budgets**: CI fails when a type of request makes more calls or reads more rows than its budget, when the processor time of a zip's file list or of an upload goes over its limit, or when the Worker grows past its size ([details](./scripts/perf/budgets/README.md))
- [x] **Request log**: one log line for each request, off by default ([ADR-022](./docs/adr/022-request-log.md))
- [ ] **Budgets from production**: response times for each type of request, set from what production measures
- [ ] **Processor time of the other requests in CI**: the file list of an extracted archive and the lists of assets vary too much between runs to check today
- [ ] **Assets of a session**: the first page reads every asset of the session, and should read about as many rows as it shows

---

## untiled Phases (out of scope for this repo)

The following phases are the responsibility of [reearth-untiled](https://github.com/eukarya-inc/untiled). They are listed here for reference to show how serve and untiled work together across the full product roadmap.

### untiled Phase 1 — On-Demand Tile Service

Create tile configurations that produce tile URLs with **zero conversion wait time** for supported formats.

- Pre-tiled sources: XYZ raster tiles, MVT, PMTiles
- COG (Cloud-Optimized GeoTIFF): on-demand raster tile rendering
- Single image tiling: PNG / WebP / TIFF / GeoTIFF
- Multi-source compositing: ordered source stack with blend modes
- MapLibre Style JSON rendering: server-side raster from vector tiles
- External service proxy & cache: OpenStreetMap, Mapbox, Google Maps, etc.

### untiled Phase 2 — Terrain Tiles

Terrain tile delivery with geoid–ellipsoid height composition:

- Cesium Terrain / Quantized Mesh tiles
- Elevation + geoid model composition (Japan GSI geoid for PLATEAU)

### untiled Phase 3 — Format Conversion

Automated format conversion triggered by serve's webhook events. How results are stored and invalidated depends on the choice between ADR-006 and ADR-015; the last two items follow ADR-006:

- GeoPackage / Shapefile → FlatGeobuf (FGB)
- GeoJSON → FGB and GeoTIFF → COG are candidates for Serve's built-in set ([ADR-015](./docs/adr/015-engine-boundary-and-built-in-derivations.md)); they stay here until admitted
- Results uploaded back to serve as DerivedAsset versions
- Dirty propagation drives re-conversion on source updates

### untiled Phase 4 — Vector Tile Generation

Upload raw vector data; untiled converts it into MVT tiles:

- Input formats: GeoJSON, GeoPackage, Shapefile, CSV with coordinates
- Conversion via tippecanoe
- Results uploaded back to serve as DerivedAsset versions

### untiled Phase 5 — Vector Tile Partial Updates (Lightning-style)

Incremental vector tile updates without full re-tiling:

- GeoJSON diff / patch upload
- Diff storage and merge-on-read
- Background compaction
- Inspired by [Felt Lightning](https://felt.com/blog/lightning-vector-tiles) architecture

### untiled Phase 6 — 3D Tiles Generation

Upload 3D model and city model data; untiled converts them into streamable 3D Tiles:

- Input formats: glTF / GLB, CityGML, IFC, OBJ, FBX, LAS / LAZ (point clouds)
- Conversion pipeline (py3dtiles, citygml-tools, FME bridge)
- Output: 3D Tiles 1.1 tileset
- Critical for PLATEAU workflow: CityGML → 3D Tiles

---

## Design Principles

1. **Two-layer security model**: file-layer (URL/storage permissions) and service-layer (token-based authorization) are architecturally separated — never conflated.
2. **Cloudflare first, portable core**: the main deployment uses R2, KV, D1, Queues, Workers, Containers and Cron Triggers. The core reaches each of them through a port, so another platform can supply its own (ADR-012).
3. **Versioned assets**: uploading new content creates a new Version; the asset ID and URL remain stable. Active version is configurable.
4. **Lineage**: a derived result should name its sources. How far Serve goes beyond recording that is undecided (ADR-006 or ADR-015).
5. **Separation of concerns**: serve manages storage, versioning, and delivery. untiled manages transformation and tile rendering. They are meant to communicate via REST APIs and webhooks.
6. **Re:Earth ecosystem integration**: designed as the delivery layer between Flow (processing) and Visualizer (display).

---

## References

- [untiled](https://github.com/eukarya-inc/untiled) — tile processing & rendering engine
- [stralift](https://github.com/eukarya-inc/stralift) — tile processing library
- [Felt Lightning](https://felt.com/blog/lightning-vector-tiles) — incremental vector tile architecture

---

## Domain Model

The target model. `AssetEdge` and the asset `type` are not built.

```mermaid
classDiagram
    User "1" -- "*" Member
    Workspace "1" -- "*" Member
    Workspace "0..1" -- "*" Project
    Member "*" -- "1" Role

    Project "1" -- "*" Asset
    Project "1" -- "*" Job
    Project "1" -- "*" WebhookEndpoint
    Project "1" -- "*" Event

    Asset "1" -- "*" Version
    Version "1" -- "1..*" File
    Asset "0..*" -- "0..*" AssetEdge

    Job "*" -- "0..1" Asset
    Job "*" -- "0..1" Version

    WebhookEndpoint "1" -- "*" WebhookDelivery
    Event "1" -- "*" WebhookDelivery
```

## Glossary

| Term | Description |
|------|-------------|
| **User** | An authenticated identity. Authentication is handled by an external OIDC provider. Users and members are kept in Serve's database unless an external directory is configured. |
| **Member** | The association between a User and a Workspace, carrying a Role. A User can be a Member of multiple Workspaces. Projects in a workspace take their permissions from it. |
| **Role** | A permission level assigned to a Member within a Workspace: owner, admin, editor or viewer. |
| **Project** | A container that groups Assets and their configuration, inside a Workspace or owned by its creator alone. Demo assets belong to no Project. |
| **Asset** | A container for versioned content. Has a `description` for UI display, `user_meta` for caller-defined KV data, and system-managed `meta`. An Asset holds one or more Versions. |
| **Version** | A point-in-time snapshot of an Asset's content. Each Version is immutable — uploading new content creates a new Version rather than overwriting. The Asset has a configurable "active" Version that is served by default (latest if unset). |
| **File** | An individual file belonging to a Version. A single-file upload produces one File. A zip upload produces many Files (the extracted contents). Files are addressable by path within their Version. |
| **Asset Edge** | Planned (ADR-006), undecided. A directed dependency between two Assets, forming a DAG. Used to track transformation lineage (DerivedAsset → source) and composition (CompositeAsset → multiple sources). Carries `user_meta` for caller-defined semantics. |
| **Event** | A durable record of a state change (asset created, version uploaded, status changed, etc.). Kept for 30 days plus 5 years by default: in the live database, or, where the exporter runs, in an analytics warehouse after the first 30 days. Includes actor attribution for auditability (ADR-007). |
| **Webhook Endpoint** | A registered HTTP URL that receives event notifications. Scoped to a Project, filtered by event types, signed with HMAC-SHA256 (ADR-007). |
| **Webhook Delivery** | A record of the delivery of an Event to a Webhook Endpoint, over all its attempts. Tracks the number of attempts, and the HTTP status, error and duration of the last one, never the response body (ADR-007). |
| **Job** | Tracks the status of an asynchronous background operation (e.g., zip extraction). Automatically created when a triggering event occurs. Associated with an Asset and/or Version. |

---

## CLI Design

This is a design sketch, not a reference. The commands that exist are in `--help`, with examples in the [README](./README.md#cli). Not built: `asset create` from a URL or with `--type`, `asset list --type`, `job wait`, `file cat`, `login --token`, `--quiet`, and the edge commands. There are no `serve://` paths: `file cp` takes `<asset-id>:<path>`.

> **CLI binary name is TBD.** `reearth-serve` is too long for frequent use; `serve` conflicts with an existing npm package. Needs a short, memorable name. Candidates welcome.

### Principles

- **Simple and memorable**: minimal subcommands, consistent patterns, easy to learn in minutes.
- **AI-friendly**: structured output (`--json`), predictable command grammar, and rich `--help` / error messages with actionable hints — so both humans and LLM-based agents (Claude Code, Copilot CLI, etc.) can operate it fluently.
- **Entity-oriented grammar**: `<cli> <entity> <verb> [args...] [flags...]` — mirrors the domain model directly.
- **Inspired by**: [GitHub CLI (`gh`)](https://cli.github.com/), [Skills CLI](https://github.com/anthropics/skills), [AWS CLI (`aws s3`)](https://docs.aws.amazon.com/cli/latest/reference/s3/), [Google Cloud CLI (`gsutil`)](https://cloud.google.com/storage/docs/gsutil) — proven patterns for AI-operable and file-operable CLIs.

### Authentication & Demo Mode

```bash
# Log in (opens browser or accepts token)
<cli> login

# Upload without logging in → demo mode (ephemeral, 1-hour TTL, no project)
<cli> upload myfile.geojson
# → https://api.example.com/files/abc123/myfile.geojson  (expires in 1 hour)
```

- `login` stores credentials locally (`~/.config/reearth-serve/`).
- Without login, all commands that require a project will prompt or fail with a helpful hint.
- Demo mode assets are anonymous, public, and auto-expire — useful for quick sharing and sales demos.

### Command Structure

```bash
<cli> <entity> <verb> [args...] [flags...]
```

#### Core Commands

| Command | Description |
|---------|-------------|
| `<cli> login` | Authenticate (browser OAuth or `--token`) |
| `<cli> logout` | Clear stored credentials |
| `<cli> whoami` | Show current user and default project |
| `<cli> upload <file>` | Quick upload — shortcut for `asset create` (demo mode if not logged in) |

#### Asset Commands

| Command | Description |
|---------|-------------|
| `<cli> asset list` | List assets in current project (filterable by `--type`) |
| `<cli> asset show <id>` | Show asset metadata, current version, and file list |
| `<cli> asset create <file\|url>` | Upload a file or zip archive (creates first version) |
| `<cli> asset create --type derived` | Create a non-uploaded asset (derived, composite, external) |
| `<cli> asset upload <id> <file>` | Upload a new version to an existing asset |
| `<cli> asset update <id>` | Update asset fields (`--description`, `--user-meta`) |
| `<cli> asset delete <id>` | Delete an asset and all versions |
| `<cli> asset versions <id>` | List versions of an asset |
| `<cli> asset version show <id> <vid>` | Show version details |
| `<cli> asset version update <id> <vid>` | Update version `--user-meta` |
| `<cli> asset version delete <id> <vid>` | Delete a specific version |
| `<cli> asset set-version <id>` | Set active version (`--vid <vid>` or `--latest`) |

#### Edge Commands

| Command | Description |
|---------|-------------|
| `<cli> asset link <id> --from <parent>` | Add dependency edges |
| `<cli> asset unlink <id> --from <parent>` | Remove a dependency edge |
| `<cli> asset edges <id>` | List edges (parents) of an asset |
| `<cli> asset dependents <id>` | Show downstream descendants |
| `<cli> asset dependencies <id>` | Show upstream ancestors |
| `<cli> asset dirty <id>` | Mark dirty and propagate |
| `<cli> asset status <id> <vid>` | Transition version status (`--from`, `--to`) |

#### Webhook Commands

| Command | Description |
|---------|-------------|
| `<cli> webhook create` | Create a webhook endpoint (`--url`, `--events`) |
| `<cli> webhook list` | List webhook endpoints |
| `<cli> webhook update <id>` | Update webhook (`--url`, `--events`, `--description`) |
| `<cli> webhook enable <id>` / `disable <id>` | Turn a webhook on or off |
| `<cli> webhook delete <id>` | Delete a webhook endpoint |
| `<cli> webhook rotate-secret <id>` | Rotate the signing secret |
| `<cli> webhook listen` | Forward events to local endpoint (`--forward-to`, `--events`) |
| `<cli> webhook trigger <type>` | Send a synthetic test event |
| `<cli> webhook replay <event-id>...` | Re-deliver past events to a webhook (`--to <webhook-id>`), or the ones that failed (`--failed` in place of the IDs) |
| `<cli> webhook deliveries <id>` | View delivery log (`--status failed`) |

#### Event Commands

| Command | Description |
|---------|-------------|
| `<cli> event list` | List events (`--type`, `--asset`, `--after`, `--before`) |

#### Project Commands

| Command | Description |
|---------|-------------|
| `<cli> project list` | List projects |
| `<cli> project show [id]` | Show project details (includes storage usage) |
| `<cli> project create <name>` | Create a project |
| `<cli> project delete <id>` | Delete a project |
| `<cli> project use <id>` | Set default project for subsequent commands |

#### Job Commands

| Command | Description |
|---------|-------------|
| `<cli> job list` | List recent jobs |
| `<cli> job show <id>` | Show job status and progress |
| `<cli> job wait <id>` | Block until job completes (useful in scripts) |

#### File Commands (à la `aws s3` / `gsutil`)

Operate on asset contents using familiar filesystem-style commands. Asset paths use the scheme `serve://<project>/<asset>/[path...]`.

| Command | Description |
|---------|-------------|
| `<cli> ls <asset-id>` | List files in an asset (like `ls`) |
| `<cli> ls serve://my-project/` | List all assets in a project |
| `<cli> cp <asset-path> <local>` | Download file(s) from an asset to local |
| `<cli> sync <asset-path> <local-dir>` | One-way sync asset → local directory (like `rsync`, download only) |
| `<cli> cat <asset-path>` | Print file contents to stdout |

```bash
# List files inside a zip-uploaded asset
<cli> ls abc123
# tileset.json
# tiles/0/0/0.pbf
# tiles/1/0/0.pbf
# tiles/1/1/0.pbf

# Download a specific file
<cli> cp serve://my-project/abc123/tileset.json ./local/

# Download entire asset contents
<cli> cp -r serve://my-project/abc123/ ./local-dir/

# Sync asset contents to local directory
<cli> sync serve://my-project/abc123/ ./local-dir/

# Pipe a file to another tool
<cli> cat serve://my-project/abc123/metadata.json | jq '.bounds'
```

### Output Modes

```bash
# Human-readable (default)
<cli> asset list

# JSON output for scripting and AI agents
<cli> asset list --json

# Quiet — print only IDs or URLs (for piping)
<cli> asset create myfile.tif --quiet
# → https://api.example.com/files/xyz123/myfile.tif
```

### Error Messages

Errors include a short explanation and a suggested next step:

```
Error: Not logged in. Demo mode only supports `upload`.
Hint:  Run `<cli> login` to access project commands.
```

```
Error: Asset "abc123" not found in project "my-project".
Hint:  Run `<cli> asset list` to see available assets.
```
