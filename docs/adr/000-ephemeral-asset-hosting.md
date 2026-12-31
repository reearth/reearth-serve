# ADR-000: Ephemeral Asset Hosting

- **Status:** Accepted
- **Date:** 2026-03-11
- **Deciders:** @rot1024

## What later decisions changed

This record describes the first milestone. These parts of it no longer hold:

| Here | Today |
|---|---|
| Asset metadata in KV, expired by its TTL | Rows in a SQL database ([ADR-003](./003-kv-to-d1-migration.md)). `expires_at` says when an asset expires, and 0 means never. Only anonymous uploads get one by default, `ASSET_TTL_SECONDS` (one hour) after the upload. Whoever uploaded one can shorten that time, but not set a later one ([ADR-005](./005-asset-versioning.md)). An extraction restarts it while it makes progress ([ADR-010](./010-large-archive-extraction-hardening.md)). KV still holds sessions and upload sessions |
| The cron finds orphans by listing the store | It deletes from records (see [Cleanup](#cleanup)) |
| Only Cloudflare | Also a Node runtime, with in-memory storage so far ([ADR-012](./012-multi-cloud-portability.md)) |
| An asset's content cannot be replaced | A version cannot. An asset can get new versions, and its URL follows the active one ([ADR-005](./005-asset-versioning.md)) |
| `Cache-Control: public, max-age=3600, immutable` | Revalidated at an asset URL, one year and `immutable` at a version URL ([ADR-013](./013-static-site-hosting.md)) |
| Every file is public | Assets can be restricted ([ADR-014](./014-asset-access-control.md)) |

## Context

Re:Earth Serve is a spatial data delivery layer for the Re:Earth ecosystem. The first milestone is a minimal viable file hosting service — no UI, no auth, no tile processing — that validates the Cloudflare-native architecture and provides immediate utility for sharing spatial data files.

Key requirements:
- Upload arbitrary files and receive a public URL
- Serve files with correct `Content-Type`, `Content-Encoding`, and HTTP Range support
- Auto-expire assets after 1 hour (ephemeral / demo mode)
- Support large files (multi-GB) without Worker CPU/memory limits blocking upload
- Compress compressible files (JSON, GeoJSON, CSV) to reduce storage and transfer costs

## Decision

### Cloudflare Workers + R2 + KV

| Component | Role |
|---|---|
| Cloudflare Workers | HTTP API runtime (Hono framework) |
| Cloudflare R2 | Object storage (zero egress cost) |
| Cloudflare KV | Asset metadata with TTL-based auto-expiration |

R2's zero egress pricing is critical for tile delivery workloads where bandwidth costs dominate. KV provides built-in TTL expiration, eliminating the need for a separate cleanup mechanism for ephemeral assets.

### Streaming upload (direct)

`POST /api/v1/assets` accepts a raw body stream. The Worker pipes the request body directly to R2 via `put()` — no buffering the entire file in memory. This keeps Worker memory usage constant regardless of file size.

```
Client → Worker (stream) → R2.put()
```

The client sends the media type in `Content-Type` and a percent-encoded UTF-8 name in `X-Filename` (for example, `%E6%9D%B1%E4%BA%AC.txt` for `東京.txt`). The server decodes the name once before validating it. The response includes an asset ID and public file URL.

### Presigned URL upload (S3 multipart)

For large files or when clients need direct-to-storage upload:

1. `POST /api/v1/assets/uploads` — Worker creates an S3 multipart upload via R2's S3-compatible API, returns presigned URLs for each part
2. Client uploads parts directly to R2 (bypassing the Worker)
3. `POST /api/v1/assets/uploads/:id/complete` — Worker completes the multipart upload and creates the asset metadata

This avoids Worker CPU time limits for large uploads. The S3-compatible API requires `aws4fetch` for request signing.

### Gzip compression strategy

Compression is the **uploader's responsibility**, not the server's:

- The CLI detects compressible content types (JSON, GeoJSON, CSV, XML, 3D Tiles, glTF, MVT, etc.) and files above a size threshold (1 KB), compresses with gzip locally, and uploads with `Content-Encoding: gzip` and `X-Original-Size` headers
- The server stores the compressed bytes as-is in R2
- An upload labelled `gzip` whose content is not gzip is refused with 400: the first bytes are checked as a direct upload streams, and a presigned upload is checked when it is completed. A stored file that still cannot be decoded answers 502
- A presigned upload whose session does not state an encoding is labelled `gzip` only up to 1 GiB. A larger file is streamed from disk as it is and stored uncompressed
- On download, if the client sends `Accept-Encoding: gzip`, the server passes through the compressed bytes with `Content-Encoding: gzip`
- If the client does not accept gzip, the server decompresses on-the-fly via `DecompressionStream`

This approach was chosen over server-side compression because:
- Worker CPU time is limited and expensive for compression
- The CLI has no CPU constraints
- Presigned uploads bypass the Worker entirely, so server-side compression is impossible for that path

The compressible-extension list is provided by [`@reearth/compressible`](https://github.com/reearth/compressible), a small library curated from `jshttp/mime-db` with geospatial/3D extras (3D Tiles `.b3dm`/`.i3dm`/`.pnts`/`.cmpt`/`.subtree`, Cesium `.terrain`, `.mvt`, `.ndjson`/`.jsonl`, `.wkt`, etc.) and exclusions for already-compressed or archive formats (`.tar`, `.svgz`, `.psd`, VM disk images, etc.). The TypeScript side uses `isCompressiblePath()` from the `@reearth/compressible` npm package; the archive-extractor container uses `compressible.Path()` from `github.com/reearth/compressible/go`. To change which extensions are gzipped, contribute to the upstream library rather than diverging here.

### Immutable assets

Assets are write-once. Once uploaded, the content cannot be overwritten — only deleted. This simplifies caching (no invalidation needed), enables aggressive `Cache-Control` headers, and aligns with the future versioning model (Phase 8).

### File serving with Range support

`GET /files/:id/:filename` serves files with:
- Correct `Content-Type` from asset metadata
- `Content-Encoding: gzip` passthrough when client supports it
- HTTP Range requests (206 Partial Content) for seeking in large files
- `Cache-Control: public, max-age=3600, immutable`
- CORS `Access-Control-Allow-Origin: *`

For gzip-stored files with Range requests from non-gzip clients, the server decompresses the full stream and slices to the requested byte range. This is acceptable because Range requests on compressed files are rare in practice. A range that starts more than 64 MiB into the decompressed file is ignored: the client gets `200` with the whole file, which RFC 9110 §14.2 allows, as stored when it accepts gzip. A service that sends its own token to the storage API still gets the part (ADR-019).

### KV metadata model

```
Key:   asset:{id}
Value: {
  id, filename, contentType, size, createdAt, expiresAt,
  contentEncoding?, originalSize?
}
TTL:   3600s (auto-expire)
```

### Cleanup

*Rewritten 2026-12-25. The original design listed `assets/` and deleted every prefix without a metadata entry. An upload that is still running has files and no entry yet, so that comparison can delete it. It must not come back.*

A scheduled run (every 10 minutes on Cloudflare, `POST /internal/cron` on Node) deletes stored objects. Each deletion starts from a record that was written before the objects could be left behind:

| What is stored | Record | Deleted when |
|---|---|---|
| Originals | the asset or version row, or the ledger of stored originals ([ADR-017](./017-content-addressed-blobs-and-integrity.md) §5) | the row is deleted or expires, or the upload never finishes |
| Extracted files, manifests, checkpoints, logs, the zip index | the asset or version row, or, for the index of a zip stored by hash, the ledger | its prefix is queued in `cleanup_pending` when the row is deleted. For version 0, whose prefix also holds the later versions, only its own folders are ([ADR-005](./005-asset-versioning.md)) |
| The same, written by an extraction that was still running at the delete | the job row | the extractor reports, be it progress or its end, or the run finds its job stuck and its asset or version gone. What the job wrote until then is queued again |
| Thumbnails written after a delete | the queue message | the consumer finds the row gone and deletes what it wrote ([ADR-009](./009-image-thumbnail-generation.md)) |
| Chunks of resumable uploads and parts of S3 uploads | the upload session row ([ADR-019](./019-storage-compatibility-layer.md) §3) | the session ends or expires, or its bucket or project is deleted |
| Objects of commits that failed | the upload session row, which names every request that tried to finish the upload | another request finishes the upload, or the session fails, ends or expires |
| Objects of single writes and imports that failed | the ledger of stored originals, which has every key before it is written | a day later |
| Parts of a multipart upload that never completes | the store itself | see below |

A prefix in `cleanup_pending` can be deleted at any time, because the IDs in it are random and never used again, and a job row is only ever created together with its asset or version. The steps that delete objects stop when the run's subrequest budget is used up, and the next run goes on from the records that are left. Expiry comes first, but leaves a share of the budget to each of the others: the queue, the sweep of stored originals, the recount of storage usage, archive notices and one import. A run deletes up to 100 expired assets, 600 an hour, and on Cloudflare fewer when they have many files. If more expire than that for good, they wait longer and longer, but the other steps go on. Only the SHA-256 backfill and the upkeep of version 0 have no share and wait for calls that the others leave. While 50 prefixes or more are queued, expiry gets only a small share before the queue and what is left after it, because it adds to the queue. No prefix holds up the ones behind it: each gets a few calls first, a large one gets what is left after that, and goes to the back of the queue if it is still not empty. A run that leaves expired assets or queued prefixes logs how many wait and how long the oldest has, without any names. For a prefix, that is the time since it was queued or last tried, so the count is what shows a prefix that no run can empty. An upload session is removed in the write that queues what it stored: its row is the only record of those objects, so the two must not come apart. A prefix that is queued again while a run empties it stays queued, so what arrived meanwhile is deleted by the next one.

An expired asset is kept while an extraction of it, or of one of its versions, waits or runs. Such assets are left out of the query, so they do not hold up the other expired assets.

Expiry works like a delete by the owner: the rows go first, with the prefix queued in the same write, and then the files. An asset is therefore never left without its files, and one whose files the store refuses leaves the list of expired assets. Up to 20 assets go in one write, because each call waits for the network. The write holds for all of them or for none: when it is refused, for example because one was extended meanwhile, each asset gets a write of its own, so none holds up the others. One listing for each asset and one delete for the files of several follow. If that delete fails, the prefixes of all of them stay queued.

A step that fails is logged and the steps after it still run. The same holds for a single asset, job or prefix within a step, and a prefix that the store refuses goes to the back of the queue. Jobs to send again are marked as tried before the run handles them, so one that fails every time, or ends the whole run, goes behind the others too. Chance decides the order of jobs that were tried together. The run as a whole then reports a failure.

**Unfinished multipart uploads.** The store has to abort them. R2 buckets have a default lifecycle rule that does so after seven days. On another store the operator sets one (`AbortIncompleteMultipartUpload` on S3). Check the rule on every bucket: without it, parts that no listing shows are kept, and charged for, forever.

**What is not covered:**

- Chunks under `compat-staging/` whose bucket or project was deleted by a release that did not queue them. The session rows went with it, and they were the only record of the chunks. An operator can delete every `compat-staging/<id>/` whose ID is not in the `compat_uploads` table.
- Objects abandoned by a release that did not record them before it wrote them. Serve has no tool that deletes them, because telling them from a running upload needs a person. To find them, compare a listing of `assets/` with the IDs in the `assets` table, and look only at objects older than the longest upload session, 24 hours, and the longest extraction, also 24 hours.
- A chunk or part that is still being written when its upload is cancelled, if the write ends after the upload's prefix was emptied and the process stops, or cannot reach the database, right then. The same holds if the store reports that write as failed and still finishes it after the object was deleted. Recording each one before it is written would cost one more statement for every chunk and part.
- The index of a zip whose presigned upload stored it and then failed to write its row, if the client never completes the upload again. The ledger removes the zip and not the index. Completing again writes the same key.
- Files that an extractor writes for a deleted asset or version after its job was given up as stuck, if it then stops without another report. Every report queues what was written before it, and a working extractor reports often and always reports its end. So this needs one that was silent for longer than the stuck limit, went on, and was killed before its next report.

### CLI

The CLI (`npx tsx cli/index.ts`) provides:
- `<file>` — upload a file, print the public URL
- `--direct` — force direct upload (skip presigned)
- `--json` — structured JSON output for scripting and AI agents
- `--endpoint` — custom server endpoint

The CLI auto-detects compressible files and applies gzip compression before upload.

## API

### Public API (`/api/v1`)

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/health` | Health check |
| `POST` | `/api/v1/assets` | Upload a file (raw body streaming) |
| `GET` | `/api/v1/assets/:id` | Get asset metadata |
| `DELETE` | `/api/v1/assets/:id` | Delete an asset |
| `POST` | `/api/v1/assets/uploads` | Create presigned upload session |
| `POST` | `/api/v1/assets/uploads/:id/complete` | Complete presigned upload |

### File Delivery

| Method | Path | Description |
|---|---|---|
| `GET` | `/files/:id/:filename` | Download file |

## Alternatives considered

### Server-side compression

Rejected because: Worker CPU time is limited (10ms on free plan, 30s on paid), compression of large files would hit limits. Presigned uploads bypass the Worker entirely, making server-side compression impossible for that path.

### D1 (SQLite) for metadata

Rejected because: KV's built-in TTL is a perfect fit for ephemeral assets. D1 would require manual expiration logic and adds complexity for simple key-value metadata.

### Durable Objects for upload sessions

Considered for presigned upload state tracking. Deferred — KV is sufficient for the current session model. May revisit if upload sessions need stronger consistency guarantees.

### R2 lifecycle rules for cleanup

Rejected because: a lifecycle rule deletes by prefix and age. The expiry of an asset is a row that its owner can change, so the store cannot know it. (At the time of the decision R2 had no lifecycle rules at all.)

## Consequences

- Files up to several GB can be uploaded via presigned multipart upload
- Compressible files are stored 60–90% smaller, reducing R2 storage costs
- Expired assets are deleted by the scheduled run, rows and files together
- The CLI provides immediate utility for sharing spatial data without a UI
- The architecture validates Cloudflare Workers + R2 + KV as viable for the full roadmap
