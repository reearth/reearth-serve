# ADR-005: Asset Versioning

- **Status:** Accepted (partially implemented; presigned overwrite and data migration pending). The [amendment of 2026-12-24](#proposed-amendment-2026-12-24-the-original-upload-is-version-0) is Proposed
- **Date:** 2026-03-25
- **Deciders:** @rot1024

## State of the code (2026-12-25)

Asset versions are built, and so is the presigned upload of a new version. The amendment of 2026-12-24 is not.

## Context

Re:Earth Serve currently treats assets as immutable. Once uploaded, an asset's file cannot be replaced. The only way to update content is to delete the old asset and upload a new one, which changes the asset ID and breaks any existing URLs.

Users need the ability to "overwrite" an asset's content while keeping the same asset ID and public URL stable. This is critical for workflows such as:
- Updating a tileset package (new tiles, same URL)
- Replacing a GeoJSON dataset with fresh data
- Correcting an uploaded file without breaking downstream consumers (Re:Earth Visualizer, embedded maps, external links)

The ROADMAP (Phase 8) and the domain model already define the `Asset → Version → File` relationship. This ADR specifies the concrete design for implementing asset versioning.

## Decision

### Core Concept

Introduce a **Version** entity as the unit that owns files. An Asset becomes a container of ordered Versions.

- **Overwrite upload**: uploading to an existing asset creates a new Version under that asset. The asset ID remains stable.
- **File ownership moves to Version**: a Version holds one or more Files (single file or extracted archive contents). The Asset itself no longer directly owns files.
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

#### Modified `assets` Table

The `assets` table is simplified, and file-level fields move to `asset_versions`:

```sql
-- Fields removed from assets: filename, content_type, size, type, status, meta (file-related fields)
-- Fields added to assets:
ALTER TABLE assets ADD COLUMN active_version_id TEXT;  -- NULL = use latest
```

The `assets` table retains: `id`, `created_at`, `expires_at`, `session_id`, `project_id`, `active_version_id`, `description`, `meta`, `user_meta`.

```sql
ALTER TABLE assets ADD COLUMN description TEXT;  -- human-readable description for UI display
ALTER TABLE assets ADD COLUMN user_meta TEXT;     -- caller-defined key-value data
```

`description` is a free-text field for UI display, distinct from `user_meta` (machine-readable KV) and `meta` (system-internal). It allows users to understand what an asset is for at a glance, even when the asset has no versions yet (e.g., an empty DerivedAsset showing "GeoJSON → FGB conversion output").

#### Migration Strategy

A D1 migration script will:
1. Create the `asset_versions` table.
2. For each existing asset, insert a row into `asset_versions` with `version = 1`, copying `filename`, `content_type`, `size`, `type`, `status`, and file-related `meta` fields from the asset.
3. Add `active_version_id` column to `assets` (default `NULL`).
4. Remove the migrated columns from `assets` (or retain them as deprecated, to be dropped in a subsequent migration).

Since D1 (SQLite) does not support `DROP COLUMN` cleanly, the practical approach is:
- Phase A: Add `asset_versions` table + `active_version_id` to `assets`. Application reads from `asset_versions` but falls back to `assets` columns for unmigrated rows.
- Phase B: Background migration populates `asset_versions` for all existing assets.
- Phase C: Drop old columns via table rebuild in a future migration.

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

The first layout (`assets/{assetId}/{filename}`) holds an asset's first upload, which has no version row. Every later upload uses the versioned layout.

### Repository Interface

```typescript
interface AssetVersion {
  id: string;
  assetId: string;
  version: number;
  filename: string;
  contentType: string;
  size: number;
  createdAt: number;
  type?: AssetType;
  status?: AssetStatus;
  archiveFormat?: ArchiveFormat;
  fileCount?: number;
  extractedSize?: number;
  jobId?: string;
  contentEncoding?: string;
  originalSize?: number;
  userMeta?: Record<string, unknown>;
}

interface VersionStore {
  save(version: AssetVersion): Promise<void>;
  find(id: string): Promise<AssetVersion | null>;
  findByAssetId(assetId: string, options?: { limit?: number; cursor?: string }): Promise<ListResult<AssetVersion>>;
  findLatest(assetId: string): Promise<AssetVersion | null>;
  update(id: string, patch: Partial<Pick<AssetVersion, 'userMeta'>>): Promise<void>;
  delete(id: string): Promise<void>;
  deleteByAssetId(assetId: string): Promise<void>;
}
```

The existing `MetadataStore` is renamed to `AssetStore` to better reflect its domain responsibility. Instead of adding per-field methods (e.g., `setActiveVersion`), a general `update` method accepts a partial patch of mutable fields:

```typescript
interface AssetStore {
  save(asset: Asset, ttlSeconds: number): Promise<void>;
  find(id: string): Promise<Asset | null>;
  update(id: string, patch: Partial<Pick<Asset, 'activeVersionId' | 'expiresAt' | 'description' | 'userMeta'>>): Promise<void>;
  delete(id: string): Promise<void>;
  list(options?: { limit?: number; cursor?: string; sessionId?: string; projectId?: string; type?: AssetType }): Promise<ListResult<Asset>>;
}
```

`update` uses `Partial<Pick<Asset, ...>>` to restrict updates to explicitly mutable fields, preventing accidental modification of immutable fields like `id` or `createdAt`.

### Version Resolution

When serving files at `/files/:id/:filename`:

1. Look up `:id` as an **asset ID** first.
   - If found, resolve the active version: `asset.activeVersionId ?? latestVersion(assetId)`.
   - Use that version's R2 prefix to locate the file.
2. If not found as an asset ID, look up `:id` as a **version ID**.
   - If found, use that version's R2 prefix directly.
3. **First upload**: if no version rows exist for the asset, use the asset's own R2 key layout (`assets/{assetId}/{filename}`). A first upload creates no version row.

A version serves only its own files, and the rules and file list that go with them, whatever its status. A path it does not hold is not found. A zip that can be read in place holds its entries from the upload until its extraction finishes. From then on it holds what was extracted, as any other archive does.

The one exception is an archive version uploaded before 2026-11-08 whose status is `pending`, `extracting` or `failed`. Before the 2026-11-05 amendment a version's files were extracted under the asset's prefix and its status never left `pending`, so a path it does not hold is read from there, and its URL is not cached as immutable. A zip is read in place until its extraction finishes ([ADR-018](./018-servable-on-arrival.md)), so it answers for itself even then. Retrying its extraction job extracts the archive under the version's own prefix, and the exception ends for it at `ready`. A deployment that took the amendment later retries the jobs of the archive versions it extracted before then.

Deleting every version makes the asset serve its own prefix again: the first upload, and any files of versions extracted there before the amendment. Deleting the asset withdraws them all.

### API Changes

#### Upload (Overwrite)

```
POST /api/v1/assets/:id
```

Uploads a new version to an existing asset via streaming. Same headers as the current upload endpoint (`X-Filename`, `Content-Length`, etc.). Returns the new version metadata.

The existing `POST /api/v1/assets` (create new asset) still works. A first upload has no version row; versions start with the first overwrite.

#### Presigned Upload (Overwrite)

```
POST /api/v1/assets/:id/uploads
```

Creates a presigned upload session for a new version of an existing asset. The request body is that of `POST /api/v1/assets/uploads`, including `partCount`, `contentEncoding`, `sha256` and `skipExtraction`. The completion endpoint is the same:

```
POST /api/v1/assets/uploads/:uploadId/complete
```

The upload session carries the `assetId`, and completing it adds a version to that asset instead of creating an asset.

- **Permission.** The caller needs the permission to upload to the asset when the session starts, and again on the asset as it is when the session completes. A caller who has lost it, and one who never had it, get the 404 of a session that does not exist. This is decided before the request body is read.
- **Concurrency.** Any number of sessions may be open for one asset. The upload ID becomes the version's ID. The version's number is assigned at completion, so numbers follow the order of completion.
- **One version per session.** The session's key is reserved in the ledger of stored originals (ADR-017 §5) before any URL is handed out, and the write that adds the version uses the reservation up. A repeated completion, also after the session has ended, and concurrent ones answer with that version, to a caller who may complete the session. After the version was deleted, by a user or because its hash was wrong, a completion is a 404. The sweep deletes what a refused, abandoned or never completed upload left, and bytes sent once more to the URL of a version that was deleted, on its own or with its asset. The parts of an unfinished multipart upload are left to the store's abort policy, and so is a session whose URLs have expired: it cannot be assembled any more.
- **Declared hash.** A single PUT must declare `sha256`. The signature binds the header that carries the hash, so whoever holds the URL cannot leave it out or change it. A store that checks the body against that header then takes no other bytes after completion either, which matters for a version that is served as unchanging. The S3 server the tests run against does. For R2 it is not confirmed yet (ADR-017, Open issues). A multipart upload may leave it out, because its part URLs stop working at completion. A declared hash the store confirms makes the version `verified`. Otherwise the version is `pending` and a job of its own checks it, and a mismatch deletes that version only. With storage by hash off (`BLOB_STORAGE_ENABLED`) there is no such job, and a version whose hash the store did not confirm has neither `sha256` nor `integrity`, as for a first upload. Content labelled gzip that is not gzip is refused with 400.
- **Declared size.** A completion that finds more bytes than the declared `size` answers 422 and adds no version, as for a first upload (ADR-017, Implementation status). A later completion of that session gets the same answer until its URLs expire, or a 404. It never adds a version.
- **Caching and entity tag.** While a declared hash is still being checked, the version's own URL and its thumbnails, like those of a first upload, are not cached as immutable, because a mismatch deletes the version. The version keeps the entity tag its own upload got, also when it is moved to a blob that already holds the bytes (ADR-017 §4). A release that does not know versions uploaded this way loses that tag when it updates the version's extraction status, and shows it as `storeEtag` in its answers about the version. It is the tag file responses already send.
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

Updates mutable asset fields. Supported fields: `description`, `userMeta`, `activeVersionId`, `expiresAt`. Returns the updated asset.

#### Version Management

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/assets/:id/versions` | List versions of an asset (newest first) |
| `GET` | `/api/v1/assets/:id/versions/:versionId` | Get version metadata |
| `PATCH` | `/api/v1/assets/:id/versions/:versionId` | Update version fields (`userMeta`) |
| `DELETE` | `/api/v1/assets/:id/versions/:versionId` | Delete a specific version |
| `PUT` | `/api/v1/assets/:id/active-version` | Set the active version (`{ "versionId": "..." }` or `null` for latest) |

Updating version user_meta:

```
PATCH /api/v1/assets/:id/versions/:versionId
{ "userMeta": { "note": "fixed projection", "source": "PLATEAU 2026" } }
```

#### Asset Metadata Response

The asset metadata response is extended:

```json
{
  "id": "asset-abc",
  "createdAt": 1710000000000,
  "expiresAt": 0,
  "projectId": "proj-1",
  "activeVersionId": null,
  "description": "PLATEAU 2026 building dataset",
  "userMeta": { "department": "urban-planning" },
  "currentVersion": {
    "id": "ver-xyz",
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

`currentVersion` is the resolved version (active if set, otherwise latest). `versionCount` indicates how many versions exist.

### Asset Deletion

Asset deletion is a two-phase process:

1. **Synchronous (on DELETE request)**:
   - Delete the `assets` row and all associated `asset_versions` rows from D1.
   - Decrement storage usage counters by the sum of all versions' `size`.
   - Return success to the client immediately.

2. **Asynchronous (cleanup job)**:
   - R2 objects under `assets/{assetId}/` are **not** deleted synchronously, because deleting many files (multiple versions × extracted archives) could be slow and risk timeout.
   - The existing scheduled cleanup job detects orphaned R2 prefixes (objects whose asset ID no longer exists in D1) and deletes them in the background.

Individual version deletion (`DELETE /api/v1/assets/:id/versions/:versionId`) follows the same pattern: the `asset_versions` row is deleted synchronously, R2 objects for that version are cleaned up asynchronously. If the deleted version was the active version, `activeVersionId` is reset to `NULL` (falls back to latest).

### Storage Usage Tracking

Storage usage (ADR-004) counts bytes stored in R2. With versioning:

- **On version upload**: increment project/workspace counters by the new version's `size`.
- **On version delete**: decrement by the deleted version's `size`.
- **On asset delete**: decrement by the sum of all versions' `size`.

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
  An expiry that a member set on a project's asset is never moved.
  Exhausting the retry budget fails the version, not the asset.

### Proposed amendment (2026-12-24): the original upload is version 0

**Status: Proposed.** Until it is accepted, the text above stands and nothing
changes in the code.

#### What is built differs from the text above

This ADR says that creating an asset "creates the first version
automatically", and that a migration gives every existing asset a row with
`version = 1`. Neither is built.

- `createAsset` writes the asset row only (`adapters/sql/writes.ts`). An
  asset that was never overwritten has no version row. This is true of an
  asset uploaded today, not only of old ones.
- The version `INSERT` assigns `MAX(version) + 1`, so the **first overwrite**
  is version 1.
- `UNIQUE(asset_id, version)` therefore rejects a `version = 1` row for the
  original of any asset that was overwritten.
- The original's bytes stay under the asset root (`assets/{id}/{filename}`,
  `files/`, `_archive/`, `_thumbs/`), not under `v/{versionId}/`.

The cost to users: once an asset has been overwritten, its original upload is
missing from the version list and cannot be made active again. Deleting every
later version is the only way back to it.

#### Options

| | A. Original is version 0 | B. Renumber, original is 1 | C. Backfill only assets never overwritten, as 1 |
|---|---|---|---|
| Existing `v{n}--{name}` preview URLs | Keep their meaning. `v0--` answers 404 today, so no live URL changes. It would publish the original on a site with previews on, so it needs a new opt-in (rule 9) | Every one shifts: `v1--` shows the original where it showed the first overwrite. Preview responses are `immutable` for a year, so browsers keep the old page | Keep their meaning |
| Compat generation records (ADR-019) | Kept, if the original's record moves to the new row's ID (below) | Same move needed. Generations are stored per version ID, so renumbering does not change them | Same move needed for the backfilled assets. Overwritten assets keep the record under the asset ID, so both forms stay for good |
| New uploads | Create a row numbered 0. The `INSERT` for overwrites is unchanged: with a row at 0 it assigns 1 | Create a row numbered 1. The first overwrite is 2 | Create a row numbered 1. The first overwrite is 2, but it is 1 on an asset overwritten before the change |
| A user goes back to the original | Possible for every asset | Possible for every asset | Not possible for assets already overwritten, which are the ones that need it |
| Undoing the change | Remove the rows numbered 0 and move the records back. No bytes move, but links pinned to a version 0 row stop working | Shift the numbers back. Links made in between break a second time | Backfilled rows look like overwrites, so they need a marker to be found again |
| Matches the text above | No, numbers start at 0 | Yes | In part |

These were checked by running the repository's own `INSERT` and compat
statements against its migrations in SQLite: a row at 0 leaves the next
overwrite at 1, a `version = 1` row for an overwritten asset fails the unique
constraint, and renumbering in one `UPDATE` fails it too, so B needs two
steps per asset.

#### Recommendation: A

Of the three, version 0 is the only option that changes no existing URL and still gives
every asset its original back. It is also the order the compat layer already
uses: it records the original upload at 0, before every version row. B breaks
links that people have shared, and cached copies make that impossible to
undo. C is the smallest change, but the same number would mean different
things on two assets for good.

**Version 0 without a row.** The original could also be shown as version 0 by
building it from the asset row on each read. That needs no backfill, no moved
record and no undo step. It is not recommended because every reader keeps a
special case for good: the original needs a marker to be made active, another
to be deleted alone, and cannot carry a slot (ADR-015), which hangs from a
version row. It is the fallback if the backfill turns out too risky.

#### Rules if A is accepted

1. **0 is the original upload, on every asset.** Creating an asset writes its
   version 0 row in the same atomic write. Overwrites count from 1. There is
   no second rule for new uploads. The `version: 0` that `uploadVersion` uses
   as a placeholder before the insert goes away, so 0 has one meaning.
2. **The row has its own ID.** It cannot reuse the asset ID: `/files/{id}`
   tries the asset first, so an ID shared with the asset would follow the
   active version and never pin the original.
3. **The row is a copy of the original's facts.** Every column the two tables
   share comes from the asset row: filename, content type, sizes, encoding,
   type, archive format, status, file count, job, hosting rules, `user_meta`
   and `created_at`. They are read inside the inserting statement
   (`INSERT ... SELECT`). After that the two are separate: a change to the
   asset's `userMeta` does not reach version 0, as it does not reach any other
   version. A stale read cannot be written, and an asset deleted
   in between gets no row. `created_at` matters: the version list pages by it.
4. **Version 0 lives under the asset root.** No bytes are copied, for old or
   new uploads. This amends "new uploads always use the versioned layout",
   which holds for versions from 1. Delivery, file listing, hosting rules,
   thumbnails, extraction and deletion pick the layout from the number. Queue
   messages for version 0 carry no `versionId`, as for an original today.
5. **The compat record moves in the same atomic write.** The record of the
   original is keyed by asset ID today. The write that inserts the row also
   sets `object_ref` to the new row's ID. Without this, the same bytes get a
   new generation at the next read, and a client's `ifGenerationMatch` fails
   with nothing changed. From then on the compat statements turn an asset ID
   into its version 0 row themselves, for reads and for new uploads, so a
   request that started before the move finds the same record. Once version 0 is
   deleted, an asset ID names no compat object. The compat ETag
   of version 0 stays the asset ID, because it is the ETag clients hold.
6. **The size is counted once.** Writing a version 0 row adds no usage.
   Deleting an asset subtracts the sum over its version rows. For an asset the
   backfill has not reached, it also subtracts `assets.size`. Deleting version 0
   alone subtracts its size and leaves the asset count as it is.
7. **Deleting version 0 deletes its own keys only**: the original's file by
   exact key, then `files/`, `_archive/` and `_thumbs/`. The prefix
   `assets/{id}/` holds every version. Deletion of version 0 stays off until
   the backfill has finished, and is refused while the original's extraction
   job runs. The last remaining version cannot be deleted, checked in the
   deleting statement. Delete the asset instead.
8. **Every write of the original's job also updates its version 0 row**, by
   asset ID and number in SQL, until readers no longer use the asset row for
   status, `fileCount`, `extractedSize` and `hosting`. That covers the status
   callback, manual extraction, exhausted retries and the reconcile pass.
9. **`v0--{name}` resolves, and only after a new opt-in.** The preview pattern
   of ADR-013 B4 accepts `0`, and `v01` stays 404. A site whose owner turned
   previews on before this change did not agree to publish the original, so
   its original stays 404 until previews are turned on again. The same holds
   for `latest--{name}` on a site that was never overwritten, which is 404
   today. The `previews` flag cannot tell an old "on" from a new one, so the
   opt-in is stored on its own.

API clients will see `versionCount` of at least 1 and a `currentVersion` on
every asset, and one more entry in the version list. That is a visible change
and belongs in the release notes.

#### Rollout and rollback

1. **Repair old archives first.** Before 7 November 2026 the extractor wrote
   the files of an overwritten archive to the asset root. On such an asset the
   root may hold a later version's files, and the asset row may describe them.
   Find them by content, not by date: an archive version that was extracted
   but has no manifest under its own prefix, or, where later versions were
   deleted, a root that holds files the original archive does not. Versions
   uploaded with extraction skipped do not count. For each asset, in this
   order: extract every such version into its own prefix and check it, clear
   the root's `_archive/` and the asset row's hosting rules, extract the
   original again over the root and check it, and only then delete the files
   under `files/` that its new manifest does not list. A single-file original
   needs only that last deletion. The site keeps serving throughout. Without
   this repair, version 0 would show the wrong files, and deleting it could
   delete the only extracted copy of a later version.
2. Release code that handles an asset with or without a version 0 row, and
   already follows rules 4 to 8 for a row it finds. It creates none. Instances
   of this release and the next run side by side, so either may finish a job
   the other started.
3. Release the code that writes version 0 for new uploads.
4. Backfill the rest from the scheduled job, a bounded batch per run, one
   atomic write per asset. It skips an asset that already has the row, so it
   can stop and resume. It is not a schema migration file, because those run
   in full before a deploy.
5. When no asset is left without a row, release code without the backfill and
   without the handling of assets that have no row.
6. In a later release, turn on deletion of version 0. In the same release as
   step 5, an instance still on the old code would take a deleted version 0 for
   an asset the backfill missed, and restore it.

Before step 5 the change can be undone, in this order: stop the backfill,
release the code of step 2 and wait until it runs everywhere, so nothing
writes new rows. Then clear `active_version_id` where it names a version 0
row, move the compat records back to the asset ID and delete the rows numbered
0. Only then release older code, which looks for a version row's bytes under
`v/{versionId}/` and would not find the original's.

Undoing it loses three things: an asset set to version 0 serves its latest
version again, links and delivery tokens pinned to a version 0 ID stop
working, and metadata edited on version 0 is gone. No bytes are lost.

If ADR-017 lands first, its `sha256`, `integrity` and `blob_key` columns are
copied to the row and the blob is still referenced once.

#### Not decided here

- **How many assets are affected.** Counting assets with and without version
  rows, and archive versions that need the repair of step 1, needs read-only
  access to production. It sets the length of the
  backfill, not the choice between options.
- **Reuse of a number.** `MAX(version) + 1` gives the number of a deleted
  newest version to the next upload, so `v{n}--` can name two contents over
  time. This ADR calls the number monotonically increasing. A stored high mark
  per asset would make it so.

### Access Control

No changes to the access control model. Version operations inherit the asset's access control:

- If a user can write to an asset, they can create new versions.
- If a user can read an asset, they can list and read all versions.
- If a user can delete an asset, they can delete individual versions.

### ID Format

Version IDs use the same format as asset IDs (ULID or similar). The `version` field (integer) provides a human-readable sequence number, while `id` is the globally unique identifier.

## Alternatives Considered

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
```

#### Version Management

```bash
# List versions
<cli> asset versions asset-1

# Show specific version details
<cli> asset version show asset-1 ver-xyz

# Set active version
<cli> asset set-version asset-1 --version ver-abc

# Reset to latest
<cli> asset set-version asset-1 --latest

# Delete a specific version
<cli> asset version delete asset-1 ver-xyz

# Update version user_meta
<cli> asset version update asset-1 ver-xyz \
  --user-meta '{"note":"fixed projection"}'
```

## Consequences

- Asset URLs remain stable across version updates, so downstream consumers are not affected.
- Users can overwrite assets without losing previous versions, enabling rollback.
- Storage usage increases with each version kept. A future retention policy or version limit may be needed.
- The file serving path adds one extra D1 query (version resolution), mitigated by caching the resolved version.
- Assets without version rows continue to work from the asset's own key layout.
- Archive extraction becomes version-scoped, so old extracted files remain accessible if the old version is still present.
- The `jobs` table gains a `version_id` column to link extraction jobs to specific versions.
