# ADR-005: Asset Versioning

- **Status:** Accepted, with the [amendment of 2026-12-24](#proposed-amendment-2026-12-24-the-original-upload-is-version-0). Built. Version 0 is off until a deployment sets `ORIGINAL_VERSIONS=on`
- **Date:** 2026-03-25
- **Deciders:** @rot1024

## State of the code (2026-12-25)

Everything this ADR describes is built:

- Asset versions, and the presigned upload of a new version.
- The amendment of 2026-12-24: the original upload is version 0. The text below describes it as built, which differs from the first proposal in how version 0 is stored (see [Version 0 as a Row](#version-0-as-a-row-in-asset_versions)). It is off until a deployment sets `ORIGINAL_VERSIONS=on`.

No existing row is migrated to a version numbered 1, as an earlier text planned. Version 0 replaces that.

## Context

Before this ADR, Re:Earth Serve treated assets as immutable. Once uploaded, an asset's file could not be replaced. The only way to update content was to delete the old asset and upload a new one, which changed the asset ID and broke any existing URLs.

Users need the ability to "overwrite" an asset's content while keeping the same asset ID and public URL stable. This is critical for workflows such as:
- Updating a tileset package (new tiles, same URL)
- Replacing a GeoJSON dataset with fresh data
- Correcting an uploaded file without breaking downstream consumers (Re:Earth Visualizer, embedded maps, external links)

The ROADMAP (Phase 3) and the domain model already define the `Asset → Version → File` relationship. This ADR specifies the concrete design for implementing asset versioning.

## Decision

### Core Concept

Introduce a **Version** entity as the unit that owns files. An Asset becomes a container of ordered Versions, numbered from 0, the original upload.

- **Overwrite upload**: uploading to an existing asset creates a new Version under that asset. The asset ID remains stable.
- **File ownership moves to Version**: a Version holds one or more Files (single file or extracted archive contents). The original upload's files are described by the asset's own row.
- **Active version**: each Asset may have an explicitly set "active" version. If none is set, the latest version is used.
- **URL routing**: `/files/:id/:filename` resolves `:id` as an asset ID (serving the active/latest version) or as a version ID (serving that specific version).

### Data Model

#### New `asset_versions` Table (D1)

```sql
CREATE TABLE asset_versions (
  id          TEXT PRIMARY KEY,
  asset_id    TEXT NOT NULL,
  version     INTEGER NOT NULL,       -- monotonically increasing per asset (1, 2, 3, ...)
  filename    TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  type        TEXT,                    -- "file" | "archive"
  status      TEXT,                    -- "pending" | "ready" | "extracting" | "failed"
  meta        TEXT,                    -- JSON: system-managed (contentEncoding, originalSize, archiveFormat, fileCount, extractedSize, jobId)
  user_meta   TEXT,                    -- JSON: caller-defined key-value data
  UNIQUE(asset_id, version)
);
CREATE INDEX idx_versions_asset ON asset_versions(asset_id);
```

Migrations 0012 and 0013 add `sha256`, `integrity` and `blob_key` ([ADR-017](./017-content-addressed-blobs-and-integrity.md)).

#### Modified `assets` Table

```sql
ALTER TABLE assets ADD COLUMN active_version_id TEXT;  -- NULL = use latest
ALTER TABLE assets ADD COLUMN description TEXT;         -- human-readable description for UI display
ALTER TABLE assets ADD COLUMN user_meta TEXT;           -- caller-defined key-value data
```

The file columns stay on `assets`. They describe the asset's original upload, which is [version 0](#version-0-the-original-upload) and has no row in `asset_versions`. An earlier text of this ADR moved them to a version row numbered 1. That was not built, and version 0 replaces it.

`description` is a free-text field for UI display, distinct from `user_meta` (machine-readable KV) and `meta` (system-internal).

### System Metadata and User-Defined Metadata

Assets and asset versions each carry **two** JSON columns with distinct ownership:

| Column | Owner | API behavior | Purpose |
|--------|-------|-------------|---------|
| `meta` | System (serve) | Read-only for callers | Internal fields: `contentEncoding`, `originalSize`, `archiveFormat`, `fileCount`, `extractedSize`, `jobId`, etc. |
| `user_meta` | Caller | Read-write via PATCH | Arbitrary user-defined key-value data |

This separation ensures that user updates can never accidentally overwrite system-managed fields, and serve can freely evolve `meta` without worrying about user data collisions.

**Rules:**
- `user_meta` is a JSON object. Serve validates it is valid JSON but imposes no schema.
- `user_meta` is fully replaceable on update (PUT semantics; the entire object is replaced, not merged).
- `meta` is managed exclusively by serve. The API exposes it as read-only in responses.

### R2 Key Layout

Current layout stores files under the asset ID:

```
assets/{assetId}/{filename}
assets/{assetId}/files/{path}        -- extracted archive files
```

New layout introduces version scoping:

```
assets/{assetId}/v/{versionId}/{filename}
assets/{assetId}/v/{versionId}/files/{path}   -- extracted archive files
assets/{assetId}/v/{versionId}/_archive/...   -- extraction artifacts
```

The first layout (`assets/{assetId}/{filename}`) holds an asset's original upload, version 0. Every later upload uses the versioned layout. An original that shares a content-addressed blob lies under the blob's key instead ([ADR-017](./017-content-addressed-blobs-and-integrity.md)).

### Repository Interface

`VersionStore` and `MetadataStore` (`core/asset/repository.ts`) read and patch rows. A write that touches more than one row goes through `AtomicWrites`: creating a version with its jobs, usage and blob reference, or deleting one. The number of a new version is assigned inside its `INSERT`, read through the asset's row, so concurrent uploads get different numbers and an upload whose asset is gone writes nothing.

`MetadataStore.update` and `VersionStore.update` accept only the mutable fields, so an update cannot change `id` or `createdAt`.

### Version Resolution

When serving files at `/files/:id/:filename`:

1. Look up `:id` as an **asset ID** first.
   - If found, resolve the active version: `asset.activeVersionId ?? latestVersion(assetId)`.
   - Use that version's R2 prefix to locate the file.
2. If not found as an asset ID, look up `:id` as a **version ID**.
   - If found, use that version's R2 prefix directly.
3. **Original upload**: version 0, and an asset with no version at all, use the asset's own layout (`assets/{assetId}/{filename}`).

A version serves only its own files, and the rules and file list that go with them, whatever its status. A path it does not hold is not found. A zip that can be read in place holds its entries from the upload until its extraction finishes. From then on it holds what was extracted, as any other archive does. Two settings of [ADR-018](./018-servable-on-arrival.md) change that: other archives are then read in place as well, and an entry that extraction left out is read from the original.

The one exception is an archive version uploaded before 2026-11-08 whose status is `pending`, `extracting` or `failed`, and only if the first upload was also an archive. Before the 2026-11-05 amendment a version's files were extracted under the asset's prefix and its status never left `pending`, so a path it does not hold is read from there, and its URL is not cached as immutable. A zip is read in place until its extraction finishes ([ADR-018](./018-servable-on-arrival.md)), so it answers for itself even then. Retrying its extraction job extracts the archive under the version's own prefix, and the exception ends for it at `ready`. A deployment that took the amendment later retries the jobs of the archive versions it extracted before then.

Deleting every later version makes the asset serve its own prefix again: the original upload, and any files of versions extracted there before the amendment. Where version 0 is gone, the last later version cannot be deleted ([rule 7](#rules)). Deleting the asset withdraws them all.

### API Changes

#### Upload (Overwrite)

```
POST /api/v1/assets/:id
```

Uploads a new version to an existing asset via streaming. Same headers as the current upload endpoint (`X-Filename`, `Content-Length`, etc.). Returns the new version metadata.

`POST /api/v1/assets` creates a new asset. The first overwrite is version 1.

#### Presigned Upload (Overwrite)

```
POST /api/v1/assets/:id/uploads
```

Creates a presigned upload session for a new version of an existing asset. The request body is that of `POST /api/v1/assets/uploads`, including `partCount`, `contentEncoding`, `sha256` and `skipExtraction`. The completion endpoint is the same:

```
POST /api/v1/assets/uploads/:uploadId/complete
```

The upload session carries the `assetId`, and completing it adds a version to that asset instead of creating an asset.

- **Permission.** The caller needs the permission to upload to the asset when the session starts, and again on the asset as it is when the session completes. A completion without it answers the 404 of a session that does not exist, and decides this before it looks at the list of parts. A start on an asset the caller may not upload to answers 404 too. It checks the form of its request body first, so a malformed body answers 400 whoever sends it.
- **Concurrency.** Any number of sessions may be open for one asset. The upload ID becomes the version's ID. The version's number is assigned at completion, so numbers follow the order of completion.
- **Rejected parts.** After `400 invalid_parts`, correct the list and complete the same session again.
- **One version per session.** The session's key is reserved in the ledger of stored originals (ADR-017 §5) before any URL is handed out, and the write that adds the version uses the reservation up. A repeated completion, also after the session has ended, and concurrent ones answer with that version, to a caller who may complete the session and read the asset. Anyone else gets the 404 of a session that does not exist. Only the request that adds the version answers without the permission to read. If its write is stored but reports an error, it counts as a repetition. After the version was deleted, by a user or because its hash was wrong, a completion is a 404. The sweep deletes what a refused, abandoned or never completed upload left, and bytes sent once more to the URL of a version that was deleted, on its own or with its asset. The parts of an unfinished multipart upload are left to the store's abort policy, and so is a session whose URLs have expired: it cannot be assembled any more. Under a storage quota the cleanup aborts it (ADR-004).
- **Declared hash.** A single PUT must declare `sha256`, as a first upload's must (ADR-017 §2). The signature binds the header that carries the hash, so whoever holds the URL cannot leave it out or change it. A store that checks the body against that header then takes no other bytes after completion either, which matters for a version that is served as unchanging. The S3 server the tests run against does, and so does R2 (checked on a real bucket on 2026-12-25). The URL is also signed to create only. A multipart upload may leave it out, because its part URLs stop working at completion. A declared hash the store confirms makes the version `verified`. Otherwise the version is `pending` and a job of its own checks it, and a mismatch deletes that version only. With storage by hash off (`BLOB_STORAGE_ENABLED`) there is no such job, and a version whose hash the store did not confirm has neither `sha256` nor `integrity`, as for a first upload. Content labelled gzip that is not gzip is refused with 400.
- **Declared size.** A completion that finds more bytes than the declared `size` allows answers 422 and adds no version, as for a first upload (ADR-017, Implementation status). A later completion of that session gets the same answer, or a 404 once its record is gone. It never adds a version. A file uploaded as gzip may take `size + ceil(size / 7) + 1024` bytes, because a file that does not compress grows a little.
- **Caching and entity tag.** While a declared hash is still being checked, no file or thumbnail at the version's own URL is cached as immutable, because a mismatch deletes the version. The version keeps the entity tag its own upload got, also when it is moved to a blob that already holds the bytes (ADR-017 §4). A release that does not know versions uploaded this way loses that tag when it updates the version's extraction status, and shows it as `storeEtag` in its answers about the version. It is the tag file responses already send.
- **Events.** Completion records `asset.version.created` in the write that adds the version (ADR-007). A refused, failed or repeated completion records nothing.
- **First upload still pending.** While the asset's first upload is being checked against its declared hash, starting and completing answer 409 `upload_under_verification`, as a direct upload does.
- **Availability.** The route answers 501 where presigned uploads are not configured, on either runtime.

A verification job that names a version is new. A release that does not know it settles the job against the asset. It leaves the version `pending`, and where the original is itself `pending` with no declared hash, it records the version's hash as the original's. Nothing corrects that afterwards. So the code that handles these jobs is deployed one release before the route, and before a rollback past it the route is taken out of use until no verification job of a version is open. The cron also opens a new job for a version that has been `pending` for longer than the stuck threshold and has no open job, at most three jobs per version.

#### Asset Update

```
PATCH /api/v1/assets/:id
{
  "description": "PLATEAU 2026 building dataset",
  "userMeta": { "department": "urban-planning" }
}
```

In a PATCH request, `expiresAt` accepts a positive whole number of Unix milliseconds up to 2^53 - 1 or `null` for never. Zero and negative numbers return `400 invalid_request`. A past time makes the asset eligible for cleanup. A project asset can have any valid expiry. A deadline on an asset without a project can only stay the same or move earlier. Serve checks the deadline again at the write.

Omit a field to leave it unchanged. Send `null` to clear `description` or `userMeta`, or to unpin `activeVersionId` and use the latest version. An empty description and an empty metadata object remain values. The response omits cleared fields. Every field is checked before the first write.

When a request changes `access` and other fields, Serve writes the access mode first, in a separate write. If the second write fails, the request returns an error and the new access mode stays in effect.

#### Version Management

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/assets/:id/versions` | List versions of an asset (newest first) |
| `GET` | `/api/v1/assets/:id/versions/:versionId` | Get version metadata |
| `PATCH` | `/api/v1/assets/:id/versions/:versionId` | Update version fields (`userMeta`) |
| `DELETE` | `/api/v1/assets/:id/versions/:versionId` | Delete a specific version |
| `PUT` | `/api/v1/assets/:id/active-version` | Set the active version (`{ "versionId": "..." }`, or `{ "versionId": null }` for latest) |

Send an object to replace a version’s `userMeta`, `null` to clear it, or omit the field to leave it unchanged. This also applies to version 0. The `asset.updated` and `asset.version.updated` events list the names of fields that changed. Repeating the same clear emits no second event.

```
PATCH /api/v1/assets/:id/versions/:versionId
{ "userMeta": { "note": "fixed projection", "source": "PLATEAU 2026" } }
```

#### Asset Metadata Response

Asset and version responses omit unset fields, including in `currentVersion`. They preserve empty strings, counts of zero, `false` and all values inside `userMeta`, including `null`.

A missing `expiresAt` means the asset never expires. Zero and negative stored values mean never. A positive expiry stays in the response even after that time has passed.

This asset has a pinned version and no expiry.

```json
{
  "id": "asset-abc",
  "filename": "data.geojson",
  "contentType": "application/geo+json",
  "size": 42300,
  "access": "public",
  "spa": false,
  "createdAt": 1710000000000,
  "projectId": "proj-1",
  "activeVersionId": "ver-xyz",
  "description": "PLATEAU 2026 building dataset",
  "userMeta": { "department": "urban-planning" },
  "currentVersion": {
    "id": "ver-xyz",
    "assetId": "asset-abc",
    "version": 3,
    "filename": "data.geojson",
    "contentType": "application/geo+json",
    "size": 45678,
    "createdAt": 1710100000000,
    "type": "file",
    "status": "ready",
    "userMeta": { "note": "fixed projection" }
  },
  "versionCount": 3
}
```

The response omits `activeVersionId` while no version is pinned. Send `{ "versionId": null }` to the active version endpoint to clear a pin. `currentVersion` is the resolved version (active if set, otherwise latest). `versionCount` is the number of versions, with version 0 once the asset has one.

### Asset Deletion

One write deletes the `assets` row and its `asset_versions` rows, subtracts their sizes from the usage counters, releases their blob references and records the prefix `assets/{assetId}/` in `cleanup_pending`. The request is answered then. The objects are deleted afterwards, by the request as far as its budget goes and by the scheduled job for the rest. The delete of a single version, and one that the storage API, an import or a failed hash check makes, waits for its objects first. So does every delete on Google Cloud Run, which gives the server no processor time between requests.

Deleting a single version (`DELETE /api/v1/assets/:id/versions/:versionId`) works the same way with the version's own prefix. Version 0 has no prefix of its own, see [rule 7](#rules). If the deleted version was active, `activeVersionId` is reset to `NULL` (latest).

### Storage Usage Tracking

Storage usage (ADR-004) counts bytes stored in R2. With versioning:

- **On version upload**: increment project/workspace counters by the new version's `size`.
- **On version delete**: decrement by the deleted version's `size`.
- **On asset delete**: decrement by the sum of all versions' `size`, version 0 included.

Each version's storage is counted independently, so keeping old versions consumes additional storage.

### Archive Extraction

Archive extraction works at the version level:

- When an archive is uploaded as a new version, extraction runs against that version.
- The extraction job references the version ID, not the asset ID.
- Extracted files are stored under the version's R2 prefix.
- The `jobs` table already has an `asset_id` column; a `version_id` column is added.

#### Amendment (2026-11-05): extraction is addressed by job

The first implementation addressed every extraction by asset ID. A version's
archive was extracted into the asset root, its status callbacks landed on the
asset's job, and the cron and `/jobs/:id/retry` re-enqueued the asset's
original archive (eukarya-inc/compliance#258 REL-09). The contract is now:

- The extraction message carries `jobId`, and `versionId` for a version job.
  An asset's own job keeps `jobId == assetId`. The queue consumer reads a
  message without `jobId` as the asset's job.
- One function, `extractionMessageForJob`, rebuilds the message from a job
  row: the version's archive key and format when `job.versionId` is set, the
  asset's otherwise. Upload, re-enqueue and retry all go through it or match
  it.
- The launcher names the container instance by job ID and passes `JOB_ID`
  and `VERSION_ID`. The extractor posts status to `/api/internal/jobs/{JOB_ID}/status`
  and writes files, manifest, checkpoint and log under
  `assets/{assetId}/v/{versionId}/` when `VERSION_ID` is set.
- A version job's status mirrors onto its version row (`pending` →
  `extracting` → `ready`/`failed`, plus `fileCount` and `extractedSize`),
  never onto the asset. The asset row only gets its demo expiry extended.
  An expiry that a member set on a project's asset is never moved, and a report
  for a version that is gone moves none.
  Exhausting the retry budget fails the version, not the asset.

<a id="proposed-amendment-2026-12-24-the-original-upload-is-version-0"></a>

### Version 0: the original upload

Proposed on 2026-12-24 and accepted on 2026-12-27. A deployment turns it on with `ORIGINAL_VERSIONS=on`.

An asset's original upload is its version 0, for assets that exist and for new ones. Before this, an overwritten asset's original was missing from the version list and could not be made active again. Deleting every later version was the only way back to it.

Version 0 is an ID on the asset's row, not a row in `asset_versions`. Migration 0017 adds:

| Column | Meaning |
|---|---|
| `assets.original_version_id` | The version ID of the original. `NULL` until one is given |
| `assets.original_user_meta` | Version 0's own `userMeta` |
| `assets.original_deleted_at` | Set when version 0 was deleted |
| `assets.version_mark` | The highest number a deleted version had |
| `site_hosts.previews_original` | Whether preview hosts may show version 0 |

Queries over versions read one relation (`VERSION_ROWS`, `adapters/sql/original-versions.ts`): the rows of `asset_versions`, and the asset's row as a version numbered 0.

#### Rules

1. **0 is the original upload.** With `ORIGINAL_VERSIONS=on`, creating an asset gives it a version 0 ID in the same write. Overwrites count from 1, as before.
2. **The ID is not the asset's ID.** `/files/{id}` tries the asset first, so a shared ID would follow the active version and never pin the original. Version 0's ID resolves to its asset, and every access check is made on that asset.
3. **The original's facts have one copy, on the asset's row.** Filename, size, status, file count, hosting rules and hash cannot differ between the asset and its version 0. Only `userMeta` is separate. It starts as a copy of the asset's and then belongs to the version, like that of any other version.
4. **Version 0 lives under the asset's prefix.** No bytes are copied. Delivery, file listing, hosting rules, thumbnails, extraction and deletion choose the layout by the number. Jobs and queue messages for the original carry no `versionId`.
5. **The storage-compatible API ([ADR-019](./019-storage-compatibility-layer.md)) knows the original by its asset ID.** Records, generations and ETags do not change when an asset gets a version 0, or loses it.
6. **The size is counted once.** Giving out an ID adds no usage. Deleting version 0 subtracts its size and sets the row's `size` to 0, so deleting the asset later does not subtract it again. The blob reference is released and cleared in the same write, so it is released once.
7. **Deleting version 0 deletes its own objects only**: the original's file, `files/`, `_archive/` and `_thumbs/`, never the prefix `assets/{id}/`. It is refused with 409 while the original's archive is being extracted. The last remaining version cannot be deleted, also 409; delete the asset instead. A version whose bytes do not match its declared hash is removed even then. A version whose declared hash is still being checked does not count as remaining. These conditions are part of the deleting write. A row written back from a copy read before the delete does not restore the size, the hash or the blob, unless an older release does it (see [Rollout and rollback](#rollout-and-rollback)). A report from an extractor that was still running changes nothing on the asset, and the files it left are removed. Bytes sent once more to the URL of the first upload are not served and not counted, and the ledger's sweep removes them after that URL has expired (ADR-017 §5). A thumbnail finished after the delete is not served and not counted, and goes with the asset.
8. **Status callbacks, retries and extraction of the original write the asset's row, as before.** There is no second row to keep in step.
9. **`v0--{name}` and `latest--{name}` show version 0 only after a new opt-in.** A site whose owner turned previews on before this did not agree to publish the original. Turning previews on, with a release that reads `ORIGINAL_VERSIONS`, sets `previews_original`, also while `ORIGINAL_VERSIONS` is `off`. The API shows it as `previewsOriginal`. `v01` stays 404.
10. **A deleted version's number is not given out again**, so `v{n}--{name}` never names two contents. This holds from the first release that reads `ORIGINAL_VERSIONS` on, whatever the setting, as long as no older release adds versions. Having migration 0017 is not enough. An older release gives out the number after the highest one that still exists.
11. **Version 0's own URL is cached as immutable from 24 hours after the upload.** The presigned URL of a first upload may have been signed by an older release, without a hash and without the condition to create only. Until it expires, whoever holds it can replace the bytes. Its thumbnails wait too, because they follow the rule of the file they show.

With the setting on, an asset that has a version 0 shows a `versionCount` of at least 1, a `currentVersion`, and one more entry in its version list.

#### Events

Version 0 leaves the events of any other version ([ADR-007](./007-webhooks-and-event-log.md)), with `version` 0 and in the write that makes the change:

- `asset.version.created` when an asset gets one, by its upload or from the cron.
- `asset.version.updated` when its `userMeta` changes.
- `asset.version.deleted` when it is deleted or taken back with `undo`, and `asset.active_version_changed` if it was the active version.

A change of its status is a change of the asset's, so it is `asset.status_changed` only. A refused delete and a repeated run leave no event, and neither does an asset without a project.

Turning the setting on therefore records one `asset.version.created` for each existing asset of a project, and `undo` one `asset.version.deleted`. Webhooks that ask for these types receive them, up to 2000 assets per run.

#### Assets that get no version 0

Before 2026-11-08 the files of an overwritten archive were extracted under the asset's own prefix. There, version 0 could show another version's files, and deleting it could delete the only extracted copy of a later version. The cron skips an asset that has, or had, an extracted archive version from before that date, and logs how many it skipped. Such an asset behaves as before. Its original file is intact, so an operator can upload it again as a new version.

The date is when the 2026-11-05 amendment was released. A deployment that took the amendment later has such assets that the cron does not recognise. It should leave `ORIGINAL_VERSIONS` off.

#### Rollout and rollback

`ORIGINAL_VERSIONS` is `off` by default. Both runtimes read it.

1. Deploy the release that reads `ORIGINAL_VERSIONS`. Below, an older release is any release before it, also one that already has migration 0017. Every row is as before, and an older release may run beside it.
2. When no older release is serving, set `ORIGINAL_VERSIONS=on`. New assets get a version 0. The cron gives one to existing assets, oldest first, up to 2000 per run. Each step is one write that stands alone, so the run can stop anywhere and continue later, and running it again changes nothing.

`off` stops giving out IDs. IDs already given keep working.

To go back, set `ORIGINAL_VERSIONS=undo`. The cron clears the IDs, and an `activeVersionId` that names one. Each row is then what it was, except that `version_mark` keeps the numbers of versions added or deleted meanwhile, so that they are not given out again. What is lost: links and delivery tokens pinned to a version 0, `userMeta` edited on it, and its choice as the active version. A version 0 that was deleted stays deleted, because its bytes are gone.

An older release on a changed database serves every asset as it did. It does not know the IDs, so an asset whose version 0 is active serves its latest version, and a link pinned to a version 0 is 404. These limits apply while it runs:

- It may include the new columns in an asset's API response. They hold no secret.
- It lets the last later version be deleted where version 0 is gone. The asset then has nothing to serve.
- When it rewrites an asset's row, the new columns are reset. The cron gives a new version 0 ID later, but not to a row whose original was deleted. On such a row it can bring back the size and the blob key if it saves the asset from a copy it read before the delete. The asset's delete then subtracts that size and releases that blob a second time.
- A row it rewrote after the original was deleted no longer tells the ledger's sweep that the original is gone. Bytes sent late to that upload URL then stay until the asset is deleted.
- It can give out the number of a deleted version again (rule 10).
- It can record a version's hash as the original's, if a verification job of a version is open (see [Presigned Upload](#presigned-upload-overwrite)).

### Access Control

No changes to the access control model. Version operations inherit the asset's access control:

- If a user can write to an asset, they can create new versions.
- If a user can read an asset, they can list and read all versions.
- If a user can delete an asset, they can delete individual versions, except where [rule 7](#rules) refuses it.

### ID Format

Version IDs use the same format as asset IDs (16 hexadecimal characters). The `version` field (integer) provides a human-readable sequence number, while `id` is the globally unique identifier.

## Alternatives Considered

### Version 0 as a Row in `asset_versions`

The first proposal of 2026-12-24 inserted a row numbered 0 for every asset, as a copy of the asset's row. Users would see the same result.

Rejected because a release that does not know the row looks for its bytes under `v/{versionId}/`, where they are not. Every asset that was never overwritten would stop serving after a rollback. The copy would also have to follow every status change of the original's job, and the storage-compatible API's records would have to move to the new row's ID and back.

### Renumbering, with the Original as Version 1

Rejected because `v1--{name}` would show the original where it showed the first overwrite. Preview responses are cached as immutable for a year, so browsers would keep the old page.

### Version 1 Only for Assets Never Overwritten

Rejected because the overwritten assets are the ones that need their original back, and the same number would mean different things on two assets.

### Versions as Separate Assets with a "Parent" Reference

Each version would be a full asset with a `parentAssetId` field. The file URL would use the parent's ID.

Rejected because:
- Pollutes the asset list. Users see every version as a separate asset.
- Requires complex query logic to filter "root" vs "version" assets.
- URL routing for "latest" requires scanning all child assets by `createdAt`.

### In-Place Overwrite (No Version History)

Simply replace the file in R2 and update metadata. No version tracking.

Rejected because:
- Loses the ability to rollback to a previous version.
- R2 overwrites are not atomic, so a failed overwrite could leave the asset in a broken state.
- No audit trail of what changed and when.

### External Versioning (Git-like Object Store)

Content-addressable storage where each file is stored by hash, and versions are pointers.

Rejected because:
- Over-engineered for the current use case. We need simple "replace file, keep URL stable" semantics.
- Adds deduplication complexity with minimal benefit (assets are typically unique binary files).

### Version Tags Instead of Active Version

Allow naming versions with tags (e.g., `latest`, `stable`, `v2`).

Deferred. The current design uses a single `activeVersionId` which covers the primary use case. Tags can be added later if needed (e.g., for staging/production workflows).

### CLI

#### Asset Management

```bash
# Upload a new version to an existing asset
<cli> asset upload asset-1 ./updated-data.geojson

# The same in one request, without a presigned session
<cli> asset upload asset-1 ./updated-data.geojson --direct

# Update asset description and user_meta
<cli> asset update asset-1 \
  --description "PLATEAU 2026 building dataset" \
  --user-meta '{"department":"urban-planning"}'

# Clear the description, metadata and expiry of a project asset
<cli> asset update asset-1 --clear-description --user-meta null --clear-expiry
```

#### Version Management

```bash
# List versions
<cli> asset versions asset-1

# Show specific version details
<cli> asset version show asset-1 ver-xyz

# Set active version
<cli> asset set-version asset-1 --vid ver-abc

# Reset to latest
<cli> asset set-version asset-1 --latest

# Delete a specific version
<cli> asset version delete asset-1 ver-xyz

# Update version user_meta
<cli> asset version update asset-1 ver-xyz \
  --user-meta '{"note":"fixed projection"}'
<cli> asset version update asset-1 ver-xyz --user-meta null
```

## Consequences

- Asset URLs remain stable across version updates, so downstream consumers are not affected.
- Users can overwrite assets without losing previous versions, enabling rollback.
- Storage usage increases with each version kept. A future retention policy or version limit may be needed.
- The file serving path reads the version with the asset, in one transaction and one round trip. Neither is cached, so a change of the active version or of the access takes effect on the next request.
- The original upload stays in the asset's own key layout, whether or not it has a version 0 ID.
- Archive extraction becomes version-scoped, so old extracted files remain accessible if the old version is still present.
- The `jobs` table gains a `version_id` column to link extraction jobs to specific versions.
