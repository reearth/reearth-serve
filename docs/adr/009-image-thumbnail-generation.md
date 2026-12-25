# ADR-009: Image Thumbnail Generation

- **Status:** Proposed
- **Date:** 2026-05-19
- **Deciders:** @rot1024

## State of the code (2026-12-24)

Generation and delivery are built and running. The sections below describe
what is built. Anything marked "Not built" is still open.

| Part | State |
|---|---|
| Storage layout, four sizes, WebP (§1, §2) | Built |
| Queue, in-process path and container path (§4) | Built |
| Delivery by path and by `?thumb=`, 404 when missing (§5) | Built, and in the CLI as `file thumb` |
| Small GIF sources (§2) | Gap: a GIF within the in-process limits fails, because that path has no GIF decoder |
| `hasThumbnails` marker (§3) | Not built |
| Regeneration endpoint (§7) | Not built, so a failed generation is not repaired |
| Thumbnails in storage usage (§6) | Not built |
| Thumbnails on the Node runtime | Not built. The WebP codecs need a bundler |
| Web UI, metrics, AVIF, HEIC (phases 5 to 7) | Not built |

### What accepting this ADR commits us to

1. Every uploaded JPEG, PNG, WebP or GIF gets up to four WebP files at upload
   time, whether or not anyone looks at them. No thumbnails on first request.
2. The names `xs`, `sm`, `md`, `lg`, their pixel sizes, `_thumbs/{size}.webp`
   and `?thumb=` are a public contract. Changing a size means regenerating.
3. A missing thumbnail is a 404. The original is never sent in its place.
4. Two generators, one in the Worker and one in a container with libvips, kept
   in step.
5. Counting thumbnails in the workspace's storage usage (§6).
6. Fixing the GIF gap and building the regeneration endpoint (§7). Until it
   exists, there is no repair for a failed or outdated thumbnail.

It does not commit us to the marker, the web UI, metrics, AVIF or HEIC. Each
can be dropped or decided later.

**One choice to make while accepting.** This ADR first gave an asset-ID URL a
five-minute lifetime for thumbnails. The code does not do that: it sends
`immutable` for a year, except under a delivery token, and ADR-013 A2 records
that as the rule. After an overwrite
or a change of active version, a browser that has the old thumbnail keeps it.
Files at the same kind of URL are revalidated on each use. The options are to
keep the long cache and ask callers to pin the version ID, or to revalidate at
asset-ID URLs and keep `immutable` at version-ID URLs. **Recommended:**
revalidate, and add an `ETag` so that an unchanged thumbnail answers `304`.
Other files work this way. Thumbnails have no `ETag` today, so without one each
use would download the image again. The thumbnail row in ADR-013 A2 changes
with it.

## Context

Re:Earth Serve hosts user-uploaded image assets (photographs, screenshots, map captures, orthophoto previews, user-supplied icons for Cesium billboards, etc.). Consumers — the Web UI asset browser, the Re:Earth Visualizer asset picker, CesiumJS billboard rendering, and external integrations — need lightweight previews. Returning the full-resolution original for every grid tile or every billboard is wasteful at best and a hard correctness problem at worst (see "Cesium billboard constraints" below).

### Generation-strategy options considered

Four shapes were evaluated. Each cell in the table answers "what does sustained traffic against a public asset URL cost / how does it behave?"

| Option | Per-request CPU/$ | First-request latency | Storage | Failure mode under burst |
|---|---|---|---|---|
| **A. Cloudflare Images / Resizing** | Billed per request | Low | None | Cost runs away — no upper bound |
| **B. Worker WASM, no cache** | 100–500 ms CPU every hit (~$0.02 per million CPU-ms) | ~200–800 ms | None | CPU bill and origin load both unbounded; 128 MiB limit risks OOM on large photos |
| **C. On-the-fly via Container (sync), with R2 write-back cache** | Generation once per (asset×size), then zero | ~2–6 s cold start + resize on first hit; ms thereafter | Grows with actual demand | Stampede on cold key (multiple concurrent first-hits → multiple container invocations) unless lock added |
| **D. Pre-generate at upload time, static R2 delivery** | Zero | Zero (or 404 during generation window) | Grows with every uploaded image, even if never viewed | Bounded — generation runs once per version regardless of traffic |

**Why D for this codebase:**

- **Predictable latency.** Cesium billboard rendering and asset-grid UIs both need consistent sub-100 ms response. Option C's first-request cold start (Container boot ~2–5 s) is visible to end users and shows up at unpredictable times — exactly when an asset becomes newly popular.
- **Stampede risk in C.** Without a per-key lock (Durable Object or KV-based mutex), N concurrent first-requests for the same uncached thumbnail spawn N container invocations. Building stampede protection is non-trivial and is a separate failure surface from the generation itself.
- **We already have the bytes.** At upload time the source is in-process. Decoding once and producing all four sizes in a single pass is the cheapest possible generation moment. Deferring it discards that locality.
- **Demand is high for uploaded images.** Re:Earth Serve hosts assets users actively use in scenes — most uploads are viewed at least once, often at multiple sizes (UI grid + scene billboard + detail panel). The "save work on never-viewed assets" argument that favors C is weaker here than in, say, a generic CDN-cache scenario.
- **Storage cost is small.** Four WebP thumbnails for a typical 2 MB JPEG total ~30–80 KB — under 4% overhead. R2 storage is cheap relative to the operational cost of cold-start latency.

**Where C would win and we should revisit:**

- If we add a *parameterized* dimension (e.g. arbitrary `?w=` width). Pre-generating an unbounded set is infeasible; C with a cache becomes the only sane option.
- If telemetry shows a long tail of uploaded assets that are never viewed (lazy generation saves real work).
- If a particular transform is very expensive (e.g. AVIF encode is 10× WebP) and view rate is low — generate the cheap formats eagerly, defer expensive ones to C.

A **hybrid (D + C)** is therefore the natural endgame: fixed-size WebP thumbnails are pre-generated (D), and any future dimension-on-demand feature (e.g. `?w=...`) uses C with R2 write-back. This ADR commits to D for the four fixed sizes; C is left open for future parameterized transforms.

Thumbnails are also a presentation-layer concern tightly coupled to the parent asset's lifecycle (re-generate on new version, delete with parent), which fits Serve's domain regardless of strategy.

### Cesium billboard constraints

A primary downstream consumer is CesiumJS billboards in Re:Earth Visualizer. Cesium packs billboard images into a `TextureAtlas` whose size is bounded by `gl.MAX_TEXTURE_SIZE`. Exceeding it manifests as black squares — particularly on mobile where the limit is often 2048 or 4096 (vs 8192–16384 on desktop). See [Cesium issue #6477](https://github.com/CesiumGS/cesium/issues/6477).

Practical packing capacity at 64 px per image (≈85% efficiency, 1 px borders):

| Atlas limit | Unique billboard images |
|---|---|
| 2048 (older mobile) | ~800 |
| 4096 (modern mobile) | ~3000 |

At 128 px per image the corresponding numbers are ~200 and ~700. User-generated billboard icons in PLATEAU-style deployments routinely reach hundreds of unique images, which is why 64 px is a first-class size, not an edge case.

### Where to put thumbnails: storage layout

The repository already has a precedent for "files derived from a parent version, stored under that version" — archive extraction writes entries under `assets/{id}/v/{vid}/_archive/...` (see `core/asset/usecase/shared.ts`, `versionArchivePrefix`). Treating thumbnails the same way avoids:

- A new `Asset` record per parent (no ID reservation needed, no listing filter needed).
- An extension to the `AssetType` enum (currently `"file" | "archive"`, which is on a different axis from ADR-006's `uploaded | derived | composite | external`).
- Bespoke lifecycle handling — deleting a parent version's R2 prefix removes thumbnails automatically.

The tradeoff is that thumbnails are not independently versioned, but they don't need to be: a thumbnail is always derived from exactly one parent version, and never edited independently.

ADR-006 (DerivedAsset) remains the long-term model for genuinely independent derived data (FGB, COG, tile sets). Thumbnails are explicitly *not* that case — they're a fixed-cardinality presentation artifact, more like archive entries than like a converted dataset.

### Generation runtime

Workers' 128 MiB memory limit handles small images comfortably; a 30 MB DSLR JPEG decodes to ~200 MB of raw pixels and will OOM. The repository already offloads heavy work to Cloudflare Containers (Go) via `container/archive-extractor` (ADR-001, ADR-008). The same pattern applies here.

### Event trigger

ADR-007 (webhooks and event log) is proposed and not built. Rather than block on that, thumbnail generation is enqueued directly from the upload code paths (`upload.ts`, `upload-version.ts`, `complete-upload-session.ts`), mirroring how archive extraction is enqueued. When ADR-007 lands, the trigger can migrate to event subscription without changing the generation pipeline itself.

## Decision

### 1. Storage layout

Thumbnails are stored under the parent version's R2 prefix:

```
assets/{parentId}/v/{versionId}/_thumbs/xs.webp   (64 px)
assets/{parentId}/v/{versionId}/_thumbs/sm.webp   (128 px)
assets/{parentId}/v/{versionId}/_thumbs/md.webp   (512 px)
assets/{parentId}/v/{versionId}/_thumbs/lg.webp   (1280 px)
```

A first upload has no version row (ADR-005), so its thumbnails are under `assets/{parentId}/_thumbs/`. The key helpers are `versionThumbKey` and `legacyThumbKey` in `core/asset/usecase/shared.ts`.

No `AssetType` enum change. No new asset records. No ID reservation. Delivery finds out whether a thumbnail exists by reading the object.

### 2. Sizes and format

Four fixed sizes, long-edge basis, aspect ratio preserved, never upscaled. A size is skipped when the original's long edge is not larger than it. `xs` is the exception: it is always written, at the original's own dimensions when the original is 64 px or smaller, so every supported image has at least one thumbnail.

| Name | Long edge | Primary use | Cesium billboard suitability |
|---|---|---|---|
| `xs` | 64 px | Dense billboard icons, user-supplied billboard images | **Recommended for all billboards** (~800 unique on 2048 atlas, ~3000 on 4096) |
| `sm` | 128 px | Sparse billboards, list icons | OK for ≤~150 unique images; safer on desktop than mobile |
| `md` | 512 px | Card grid in Web UI (Retina 2× of ~256 px display) | Not for billboards — atlas exhaustion likely |
| `lg` | 1280 px | Lightbox / detail preview | Not for billboards |

WebP only in the initial release. Quality target: 80 (Cesium-billboard sizes `xs`/`sm`) and 85 (`md`/`lg`).

Source formats: JPEG, PNG, WebP, and GIF (first frame only, and today only for a GIF large enough to go to the container, see §4). The uploaded file's content type decides. Images inside an archive get no thumbnails. Other formats (HEIC, AVIF as input, RAW, TIFF) are not enqueued, so they produce no thumbnails and no log entry. The client falls back to the parent file or a placeholder. AVIF *output* and HEIC *input* are deferred to a later phase.

### 3. Marker on version metadata

**Not built.** The proposal is a `thumbnails: { generatedAt, sizes }` field on the version record, set when generation succeeds, so that a client holding the metadata can skip a request that would be a 404. It belongs in the system-owned `meta`, not in `userMeta`: a caller replaces `userMeta` as a whole (ADR-005) and would erase it.

### 4. Generation pipeline

Queue `reearth-serve-thumbnail` (producer and consumer in `wrangler.toml`), three retries, then a dead-letter queue.

Enqueue trigger: the uploads in `core/asset/usecase/{upload,upload-version,complete-upload-session}.ts` when `contentType` is `image/jpeg`, `image/png`, `image/webp` or `image/gif`. Enqueueing is best effort: a queue error is logged and the upload succeeds.

Consumer dispatch logic:

```
size ≤ 4 MiB and width × height ≤ 6 MP   → Worker in-process (jSquash)
otherwise                                → Cloudflare Container (Go + libvips)
```

Decode memory follows pixel count, not file size. RGBA costs 4 bytes per pixel and the Worker pipeline holds about three copies at peak (decoder WASM heap, JS `ImageData`, resize WASM heap). The original rule assumed a 20 MiB file decodes to under 120 MiB; in practice a 4 MB, 12 MP phone JPEG peaks near 150 MiB and exceeds the 128 MiB isolate limit. The consumer therefore reads the dimensions from the image header (`core/thumbnail/dimensions.ts`) and sends anything over 6 MP, or with an unreadable header, to the container. Both thresholds are constants in `core/thumbnail/handler.ts`. The pixel limit applies only when `ContainerLauncher.thumbnailGeneratorAvailable` is true; a runtime without the container (Node, or a Worker missing the binding or R2 credentials) keeps every image up to 4 MiB in-process rather than failing it. A larger one fails there. The size is that of the stored object, and it bounds the decode time: a PNG of 3 MiB can unpack to 3 GiB, which took 2 seconds, and the limit was 20 MiB before.

**Worker path** (`core/thumbnail/`):
- Packages: `@jsquash/jpeg`, `@jsquash/png`, `@jsquash/webp`, `@jsquash/resize`.
- Decode once, then resize from the largest size down, each step from the previous result, encode each to WebP and write it under `_thumbs/`.
- A JPEG with more than 100 scans gets no thumbnails, as in the container, and is not sent there. A JPEG over 4 MiB goes to the container before its scans are counted; the container refuses it, and the message ends in the dead-letter queue. Its size does not bound the decode time, because the decoder goes over the whole image once per scan.
- No GIF decoder. A GIF of at most 4 MiB and 6 MP is sent to this path, fails, and ends in the dead-letter queue. It needs to go to the container instead.

**Container path** (`container/thumbnail/`):
- Go and libvips through `govips`. libvips streams JPEG/PNG decode with bounded memory.
- Follows `archive-extractor`'s shape: Dockerfile and a `[[containers]]` binding in `wrangler.toml`, on `standard-1` with at most 20 instances.
- The queue consumer calls the container through a Durable Object and waits for the answer. The container reads the source and writes the thumbnails itself.
- **Credentials.** On Cloudflare the container holds no object store key. The Worker signs one GET URL for the source and one PUT URL for each of the four sizes, valid for 15 minutes, the longest a queue consumer may run, and sends them in the request. The container never logs or returns them. A request with some of the URLs missing answers 400. A request with none makes the container use its `OBJECT_STORE_*` settings, which is how it runs off Cloudflare (ADR-012).
- **Accepted formats.** The first bytes must be those of a JPEG, PNG, WebP or GIF. The declared type is not used. The format read from the bytes names the libvips loader, so libvips does not search for one. `VIPS_BLOCK_UNTRUSTED=1` in the image also makes libvips refuse the loaders it marks as unsafe for untrusted input.
- **Limits.** The source is at most 256 MiB and 16383 × 16383 pixels, the largest canvas WebP allows. Pixels are checked from the header, before any are decoded. Only the first frame of an animation is decoded, so the frame count does not multiply the pixels. In local runs with 4 GiB, the memory of `standard-1`, images of that size used up to 3.2 GiB, file cache included. A JPEG has at most 100 scans, because each one makes the decoder go over the whole image again. Encoders write about ten.
- **One pass per size.** Each size is made from the pixels of the one before it. libvips does not compute an image until it is written, so the container first copies a resized image into memory. Without that, every smaller size repeated the work of all the larger ones.
- **Time.** A run may take 10 minutes, which leaves some of the consumer's 15 for the start of the container. Reading the source may take 3 of them. A read or a write that is cut off answers 500, and an image that takes too long answers 422. A libvips call cannot be stopped, so one that still goes on 10 seconds later ends the process as well. The same happens when the caller is gone. An instance serves one asset or version, and the next request starts it again. The Worker does not stop a container as idle while it waits for a run.
- **Metadata.** A thumbnail keeps the orientation tag of its source, and no other EXIF, no XMP and no colour profile.
- **Answers.** A source over a limit or in another format, or one that takes too long, answers 422 with `{"ok":false,"permanent":true,"error":"…"}`. Every other failure answers 500. The consumer treats both as an error today: it retries after one, two and four minutes, and then the message goes to the dead-letter queue.
- The image runs as uid 65532.

**During a rollout** the Worker and the container image change at different times. Either order gives the right thumbnails or an error that is retried:

| Worker | Container | Result |
|---|---|---|
| Signs URLs | Older image, started with keys in its environment | It ignores the URLs and uses its keys. Correct thumbnails |
| Signs URLs | Older image, started without keys | Answers 500 because no object store is configured. Retried. The three retries span seven minutes, and a container rollout takes one to two |
| Older, sends keys and no URLs | New image, started with those keys | It uses the keys. Correct thumbnails |
| Older, sends keys and no URLs | New image that is already running without keys | Answers 500 because no object store is configured. Retried without a delay, so a job can use up its attempts and go to the dead-letter queue. This needs a rollback of the Worker within minutes |

### 5. Delivery

Two access patterns are supported, both resolving to the same R2 objects under `_thumbs/`.

#### 5a. Canonical path

```
GET /files/:assetId/_thumbs/:size.webp
GET /files/:versionId/_thumbs/:size.webp
```

`:size` is `xs`, `sm`, `md` or `lg`. The first form follows the active version, the second pins one version, as for any file. The route in `core/file/handler.ts` applies the asset's access mode (ADR-014) before it reads the thumbnail. A thumbnail response is a whole small file: it carries no `ETag` and does not answer `Range`.

#### 5b. Query-parameter override on the original asset URL

```
GET /files/:assetId/:filename?thumb=xs
GET /files/:versionId/:filename?thumb=md
```

Adding `?thumb=xs|sm|md|lg` to *any* existing file URL returns the thumbnail instead of the original. This lets consumers that already hold an asset URL (Re:Earth Visualizer scene definitions, embedded references in external systems, hardcoded URLs in user content) opt into thumbnails without URL rewriting.

Behavior:
- The query parameter is read before the file path. When present, it wins over the path, the thumbnail of the resolved version is served, and `Content-Type` is `image/webp`.
- Invalid values (`?thumb=foo`, `?thumb=2xl`) → 400.
- The filename in the URL is not checked. The ID is resolved and the access mode applied as for the original, so the parameter reaches nothing the caller could not already read.
- Query string is included in the CDN cache key (Cloudflare default behavior, no extra config needed).

#### Cache headers

`Cache-Control: public, max-age=31536000, immutable` at both URL forms (`thumbnailCacheControl` in `core/file/caching.ts`). A protected asset gets `private` in place of `public`. Under a delivery token, an asset-ID URL revalidates and the lifetime never exceeds the token's. The long cache at asset-ID URLs is the choice raised at the top of this ADR.

#### Fallback policy

When a thumbnail does not exist (generation pending, in flight, source format unsupported, or non-image asset), both access patterns return **404**. The UI is responsible for fallback to a placeholder or the original asset.

Rationale for strict 404 over silent fallback to the original:
- A caller asking for a 64 px thumbnail does not want a 30 MB original served as the response — that defeats the point.
- The 404 is cacheable for 30 seconds, so retries during generation don't hammer the origin.
- The marker of §3, once built, would let clients avoid the round trip when they have the metadata.

### 6. Lifecycle

- **Parent version created** → enqueue generation for matching content types.
- **Parent version deleted** → `_thumbs/` prefix is deleted with the rest of the version's R2 prefix (existing behavior, no change needed).
- **Parent asset deleted** → entire asset prefix removed, including thumbnails.
- **Storage usage** (ADR-004) accrues thumbnails to the same workspace as the parent. **Not built:** today only the uploaded file is counted.

### 7. Regeneration

**Not built.** `POST /api/v1/assets/:id/versions/:vid/thumbnails` generates the thumbnails of one version again, idempotently. It starts work on demand, so it needs the `update_asset` permission. A first upload has no version ID to put in this URL until the ADR-005 amendment on version 0 is built. Useful when:

- Source format support is added (HEIC, AVIF input).
- A new size is introduced and needs backfill.
- A generation previously failed.

A bulk regeneration mode (across all versions / all image assets) is deferred until concrete need.

## Consequences

### Positive

- Per-thumbnail cost is bounded: one generation per uploaded version, regardless of subsequent traffic.
- Delivery does no image work: a request is a plain storage read.
- Worker / Container split keeps small images fast (no cold start) while large images get the memory they need.
- No new `Asset` records, no enum changes, no ID reservation — minimal blast radius on existing code.
- `_thumbs/` mirrors `_archive/` — pattern consistency with the existing codebase.
- Cesium billboard correctness: `xs` (64 px) directly addresses the atlas-exhaustion / black-square failure mode on mobile.

### Negative

- Four sizes are baked in. Adding a fifth requires backfill via the regeneration endpoint.
- Thumbnails cannot be independently versioned or accessed across versions — acceptable for this use case.
- AVIF / HEIC deferral means clients without WebP support (rare in 2026) get no thumbnail.
- Container cold start (a few seconds) hits the first large-image upload after idle. Acceptable because generation is async.

## Implementation Plan

| Phase | Deliverable | State |
|---|---|---|
| 1 | Key helpers. Delivery by path and by `?thumb=` in `core/file/handler.ts`, and the 404 | Built |
| 2 | `reearth-serve-thumbnail` queue, with a producer in the three upload paths | Built |
| 3 | In-process generator (`core/thumbnail/`) with jSquash, all four sizes | Built, except GIF and the marker |
| 4 | Container generator (`container/thumbnail/`) with libvips, for sources over 4 MiB or 6 MP | Built |
| 5 | Web UI: thumbnails in the asset list and detail, with fallback | Not built |
| 6 | Regeneration endpoint. Metrics: success rate, generation latency, size distribution | Not built |
| 7 | AVIF output, HEIC input. Re-evaluate sizes against real corpus | Not built |

## Notes on local development

jSquash WASM modules are imported via relative path
(`../../node_modules/@jsquash/.../<file>.wasm`) because the packages don't
expose those files in their `exports` field. `vite.config.ts` lists the
`@jsquash/*` packages in `ssr.noExternal` and `optimizeDeps.exclude` so
Vite's dep-optimizer does not rewrite them to `file://` URLs (which Workers
cannot fetch). In production wrangler bundles the `.wasm` files directly.

In `wrangler dev`, JPEG/WebP source decode currently works end-to-end but
the PNG codec throws inside the WASM runtime on first decode. The same
code path works in production builds; the dev breakage appears to be
specific to Vite's WASM handling for that one codec. The E2E test uses a
JPEG source to keep dev verification reliable, so no automated test covers
PNG decoding.

## Related ADRs

- [ADR-001](./001-archive-extraction.md) — Archive extraction (`_archive/` prefix, Container precedent)
- [ADR-004](./004-storage-usage-tracking.md) — Storage usage accounting
- [ADR-005](./005-asset-versioning.md) — Asset versioning
- [ADR-006](./006-derived-asset-and-asset-edge.md) — Derived assets (consciously not used here; see §1)
- [ADR-007](./007-webhooks-and-event-log.md) — Event log (future trigger migration)
- [ADR-008](./008-extractor-capacity.md) — Container capacity sizing
