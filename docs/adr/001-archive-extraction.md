# ADR-001: Archive Extraction Architecture

- **Status:** Accepted
- **Date:** 2026-03-12
- **Deciders:** @rot1024

## Amendment 2026-12-25: What later decisions changed

The three phases, the checkpoint in object storage, the callback and the path rules are as described below. These details changed:

| Text below | Now |
|---|---|
| The image is `FROM scratch` | `gcr.io/distroless/static-debian12:nonroot` ([ADR-013](./013-static-site-hosting.md) A4) |
| Each zip entry is read through `R2ReaderAt` | One ranged GET per entry ([ADR-010](./010-large-archive-extraction-hardening.md)). A deflated entry of a compressible type is stored as gzip without compressing it again ([ADR-011](./011-recompression-free-extraction.md)) |
| A checkpoint every 100 entries | Every 100 stored files or 2 minutes, whichever comes first |
| `max_concurrency` 5 within `max_instances: 10`, `max_retries` 3 | `max_instances` is 20 and `max_retries` 20, with a delay that grows from 60 s to 20 min |
| The container sleeps after 5 minutes without a request | It is kept while its process answers `/health`, for at most 24 hours |
| `PutObject` has no length parameter | It takes `contentLength`, with -1 for an unknown size |
| The archive is stored at `assets/{assetId}/{filename}` | It can also be a shared blob ([ADR-017](./017-content-addressed-blobs-and-integrity.md)). The job message carries its key |
| Files of an archive are served only once it is `ready`, after extraction | A zip is served from the archive itself before and during extraction, and stays `ready` when extraction fails. `SERVE_ALL_ARCHIVES_ON_ARRIVAL` does the same for the other formats ([ADR-018](./018-servable-on-arrival.md)) |
| Archives of any size within the storage limits | One archive has caps on entries, bytes and ratio ([ADR-010](./010-large-archive-extraction-hardening.md)) |
| `worker/extraction/handler.ts` | `core/extraction/handler.ts` |

## Context

Re:Earth Serve needs to support uploading archive files (ZIP, tar, tar.gz) containing spatial data (3D Tiles, vector tiles, GeoJSON collections, etc.) and serving individual extracted files via HTTP. Archives can be multi-GB with hundreds of thousands of files.

Key constraints:
- Cloudflare Workers have limited CPU time and no filesystem
- Extraction must handle container timeouts gracefully
- Disk consumption during extraction must be bounded
- Archives created on Windows may contain backslash path separators

Reference: https://reearth.engineering/posts/unzip-100gb-go-gcs/

## Decision

### Container implementation in Go

We chose Go for the extraction container over Node.js for the following reasons:

| Factor | Go |
|---|---|
| Proven reference | The reference blog post uses Go for 100GB zip → GCS extraction |
| Standard library | `archive/zip` (Central Directory aware), `archive/tar`, `compress/gzip` |
| Docker image size | Static binary → `FROM scratch`, a few MB |
| Concurrency model | goroutine + semaphore fits parallel extract-and-upload naturally |

Go's `archive/zip.NewReader` requires `io.ReaderAt`. Since R2 has no random access, we implement a ~30-line adapter that issues HTTP Range requests via the S3-compatible API:

```go
func (r *R2ReaderAt) ReadAt(p []byte, off int64) (int, error) {
    rangeHeader := fmt.Sprintf("bytes=%d-%d", off, off+int64(len(p))-1)
    out, _ := r.client.GetObject(ctx, &s3.GetObjectInput{
        Bucket: &r.bucket, Key: &r.key, Range: &rangeHeader,
    })
    return io.ReadFull(out.Body, p)
}
```

This allows `archive/zip` to read the Central Directory (a few Range GETs) without downloading the entire file.

### 3-phase extraction with checkpoint-based resume

Extraction runs in three phases, with checkpoints persisted to R2 (not KV) so the container is self-contained with only S3 API access:

```
Phase A: entries_listing → entries_listed
  List all entries from the archive, save to R2 as _entry_list.jsonl

Phase B: extracting
  Extract entries in parallel (goroutine + semaphore), upload each to R2
  Checkpoint every N entries (default: 100)

Phase C: completing → reporting → completed
  Merge manifest chunks into final _manifest.jsonl (checkpoint: reporting)
  Report "completed" via Worker API, retried with backoff
  Delete the checkpoint only once the Worker acknowledged completion
```

On timeout/crash, the container restarts and resumes from the last checkpoint. R2 PUT is idempotent, so re-processing up to 100 entries is safe.

If the completion callback still fails after its retries, the container exits non-zero without reporting `failed` and keeps the `reporting` checkpoint. The job stays `running`, the cron re-enqueues it after `EXTRACTION_STUCK_THRESHOLD_SECONDS`, and the next container only repeats the callback. Every object-store connection carries a two-minute stall timeout (no bytes in either direction), since the extraction context itself has no deadline.

### ObjectStorage interface for testability

All storage access goes through an `ObjectStorage` interface:

```go
type ObjectStorage interface {
    GetObject(ctx context.Context, key string) (io.ReadCloser, error)
    GetObjectRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, error)
    HeadObject(ctx context.Context, key string) (int64, error)
    PutObject(ctx context.Context, key string, body io.Reader, contentType string, opts *PutOptions) error
    DeleteObject(ctx context.Context, key string) error
}
```

`R2Client` implements this for production; `MemoryStorage` implements it for tests. Integration tests generate ZIP/tar archives in-memory with Go's `archive/zip.Writer`, store them in `MemoryStorage`, run the full extraction pipeline, and verify results.

### Container → Worker communication

The container cannot access Worker bindings (`env.STORAGE`, `env.KV`), so:

| Concern | Approach |
|---|---|
| R2 file I/O | S3-compatible API directly (`aws-sdk-go-v2`) |
| Checkpoint persistence | JSON file in R2 (no KV dependency) |
| Job status updates | HTTP POST to Worker API (`/api/internal/jobs/:id/status`) |

The internal API endpoints are reachable from the public internet (asset IDs double as job IDs and are embedded in `/files/:id/*` permalinks), so every callback must carry `Authorization: Bearer $INTERNAL_API_SECRET`. The Worker rejects unauthenticated calls and the launcher refuses to start a container if the secret is not configured.

The same image has a second mode, `MODE=verify`, that hashes one stored object for ADR-017 §2's verification job and reports the hash through the same callback. See ADR-017, "Implementation status".

### Path normalization

- Backslash separators are converted to forward slashes
- Root folder auto-stripping: if all entries share a single root folder matching the archive name (with or without extension), that prefix is removed
- Entries whose normalized path leaves the extraction root (a leading `..` segment, a path that is still absolute after the leading `/` is trimmed, or an empty name) are skipped and reported as entry errors on the completed job. A job whose entries are all skipped fails (ADR-010)

```
data.zip containing data/tileset.json → tileset.json
data.zip containing data/tiles/0/0/0.pbf → tiles/0/0/0.pbf
```

Detection runs at the end of Phase A. The logic checks that all entries share the same first path segment and that it matches the archive filename.

### Disk consumption control

Files are streamed from the archive directly to R2 — no intermediate disk writes.

ZIP uses random access via Range requests (Central Directory + per-entry seeks), so phase B fans out up to 48 concurrent uploads.

tar / tar.gz have no usable random-access primitive: per-entry extraction would require re-opening and re-scanning the archive every time, which is O(N²) reads (and, for tar.gz, O(N²) full gzip decompressions). To avoid this, tar formats implement `SequentialExtractor` and phase B switches to a single-pass loop that opens the archive once, walks every entry in order, and uploads each one synchronously before reading the next header. Resume support remains intact: indices already covered by the checkpoint are read and discarded so the underlying tar reader stays in sync.

## R2 storage layout

```
assets/{assetId}/{filename}                       # Single-file asset (unchanged)
assets/{assetId}/_archive/_checkpoint.json        # Resume checkpoint
assets/{assetId}/_archive/_entry_list.jsonl       # Entry list (during extraction, deleted on completion)
assets/{assetId}/_archive/_manifest.jsonl          # Final file manifest
assets/{assetId}/_archive/_manifest_chunks/       # Manifest chunks (during extraction)
assets/{assetId}/files/{path}                     # Extracted files
```

A version's job writes the same tree under `assets/{assetId}/v/{versionId}/` and reports to its own job ID, not the asset's (ADR-005, amendment 2026-11-05).

A file stored as gzip carries its uncompressed size in the object metadata `original-size`, which delivery uses to answer a `Range` request with 206. A file extracted before that metadata existed answers a `Range` request with 200 and the whole content, which HTTP allows. Uploading its archive again adds the size. A range that starts more than 64 MiB into a file stored as gzip also gets 200 and the whole content (ADR-000).

### Manifest format (`_manifest.jsonl`)

```jsonl
{"path":"tiles/0/0/0.pbf","size":1234,"contentType":"application/x-protobuf","hash":"md5:a1b2c3..."}
{"path":"tileset.json","size":456,"contentType":"application/json","contentEncoding":"gzip","hash":"md5:d4e5f6..."}
```

Each entry includes an MD5 hash (`md5:<hex>`) of the uncompressed file content, computed during extraction via `io.TeeReader`. MD5 was chosen for consistency with R2/S3 ETags, which are MD5-based — this allows the file list API to return a unified hash format for both single-file assets (ETag) and archive-extracted files (manifest hash). The hash is used by the CLI `file sync` command for diff-based synchronization.

JSONL allows streaming read/write without loading all entries into memory.

## Asset status lifecycle

Archive assets follow a state machine driven by the extraction container's progress reports:

```
upload
  │
  ▼
pending ──── container reports "running" ────▶ extracting
                                                  │
                                    ┌──────────────┼──────────────┐
                                    ▼                             ▼
                                  ready                        failed
                            (container reports            (container reports
                              "completed")                   "failed")
```

A zip that can be read from the original goes to `ready` when its extraction
fails, not to `failed`.

| Status | Meaning | Trigger |
|---|---|---|
| `pending` | Archive uploaded, waiting for extraction container to start | Asset upload (direct or presigned) |
| `extracting` | Container is running, files are being extracted to R2 | Container POST `/api/internal/jobs/:id/status` with `status: "running"` |
| `ready` | Files are accessible via `/files/:id/*path`: extraction is complete, or its last run failed on a zip that can be read from the original ([ADR-018](./018-servable-on-arrival.md)). Only a completed extraction sets `fileCount` | Container POST with `status: "completed"`, or a failure as below on such a zip |
| `failed` | Extraction failed (timeout, corrupt archive, etc.), and the archive is not a zip that can be read in place | Container POST with `status: "failed"`, or the cleanup job when the retries run out |

Non-archive assets (single files) have no `status` field — they are immediately accessible after upload. Neither has an archive uploaded with extraction skipped.

## API changes

### New public endpoints (`/api/v1`)

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/assets/:id/files` | File list (NDJSON stream, `?prefix=` filter) |
| `GET` | `/api/v1/jobs/:id` | Job progress |
| `POST` | `/api/v1/jobs/:id/retry` | Restart a stalled job |

### New internal endpoints (`/api/internal`)

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/internal/jobs/:id/status` | Container → Worker status update |

### Modified endpoints

| Method | Path | Change |
|---|---|---|
| `GET` | `/api/v1/assets/:id` | Added `type`, `status`, `archiveFormat`, `fileCount`, `extractedSize`, `jobId` fields |
| `GET` | `/files/:id/*path` | Subpath routing for extracted archive files |

## Alternatives considered

### Node.js container
Rejected because: no `archive/zip` equivalent with Central Directory support, heavier Docker images, worse concurrency primitives for this workload.

### Cloud Run Jobs instead of Cloudflare Containers
Kept as a fallback for 100GB+ archives where Cloudflare Container limits may be reached. The Go code is portable — only the R2 endpoint configuration changes.

### KV for checkpoints
Rejected because: using R2 keeps the container self-contained (S3 API only, no Worker API needed for checkpoint reads/writes).

### Full-file download for ZIP
Rejected because: Range request adapter enables Central Directory reading with minimal bandwidth. For a 10GB ZIP, only a few KB are read to list all entries.

## Cloudflare Containers integration

The extraction container runs on Cloudflare Containers (Durable Object-based). Key implementation details:

### Container class (Worker side)

`ArchiveExtractorContainer` extends `Container` from `@cloudflare/containers`. Environment variables (R2 credentials, asset info) are passed via JSRPC method `startExtraction()`, which sets `this.envVars` before calling `this.start()`.

- `enableInternet = true` — required for the container to access R2 S3 API and Worker API
- `sleepAfter = "5m"` — container sleeps after 5 minutes of inactivity
- `image_build_context` in `wrangler.toml` is required so Docker receives the full source directory, not just the Dockerfile

### Extraction queue (Cloudflare Queues)

Extraction is decoupled from the upload request via Cloudflare Queues (`reearth-serve-extraction`):

1. Archive uploaded → Worker creates job (pending) → enqueues extraction message to `EXTRACTION_QUEUE`
2. Queue consumer (`worker/extraction/handler.ts`) receives message → calls `containerLauncher.launchArchiveExtractor()` via JSRPC
3. Container starts → Go binary runs extraction → reports `running` and `completed`/`failed` via `POST /api/internal/jobs/:id/status`
4. Cron (every 10 min) re-enqueues pending/failed jobs as a safety net

Queue configuration:

| Setting | Value | Rationale |
|---|---|---|
| `max_concurrency` | 5 | Controls parallel extractions within `max_instances: 10` |
| `max_batch_size` | 1 | Each extraction is independent |
| `max_retries` | 3 | Retry on transient container start failures |
| `dead_letter_queue` | `reearth-serve-extraction-dlq` | Captures messages that fail after all retries |

This ensures that even with many simultaneous uploads, container starts are throttled and won't exceed capacity.

### R2 S3 API compatibility (Go)

AWS SDK Go v2 has compatibility issues with R2's S3 API:

| Issue | Solution |
|---|---|
| CRC32 checksum validation | Set `RequestChecksumCalculation` and `ResponseChecksumValidation` to `WhenRequired` |
| Content-Length required on PUT | Pass explicit `contentLength` parameter; use S3 multipart upload for gzip-compressed files where size is unknown upfront |

For gzip-compressed files, the container uses S3 multipart upload (10MB parts) to stream data without buffering the entire file in memory. Uncompressed files use the size from the ZIP Central Directory directly.

### Container logs

The Go binary writes logs to `assets/{assetId}/_archive/_log.txt` in R2 via `log.SetOutput(io.MultiWriter(os.Stderr, logBuf))`. The log is stored before the final report, for completed and for failed runs, so it ends there. The report is what makes the Worker remove the files of an asset that was deleted meanwhile, and nothing stored after it would be removed. A log that cannot be written does not change how the run ends. A log over 2 MiB keeps only its first and last 1 MiB (ADR-010). Retrieve with:

```bash
npx wrangler r2 object get reearth-serve/assets/{assetId}/_archive/_log.txt --pipe
```

### Container deployment

- Before keeping unchanged containers, CI checks fresh history. Each application needs one completed rollout since the last full CI deploy, started within 30 minutes of it. The record expires after seven days. Manual deploys and the next CI deploy request replacement.
- The job checks all applications while any rollout is unfinished, for up to 20 minutes. A reverted, replaced, second or timed-out rollout fails the job. Once none is pending, the job warns if a rollout is still missing after two minutes, or at once if access is denied.
- Docker build cache: `image_build_context` must point to the source directory for Docker to detect file changes

## Consequences

- Archives up to ~50GB / ~500K files can be processed with resume support
- The extraction container is independently testable via `MemoryStorage` mock
- Path normalization handles Windows-created archives transparently
- Compressible files (JSON, GeoJSON, CSV, etc.) are gzip-compressed before upload, saving storage and transfer costs
- Cron trigger re-starts failed/stalled jobs every 10 minutes

## Follow-up (2026-12-25): more formats, and reading before extraction

**Formats.** The extractor unpacks zip, tar, tar.gz and tar.bz2. With
`ACCEPT_MORE_ARCHIVE_FORMATS=true` on the Worker, uploads named `.7z`,
`.tar.xz`, `.txz`, `.tar.zst` or `.tzst` are archives too. All of them except
zip use the sequential single pass described above. A 7z file keeps its
directory at its end, so its headers are read with range requests first, and
its folders are then decoded in order. ADR-018 §2 lists the 7z features that
are refused. The caps of ADR-010 apply to every format.

**`ready` no longer means "extracted" for every archive.** ADR-018 lets Serve
list and read an archive from its original:

- A zip is served that way from the moment its upload completes until its
  extraction finishes. If the extraction fails, it stays `ready` and is still
  served from the original, as long as it can be read in place.
- The other formats behave as this ADR describes, unless
  `SERVE_ALL_ARCHIVES_ON_ARRIVAL` is on. They then follow the same rule as zip.
- After extraction, a path with no extracted file answers `404`, unless
  `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` is on.

**A step before Phase A.** When either of those two settings is on, the Worker
starts the extractor with `ARCHIVE_INDEX=true`. For an archive that is not a
zip, the job first writes an index of it, and reports the index with a
`running` status update so that the archive can be read while it is extracted.
The step adds two objects to the storage layout:

```
assets/{assetId}/_archive/container.v2   # Index of an archive that is not a zip
assets/{assetId}/_archive/pack.v1        # Repacked contents, only when the original cannot be read from the middle
```

The step is tried at most twice per job. If it fails, the extraction goes on
without an index. An archive can hold as much compressed data in `pack.v1` as in
its extracted files, so repacking takes storage as well as time.
