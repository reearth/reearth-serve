# ADR-009: Image Thumbnail Generation

- **Status:** Accepted (2026-12-26). The web UI, metrics, AVIF and HEIC (phases 5,
  6b and 7) are not built and not part of what is accepted
- **Date:** 2026-05-19
- **Deciders:** @rot1024

## State of the code (2026-12-24)

Generation, delivery, repair and the marker are built. The sections below
describe what is built. Anything marked "Not built" is outside this decision.

| Part | State |
|---|---|
| Storage layout, four sizes, WebP (§1, §2) | Built |
| Marker: the sizes that exist, on the version or first upload (§3) | Built |
| Queue, in-process path and container path (§4) | Built |
| GIF and animated WebP (§2, §4) | Built in the container. Without one they get no thumbnails |
| Delivery by path and by `?thumb=`, 404 when missing (§5) | Built, and in the CLI as `file thumb` |
| Revalidation at asset-ID URLs, `ETag` and `304` (§5) | Built |
| Regeneration, with limits (§7) | Built, and in the CLI as `file thumb --regenerate` |
| Thumbnails on the Node runtime | Built. Small images in the server. Larger ones, GIFs, and WebP other than plain lossy in a container when there is a launcher (ADR-012 §7) |
| Web UI, metrics, AVIF, HEIC (phases 5 to 7) | Not built |

Nothing this ADR decides is left to build.

### What accepting this ADR commits us to

1. Every uploaded JPEG, PNG, WebP or GIF gets up to four WebP files at upload
   time, whether or not anyone looks at them. No thumbnails on first request.
2. The names `xs`, `sm`, `md`, `lg`, their pixel sizes, `_thumbs/{size}.webp`
   and `?thumb=` are a public contract. Changing a size means regenerating.
3. A missing thumbnail is a 404. The original is never sent in its place.
4. Two generators, one in the Worker and one in a container with libvips, kept
   in step.
5. Storage usage counts uploaded bytes only. Thumbnails are not in it (§6).
6. A failed or outdated thumbnail is repaired by asking for it again (§7). That
   starts work on demand, so it is limited per version and per project.
7. A thumbnail at an asset-ID URL is revalidated on every use, like any other
   file there (§5).

It does not commit us to the web UI, metrics, AVIF or HEIC. Each can be
dropped or decided later.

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

ADR-015 is the model for converted data (FGB, COG, tile sets). Thumbnails are explicitly *not* that case: they are a fixed-cardinality presentation artifact, more like archive entries than like a converted dataset. They keep the rules of this ADR.

### Generation runtime

Workers' 128 MiB memory limit handles small images comfortably; a 30 MB DSLR JPEG decodes to ~200 MB of raw pixels and will OOM. The repository already offloads heavy work to Cloudflare Containers (Go) via `container/archive-extractor` (ADR-001, ADR-008). The same pattern applies here.

### Event trigger

ADR-007 (webhooks and event log) was not built when this was decided. Rather than block on that, thumbnail generation is enqueued directly from the upload code paths (`upload.ts`, `upload-version.ts`, `complete-upload-session.ts`), mirroring how archive extraction is enqueued. The event log and webhooks exist now, and the trigger has not changed. Nothing inside Serve can subscribe to events, because ADR-007 leaves out queues for system consumers. Events would also miss some images: assets without a project write no events but do get thumbnails.

## Decision

### 1. Storage layout

Thumbnails are stored under the parent version's R2 prefix:

```
assets/{parentId}/v/{versionId}/_thumbs/xs.webp   (64 px)
assets/{parentId}/v/{versionId}/_thumbs/sm.webp   (128 px)
assets/{parentId}/v/{versionId}/_thumbs/md.webp   (512 px)
assets/{parentId}/v/{versionId}/_thumbs/lg.webp   (1280 px)
```

The original upload is stored under the asset's own prefix, whether or not it has a version 0 ID (ADR-005), so its thumbnails are under `assets/{parentId}/_thumbs/`. Its queue messages and its limits (§7) name the asset and no version. The key helpers are `versionThumbKey` and `legacyThumbKey` in `core/asset/usecase/shared.ts`.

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

Source formats: JPEG, PNG, WebP, and GIF. An animated GIF or WebP gives its first frame, and only the container can read one (§4). The uploaded file's content type decides whether thumbnails are made, and the bytes decide how they are decoded. An archive gets no thumbnails, and neither do the images inside it or an image stored with a `Content-Encoding`. Other formats (HEIC, AVIF as input, RAW, TIFF) are not enqueued, so they produce no thumbnails and no log entry. The client falls back to the parent file or a placeholder. AVIF *output* and HEIC *input* are deferred to a later phase.

### 3. Marker on version metadata

A successful generation writes `thumbnails: { generatedAt, sizes }`, so that a client holding the metadata can skip a request that would be a 404. `sizes` lists what was written, smallest first: a small source has fewer than four. Asset and version responses show the field. Without it, thumbnails were never generated, failed, or predate the marker; regenerating (§7) fills it in.

It is in the system-owned `meta` of the version row, or of the asset row for the original upload, where version 0 shows it too, and not in `userMeta`: a caller replaces `userMeta` as a whole (ADR-005) and would erase it. A caller cannot set it.

The write (`adapters/sql/thumbnails.ts`) sets this one key in SQL and leaves the rest of `meta` as it is, and it never creates a row. It runs last. If it finds no row, the version or asset was deleted during the generation, and the thumbnails just written are removed again (§6).

### 4. Generation pipeline

Queue `reearth-serve-thumbnail` (producer and consumer in `wrangler.toml`), ten retries, then a dead-letter queue.

Enqueue trigger: the uploads in `core/asset/usecase/{upload,upload-version,complete-upload-session}.ts` when `contentType` is `image/jpeg`, `image/png`, `image/webp` or `image/gif`. Enqueueing is best effort: a queue error is logged and the upload succeeds. Regeneration (§7) is the other producer.

Consumer dispatch logic (`core/thumbnail/plan.ts`):

```
GIF, or WebP that is not plain lossy         → Cloudflare Container (Go + libvips)
size ≤ 4 MiB and width × height ≤ 1024²      → Worker in-process (jSquash)
size ≤ 256 MiB and width × height ≤ 16383²   → Cloudflare Container
otherwise                                    → no thumbnails
```

**What the Worker decodes is set by memory.** An isolate has 128 MiB, and the API runs in the same one. WASM memory never shrinks, so each codec keeps the size of the largest image it has seen. With every codec kept loaded, random pixels took 100 to 128 MiB at 1400 × 748 (about 1 MP), 136 to 164 MiB at 2 MP and about 300 MiB at 6 MP, for the codecs, the pixels and the source together. That is too much even at 1 MP. The Worker therefore does two things: it takes at most 1024² pixels and 4 MiB, and it starts a decoder for each image and drops it afterwards. With both, about 75 MiB stay in the resizer and the encoder, and an image adds up to 25 MiB while it is decoded. A decoder that fails does not free its memory, so dropping it also keeps broken files from adding up.

The size of a WebP bounds the decoder's memory only when it is plain lossy (`VP8 `). A lossless one can declare tables much larger than its pixels, and an extended one (`VP8X`) can contain a lossless frame, a lossless alpha plane or an animation. Those go to the container, and so does an image whose dimensions cannot be read (`core/thumbnail/header.ts`).

The cost is that most photos use the container, which is slower to start and is billed. Raising the limit means measuring again (`core/thumbnail/memory.test.ts`).

**The source is found through the row.** The original can be a blob outside the asset's prefix (ADR-017 §3), and it can move there while a message waits. The consumer therefore takes the key from the row when it handles the message, not from the message. Thumbnails stay under the asset's prefix, so two assets that share a blob each have their own.

**The limits hold for a file that lies.** The size is that of the stored object, not of the row, because a presigned upload URL can replace the object after the row is written. The header reader takes the dimensions from the same place as the decoder, and treats a file in which a decoder could find others as unreadable. The container reads at most 256 MiB, accepts only bytes that start as one of the four formats (libvips would also open a PDF or an SVG), and checks the dimensions before it decodes pixels. 256 MiB fits its 4 GiB even while the read buffer doubles, and 16383 × 16383 is the largest canvas WebP allows.

**A JPEG has at most 100 scans**, in the Worker as in the container, because a decoder goes over the whole image once per scan. Encoders write about ten. The Worker counts them in a file of up to 4 MiB before it chooses an engine (`core/thumbnail/scans.ts`), so such a file starts no container. A larger file goes to the container unread, and the container refuses it. For the other formats the limits on bytes and pixels also bound the time: the worst PNG found, 3 MiB that unpack to 3 GiB, took 2 seconds, and the worst lossy WebP 0.1.

**A runtime says what it can generate with** (`Deps.thumbnails.generators`): the in-process limits, or none, and whether it has a container. An image that needs a missing generator gets no thumbnails. Before, a runtime without the container tried every image under 20 MiB in process, which could exhaust the isolate's memory.

**Failures.** A failure that would repeat is acknowledged with one log line and not retried: bytes that do not decode, a source that is gone, an image over the limits, or a GIF with no container. The container reports one as `422` with `permanent: true`. A source is also gone when its signed URL answers `404`. A decoder that does not start says nothing about the image, so that is retried. Running out of memory or disk while an image is decoded looks like a broken image, and is not retried. The limits on bytes and pixels keep that rare, and a regeneration tries again. Anything else is retried too, after a delay that doubles from one minute, up to 20 minutes, and ends in the dead-letter queue after ten retries. The attempts cover about two hours, which outlasts a container start, a rollout, or a time without a free instance. An image on which the container dies, or never answers, gets three runs in a row. The Durable Object counts them, and the remaining retries start no container. The message still ends in the dead-letter queue, because a broken release looks the same and the message can then be sent again. The count is forgotten three hours after the last run, and after any result or error that the container reports, so a failed start or an object store error keeps all its retries. Two runs of one image at the same time share a container, so when it dies both can be counted. All messages for one image share the count: a regeneration in those three hours is accepted, but it can end in the dead-letter queue without a run.

**Worker path** (`core/thumbnail/`):
- Packages: `@jsquash/jpeg`, `@jsquash/png`, `@jsquash/webp`, `@jsquash/resize`.
- Decode once, then resize from the largest size down, each step from the previous result, encode each to WebP and write it under `_thumbs/`.
- No GIF decoder, so every GIF goes to the container.

**Container path** (`container/thumbnail/`):
- Go and libvips through `govips`. libvips streams JPEG/PNG decode with bounded memory.
- Follows `archive-extractor`'s shape: Dockerfile and a `[[containers]]` binding in `wrangler.toml`, on `standard-1` with at most 20 instances.
- The queue consumer calls the container through a Durable Object and waits for the answer. The container reads the source, writes the thumbnails itself, and answers with the sizes it wrote.
- **Credentials.** On Cloudflare the container holds no object store key. The Worker signs one GET URL for the source and one PUT URL for each of the four sizes, valid for 15 minutes, the longest a queue consumer may run, and sends them in the request. The container never logs or returns them. A request with some of the URLs missing answers 400. A request with none makes the container use its `OBJECT_STORE_*` settings, which is how it runs off Cloudflare (ADR-012). It then builds the keys itself, so it answers 400 to an asset or version ID that is not one plain path segment, and to a source key that is not under `assets/` or `blobs/` or holds an empty or dot segment.
- **Accepted formats.** The first bytes must be those of a JPEG, PNG, WebP or GIF. The declared type is not used. The format read from the bytes names the libvips loader, so libvips does not search for one. `VIPS_BLOCK_UNTRUSTED=1` in the image also makes libvips refuse the loaders it marks as unsafe for untrusted input.
- **Limits.** The source is at most 256 MiB and 16383 × 16383 pixels, the largest canvas WebP allows. Pixels are checked from the header, before any are decoded. Only the first frame of an animation is decoded, so the frame count does not multiply the pixels. A JPEG has at most 100 scans, because each one makes the decoder go over the whole image again. Encoders write about ten. The text chunks of a PNG are removed before it is decoded, because libvips unpacks each one, up to 50 MiB, and holds several copies: 98 of them in a file of 5 MB took more than 4 GiB. In local runs with 4 GiB, the memory of `standard-1`, and `/tmp` in memory, the largest image without them, a progressive CMYK JPEG filled up to 256 MiB, took 4.0 of 4.3 GB. Only the first colour profile of a PNG is unpacked: with 4 GB and no swap, a file of 57 KB whose profile unpacks to 50 MB took 445 MB, and the largest PNG took 2.86 GB, which adds up to less than 4 GB, but a file with both was not run.
- **Instances.** An instance serves one asset or version and is stopped as soon as it has answered every open request for it, so images of different tenants never share one. An idle instance would count towards the limit of 20. When they stayed up for two idle minutes, 100 large images at once used up the free instances and the retries of some of them. The queue runs at most 10 consumers, so at most 10 instances work at a time and the others are left for those still stopping. The rest of a burst waits in the queue, which uses no retries.
- **One pass per size.** Each size is made from the pixels of the one before it. libvips does not compute an image until it is written, so the container first copies a resized image into memory. Without that, every smaller size repeated the work of all the larger ones.
- **Time.** A run may take 10 minutes, which leaves some of the consumer's 15 for the start of the container. Reading the source may take 3 of them. A read or a write that is cut off answers 500, and an image that takes too long answers 422. A libvips call cannot be stopped, so one that still goes on 10 seconds later ends the process as well. The same happens when the caller is gone. The next request starts the instance again. The Worker does not stop a container as idle while it waits for a run.
- **Metadata.** A thumbnail keeps the orientation tag of its source, and no other EXIF, no XMP and no colour profile.
- **Answers.** 422 with `{"ok":false,"permanent":true,"error":"…"}` means that trying again would not help: the source is gone, is over a limit, is in another format, cannot be decoded, or takes too long. The consumer does not retry it. Every other failure answers 500. The consumer retries it as described above.
- The image runs as uid 65532.

**During a rollout** the Worker and the container image change at different times. Either order gives the right thumbnails or an error that is retried:

| Worker | Container | Result |
|---|---|---|
| Signs URLs | Older image, started with keys in its environment | It ignores the URLs and uses its keys. Correct thumbnails |
| Signs URLs | Older image, started without keys | Answers 500 because no object store is configured. Retried. The retries span two hours, and a container rollout takes one to two minutes. An image that answers errors in plain text gets three runs instead |
| Older, sends keys and no URLs | New image, started with those keys | It uses the keys. Correct thumbnails |
| Older, sends keys and no URLs | New image that is already running without keys | Answers 500 because no object store is configured. Retried without a delay, so a job can use up its attempts and go to the dead-letter queue. This needs a rollback of the Worker within minutes |

### 5. Delivery

Two access patterns are supported, both resolving to the same R2 objects under `_thumbs/`.

#### 5a. Canonical path

```
GET /files/:assetId/_thumbs/:size.webp
GET /files/:versionId/_thumbs/:size.webp
```

`:size` is `xs`, `sm`, `md` or `lg`. The first form follows the active version, the second pins one version, as for any file. The route in `core/file/handler.ts` applies the asset's access mode (ADR-014) before it reads the thumbnail. A thumbnail response is a whole small file: it carries an `ETag`, answers `If-None-Match` with `304`, and does not answer `Range`.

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

A thumbnail follows the rule of every other file (`cacheControlFor` in `core/file/caching.ts`, ADR-013 A2):

| URL | `Cache-Control` |
|---|---|
| Asset ID | `public, max-age=0, must-revalidate` |
| Version ID | `public, max-age=31536000, immutable` |
| Version ID, while the upload's declared hash is still being checked (ADR-005) | `public, max-age=0, must-revalidate` |

A protected asset gets `private` in place of `public`, and under a delivery token the lifetime never exceeds the token's. `If-None-Match` with the current `ETag` answers `304` at both URLs. The access check comes first, so a caller who may not read the asset gets a refusal and not a `304`.

This ADR first gave asset-ID URLs five minutes, and the code then sent `immutable` for a year. Either one leaves the old thumbnail in a browser after an overwrite or a change of active version. Revalidation costs a round trip per use and no image bytes.

**A version-ID URL after a regeneration.** The URL stays `immutable`, so a browser that has the thumbnail keeps its copy for up to a year although `generatedAt` has moved. That copy is not wrong: a version's source never changes, so a new thumbnail differs only when the generator does, for example in quality. The case that matters is a thumbnail that was missing, and that `404` is kept for only 30 seconds. A client that must have the new bytes at a pinned URL adds `v=<generatedAt>` to the query. The server ignores it and caches treat it as another URL.

#### Fallback policy

When a thumbnail does not exist (generation pending, in flight, source format unsupported, or non-image asset), both access patterns return **404**. The UI is responsible for fallback to a placeholder or the original asset.

Rationale for strict 404 over silent fallback to the original:
- A caller asking for a 64 px thumbnail does not want a 30 MB original served as the response — that defeats the point.
- The 404 is cacheable for 30 seconds, so retries during generation don't hammer the origin.
- The marker of §3 lets a client that has the metadata avoid the round trip.

### 6. Lifecycle

- **Parent version created** → enqueue generation for matching content types.
- **Parent version deleted** → `_thumbs/` prefix is deleted with the rest of the version's R2 prefix (existing behavior, no change needed).
- **Parent asset deleted** → entire asset prefix removed, including thumbnails.
- **Version 0 deleted** → its `_thumbs/` prefix is queued for deletion with its other files, and the marker is no longer shown.
- **Parent deleted while its thumbnails are pending or being made** → nothing is left behind. The consumer looks for the row before it generates, and the marker write looks again afterwards. If the row is gone, or the original upload was deleted from a row that stays, all four keys are deleted. When the container's call failed, it may still be writing, so the message is retried and the keys are deleted once more.
- **Upload not verified yet** (ADR-017 §2) → it is servable, so it gets thumbnails too. If its hash turns out wrong, the asset is deleted, and its thumbnails go with it by the two rules above.
- **Storage usage** (ADR-004) does not count thumbnails. `totalSize` is the sum of uploaded bytes, and extracted archive entries are left out of it for the same reason: the service makes these files, so their number, format and size are its choice and can change when a generator does. Usage that moved when nobody uploaded anything could not be explained to its owner, and every generation, regeneration and delete would have to adjust the counter exactly. The bytes left out are a few percent of the source.

### 7. Regeneration

```
POST /api/v1/assets/:id/thumbnails
POST /api/v1/assets/:id/versions/:versionId/thumbnails
```

The first form takes the active version, or the original upload of an asset without versions. The second form takes a version 0 ID as well. Both generate all sizes again over the existing keys, so a repeat is harmless. Useful when:

- Source format support is added (HEIC, AVIF input).
- A new size is introduced and needs backfill.
- A generation previously failed.

Both need the `update_asset` permission, and an anonymous upload its session, as for any update. A caller without it gets `404`. On a server with anonymous uploads turned off, an anonymous caller gets `401`, as for an upload.

| Answer | When |
|---|---|
| `202` with `requestedAt` | Queued. It is done when `thumbnails.generatedAt` is at least `requestedAt` |
| `409` | The source file is missing from storage |
| `422` | This file never gets thumbnails: its type, an archive, over the limits |
| `429` with `Retry-After` | Over a limit |
| `501` | No queue, or no generator here for this image, such as a GIF without the container |
| `503` | The queue did not accept the request |

The route counts the request against the limits below and then reads the first 256 KiB of the source, so a request over a limit reads nothing, and one that cannot succeed is refused at once. The same check runs again in the consumer.

**Limits.** One request per version in five minutes, and 60 in each window of an hour for each project, or for each session when anonymous. A window opens with the first request after the last one closed, so the end of one and the start of the next can hold up to twice as many. Both routes count against the same version. A count is one atomic upsert in the `request_limits` table (`adapters/sql/request-limits.ts`), so concurrent requests cannot pass together, and the cleanup cron removes rows whose window is over. Only a request that starts work stays counted: for `409`, `422` and `501`, and when the source cannot be read or the queue refuses, the count is given back so that the caller can try again at once.

The limits stop repetition from being cheaper than uploading. They do not bound uploads, which start the same work.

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

- Four sizes are baked in. Adding a fifth requires backfill via the regeneration endpoint, one version at a time.
- Every use of a thumbnail at an asset-ID URL costs a request. A grid that shows many can pin version IDs.
- Without the container, only JPEG, PNG and plain lossy WebP up to 1024² pixels and 4 MiB get thumbnails.
- Thumbnails cannot be independently versioned or accessed across versions — acceptable for this use case.
- AVIF / HEIC deferral means clients without WebP support (rare in 2026) get no thumbnail.
- Every image that uses the container pays its cold start (a few seconds). Acceptable because generation is async.

## Implementation Plan

| Phase | Deliverable | State |
|---|---|---|
| 1 | Key helpers. Delivery by path and by `?thumb=` in `core/file/handler.ts`, and the 404 | Built |
| 2 | `reearth-serve-thumbnail` queue, with a producer in the three upload paths | Built |
| 3 | In-process generator (`core/thumbnail/`) with jSquash, all four sizes | Built |
| 4 | Container generator (`container/thumbnail/`) with libvips, for GIF and for what the Worker does not decode (§4) | Built |
| 5 | Web UI: thumbnails in the asset list and detail, with fallback | Not built |
| 6a | Regeneration endpoint with limits, the marker, revalidation at asset-ID URLs | Built |
| 6b | Metrics: success rate, generation latency, size distribution | Not built |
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
JPEG source to keep dev verification reliable. PNG decoding is covered by
`core/thumbnail/handler.test.ts`, which runs the real codecs under Node.

## Related ADRs

- [ADR-001](./001-archive-extraction.md) — Archive extraction (`_archive/` prefix, Container precedent)
- [ADR-004](./004-storage-usage-tracking.md) — Storage usage accounting
- [ADR-005](./005-asset-versioning.md) — Asset versioning
- [ADR-015](./015-engine-boundary-and-built-in-derivations.md): slots for converted data (not used here; see §1). It replaces ADR-006
- [ADR-007](./007-webhooks-and-event-log.md) — Event log (not the trigger, see [Event trigger](#event-trigger))
- [ADR-017](./017-content-addressed-blobs-and-integrity.md): where an original is stored, and upload verification
- [ADR-008](./008-extractor-capacity.md) — Container capacity sizing
