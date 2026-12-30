# ADR-004: Storage Usage Tracking per Project and Workspace

- **Status:** Accepted
- **Date:** 2026-03-17
- **Deciders:** @rot1024

## Context

With Phase 2 (projects, workspaces, persistent assets) complete, Re:Earth Serve needs to track storage consumption per project and per workspace. This enables:
- Displaying storage usage on dashboards
- Enforcing storage quotas
- Usage metering for billing integration (Phase 8)

The system runs on Cloudflare KV, which is eventually consistent and does not support atomic read-modify-write operations.

## Decision

### KV Key Design

Store usage counters as separate KV keys, independent of project/workspace entity records:

```
storage_usage:project:{projectId}     → { totalSize, assetCount, updatedAt }
storage_usage:workspace:{workspaceId} → { totalSize, assetCount, updatedAt }
```

**Why separate keys?**
- Avoids read-modify-write on the project/workspace record for every upload/delete
- Follows the existing pattern of index keys being separate from entity keys (e.g., `asset_list:project:*`)
- Allows independent cache/TTL tuning if needed

**What `totalSize` counts:**
- The sum of `size` (bytes stored in R2) for all assets in the scope
- For archives, this is the original upload size, not `extractedSize` — extracted files are stored separately
- `extractedSize` tracking can be added later if needed
- Files with the same bytes can share one stored object ([ADR-017](./017-content-addressed-blobs-and-integrity.md)). Each asset and version still counts in full, so a counter shows what was uploaded, which can be more than what is stored

### Repository Interface

```typescript
interface StorageUsage {
  totalSize: number;
  assetCount: number;
  updatedAt: number;
}

interface StorageUsageStore {
  get(scope: string): Promise<StorageUsage | null>;
  increment(scope: string, sizeBytes: number, assetCount: number): Promise<void>;
  decrement(scope: string, sizeBytes: number, assetCount: number): Promise<void>;
  /** Refuses early when `sizeBytes` more do not fit a quota. */
  admit(scopes: string[], sizeBytes: number): Promise<void>;
}
```

The original design passed the full KV key as `scope` and had a `recalculate()` that took a sum computed by the caller. Since ADR-003 a scope is `project:{id}`, `workspace:{id}` or `anonymous`, the key of a row in `storage_usage`. `recalculate()` is gone: a sum read into code and written back loses the uploads that commit in between.

### Increment/Decrement Points

The original mutation points were:

| Event | Operation | Location |
|-------|-----------|----------|
| Asset upload (streaming) | increment project + workspace | `worker/asset/usecase/upload.ts` |
| Presigned upload complete | increment project + workspace | `worker/asset/usecase/complete-upload-session.ts` |
| Asset delete | decrement project + workspace | `worker/asset/usecase/delete.ts` |

Each mutation point:
1. Updates the project counter using `asset.projectId`
2. Looks up the project to find `workspaceId`, then updates the workspace counter

**Anonymous assets:** Demo-mode assets without `projectId` all count under one scope, `anonymous`, on upload, version upload and presigned upload completion, and come off it on delete, version delete and expiry. Without it, a public anonymous endpoint consumed storage that no counter showed.

### Handling KV Eventual Consistency

Cloudflare KV does not support atomic read-modify-write. The increment/decrement operations perform a read → modify → write cycle, which can lose updates under concurrent writes from different edge locations.

Counters moved to D1 with [ADR-003](./003-kv-to-d1-migration.md), where each update is one atomic statement, so concurrent writes no longer lose updates.

### Accuracy

Each upload, version upload, delete, version delete and expiry changes its counters in the same atomic write as the rows, so a counter cannot drift from a failed or repeated request. A version delete subtracts only while the version row exists, so concurrent deletes of one version subtract once. The same write clears the asset's active version when it was the deleted one.

The scheduled run recounts the counters, on both runtimes:

- One SQL statement per scope computes the size and count from the asset and version rows and writes the counter, so an upload that commits at the same moment is not lost.
- It covers scopes that have rows and no counter (the backfill), and removes the counter of a project or workspace that is gone. With an external directory a workspace exists only as `projects.workspace_id`, and that is what the recount reads.
- A run handles at most 100 scopes and stays inside the run's subrequest budget. The position is kept in `maintenance_state`, so the next run continues there. A new pass starts at most once a day.
- A scope whose recount fails is counted in the log and tried again in the next pass. It does not hold up the others.
- At the end of a pass the log says how many counters were checked and corrected and by how many bytes, and how many assets belong to projects that no longer exist. It names no project, workspace or asset.

What can still be off, until the next pass:

- Two completions of one presigned upload that run at the same time can both count it.
- A version uploaded to an asset that is being deleted can stay counted.

What a counter never holds:

- Extracted files and thumbnails.
- Presigned uploads that have not completed, blobs that no asset or version references, and the staged parts of unfinished uploads through the storage-compatible API. A quota does make room for presigned and unfinished uploads (see Quotas).
- Assets whose project no longer exists.

### Quotas

Three settings cap the counters. Each is off unless it is set:

| Setting | Limits |
|---------|--------|
| `STORAGE_QUOTA_PROJECT_BYTES` | each project |
| `STORAGE_QUOTA_WORKSPACE_BYTES` | each workspace, all its projects together |
| `STORAGE_QUOTA_ANONYMOUS_BYTES` | all anonymous uploads together, and apart from that all open anonymous upload sessions together |

A value is a whole number of bytes from 1 to 2^53 - 1. Anything else, including an empty value, is a configuration error that names the setting.

**The write decides.** The batch that inserts an asset or version row and raises its counters ends with one more statement per limited scope. It sets the counter to NULL when the counter is now over its limit. The column is `NOT NULL`, so the statement fails and the whole batch rolls back. Parallel uploads therefore cannot pass the limit together. This covers direct uploads, new versions, completed presigned uploads and objects written through the storage-compatible API, because all of them use the same batches.

A failed batch says nothing portable about its cause, so the store reads the row and the counters again: when the row is absent and a counter has no room, the failure is a quota refusal. If space was freed in between, the original error is returned as a server error and a retry succeeds.

**Unfinished uploads count too.** What a multipart or resumable upload through the storage-compatible API has stored so far takes room under the quota of its project and its workspace, although no counter holds it. `upload_holds` has one row for each such upload and scope. The batch that records a part or a chunk brings the row up to date and, as above, rolls back when the scope is over its limit. The bytes of a refused part or chunk are deleted. Every check adds up the counter, what unfinished uploads hold, and the new bytes.

- A row counts only while its upload is unfinished, which the row of the upload says. So the write that ends an upload (its commit, an abort, a failure, the sweep, the deletion of its bucket or project) ends the hold in the same step, and a row that is left behind takes no room. The next upload of the scope removes such rows.
- A part that a commit leaves out keeps its room until the commit is done, because its bytes stay until then.
- An unfinished upload that nobody aborts keeps its room until the sweep removes it, seven days after its start. Only the credential that began it can abort it, so the uploads of a revoked credential keep their room as well, unless their bucket is deleted.
- An upload that began before a quota was set, or in a release without this rule, has no row. It counts when it is committed.
- Without a quota no row is written and no statement is added.

**An open presigned session holds the size it declared.** The batch that reserves its key in the ledger (ADR-017 §5) also writes a row to `upload_holds`, and rolls back when the room is not there. No URL is handed out then.

- The row counts while the ledger has the key as `uploading`, `cancelled` or `deleting`. A hold that has ended does not come back: the sweep removes its row in the step in which it takes a `retired` key. The write that records the asset or version ends the hold and raises the counters in one step, so a completed upload counts once. Otherwise the hold ends when the file is deleted, by the end of the upload or by the sweep, so it lasts as long as the store does not delete the file. Only one of them can happen, and a ledger row that is lost frees the room.
- **An upload that becomes neither an asset nor a version gives its room back when nothing more can arrive through its URLs** (`core/asset/usecase/end-upload.ts`). An upload in parts is over once the store has aborted it or joined its parts. The URL of a single upload cannot be withdrawn, so that upload keeps its room until an hour after its URL expired, about two hours after its start, whether or not a file arrived. The bytes are deleted when the room is given back.
- `DELETE /api/v1/assets/uploads/:id` cancels an upload by this rule. So does a completion that finds its project or asset gone, or that refuses the file itself because its size, its hash or its gzip label is wrong. An upload in parts ends at once, and any other an hour after its URL expired. So whoever is refused near a limit and tries again may have to wait about two hours for the room of the first try. Deleting the project or asset alone does not end it. Whoever may complete an upload may cancel it, and everyone else gets the `404` of an upload that does not exist. The answer is `503` when the store does not confirm that it aborted the parts, or does not delete what they were joined to. Then the upload keeps its room, and the call can be repeated. The ledger has a single upload as `cancelled` until its room is given back, so no completion can use it, also one that is under way. When the upload was completed already, its asset or version stays. The CLI cancels an upload that fails or that Ctrl-C stops.
- The cleanup may end a session that nobody completes from one hour after its URLs expired. The hour is for a transfer that began before that. A run ends up to 50 sessions, so with many of them, or after a failed call, it takes another run. An upload in parts is aborted first. If the store refuses, the session keeps its room and a later run tries again, until the sweep takes the key a day after the URLs expired. The same holds when the store does not delete the file, and then the sweep tries again as well. The session record has the ID that the abort needs, so it is kept 25 hours longer than the URLs. When the sweep has removed the key, or that record is gone because no run came in time, the room is given back without an abort. The lifecycle rule of the bucket then removes the parts.
- A single upload, and an upload whose parts the store has already joined, can be completed after the URLs expired, until its key is taken. What arrives later is deleted by the sweep. Without a quota only the sweep takes keys, and parts that nobody completes are left to the lifecycle rule, as before.
- The URL of a single upload lives 1 hour. Those of an upload in parts live as long as the declared size takes at 2 MiB/s, from 1 hour to 24. Under a quota they live only as long as the room takes that the early check finds for the session, if that is less, because the upload cannot store more. So a session that nobody completes holds its room for 2 to 25 hours, plus the time to the run that ends it. When a session cannot be saved, no URL is handed out and its room is normally free at once.
- One session can hold all the room of a project or a workspace, because one large file may need it. `STORAGE_QUOTA_PROJECT_BYTES` limits what one project can take of its workspace.
- What a file takes that the client compresses is not known before it arrives. Such a session holds the most it could take, the declared size and a seventh plus 1 KiB, or all the room that is left if that is less. It is refused only when no room is left.
- A session that began before a quota was set, or in a release without this rule, has no row. It counts when it completes.
- Anonymous sessions have a limit of their own, as high as the anonymous quota, and take nothing from it. Anyone can open one without sending a byte, so sessions must not decide whether a direct upload fits. They still share one limit with each other: when it is used up, new anonymous sessions are refused until some are completed or end, while direct uploads go on. So anonymous uploads and open sessions together stay within twice the quota. One anonymous session holds at most a quarter of the quota, rounded up, so a file that is stored as it is and is larger than that is refused. For a file that the client compresses the session holds that much at most, and the completion checks the size that arrived against the whole quota.

**Older releases.** A release without the rules above counts open sessions differently. It does not see the room of a cancelled upload, and it deletes the record of that room when it starts the next one. So set a quota only when every server and every cleanup that uses the database has these rules, and a day after that, when the last long URL of an older release has expired (ADR-017 §5). With a quota set, do not run an older release beside a newer one, and do not go back to one. An upgrade that must keep the quota stops the old servers before it starts the new ones.

**An early check saves the transfer.** Direct uploads, new versions, new presigned sessions (of an asset or of a version) and objects written through the storage-compatible APIs are refused before any bytes move when the declared size does not fit. A resumable or multipart upload through those APIs is refused at its start when there is no room at all, a chunk when the bytes received so far no longer fit, and a part when it does not fit next to the other parts. The commit of such an upload is checked with its full size before it copies the staged bytes. An import asks its upstream for the size and copies nothing that does not fit; it is tried again later like any other failed import (ADR-019), and fails for good after the last attempt. For a file that the client compresses before sending, the declared size is larger than what is stored, so only a scope with no room at all refuses it at that point.

A presigned upload is checked again when it completes, with the size that arrived and without its own hold, before the index of a zip is written. The write decides, as for every upload. It can still be refused, as when the quota was lowered meanwhile.

**What the caller sees.** `413` with code `storage_quota_exceeded` and the problem detail `Storage quota exceeded for this project` (or `this workspace`, or `anonymous uploads`). The GCS API answers its own `413` error body, and the S3 API `403` with the code `QuotaExceeded`. The early check refuses before anything is stored. When uploads race past it, the stored bytes of a refused direct upload have no owner, and the sweep of unowned objects deletes them a day later (ADR-017). A completion that the quota refuses keeps its session and its bytes, so completing it again works once there is room, until the session expires. A scope over its limit can still be read, deleted from and shrunk.

**Copies are refused like new bytes.** An upload whose bytes the workspace already holds counts in full, gets the same status and body, and takes no reference to the stored blob, so a quota does not reveal which files a workspace holds (ADR-017).

**What the counter leaves out.** The quota limits what assets hold. It is not an exact cap on the storage bill, so watch the size of the bucket as well:

- **Extracted files and thumbnails are not counted.** The extraction limits bound the extracted files.
- Bytes that are on their way count once they are stored: those of a direct upload with its row, those of a multipart or resumable upload with each part or chunk. When the database fails right after a part was stored, the bytes stay uncounted until the upload ends.
- **A session holds what it declared, not what arrives.** The URL of a single upload is signed with the SHA-256 of the file, so it takes one file only. The URL of a part has no such check. A file that is larger than declared is refused when it completes. Until its upload ends, which an upload in parts does at once, only the declared size is counted. See "A signed length" below.
- Bytes stored by hash stay for a day after their last asset is deleted, and are not counted during that day (ADR-017 §5).
- **A file that is sent again after its asset or version was deleted.** The delete gives the room back at once, but the URL of a single upload works until it expires. What arrives through it is not counted. The cleanup deletes it from an hour after the URL expired, about two hours after the upload began, or up to three for a version that is completed in time. A run takes up to 50 files, so with more of them it takes several runs. The sweep a day later takes what is left, over several runs when it is a lot, and what a slower transfer brings in. So repeated uploads can hold more than the quota for that time. Keeping the room of a deleted file until its URL expired would close this, but then a delete would not make room at once.
- The size is the one recorded at completion. The recount adds up the same sizes, and does not measure the objects again.
- A project outside any workspace has only the project quota.
- The anonymous quota is one total for all visitors.

**A signed length is an open question.** If the store refused a body of another length than the one signed in its URL, a session could not store more than it holds. The signature can name `Content-Length` as a signed header. Whether R2 and S3 then compare it with the request is not documented for either, so no URL has it yet. The S3 server of our own tests does. This check answers it for a test bucket. Run it from the root of the repository, once for each store:

```js
// node length-check.mjs, with ENDPOINT, REGION ("auto" for R2), BUCKET, ACCESS_KEY_ID and SECRET_ACCESS_KEY of a test bucket
import { AwsClient } from "aws4fetch";

const { ENDPOINT, REGION, BUCKET, ACCESS_KEY_ID, SECRET_ACCESS_KEY } = process.env;
const client = new AwsClient({ accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY, service: "s3", region: REGION });
const url = new URL(`/${BUCKET}/length-check-${crypto.randomUUID()}`, ENDPOINT);
const target = new URL(url);
target.searchParams.set("X-Amz-Expires", "300");
const signed = await client.sign(target, { method: "PUT", headers: { "Content-Length": "10" }, aws: { signQuery: true, allHeaders: true } });
if (!new URL(signed.url).searchParams.get("X-Amz-SignedHeaders").includes("content-length")) throw new Error("the length is not signed");
for (const [size, expected] of [[10, 200], [11, 403], [9, 403]]) {
  const { status } = await fetch(signed.url, { method: "PUT", body: new Uint8Array(size) });
  console.log(`${size} bytes: ${status}, expected ${expected}`);
}
await client.fetch(url, { method: "DELETE" });
```

When all three answers are the expected ones, the URLs of parts can be signed with their length. The client then has to declare the size of each part, and a session for a file that it compresses cannot have one, because the size is not known when the URLs are made.

### Cleanup of Expired Assets

When the cleanup job deletes an expired asset, it decrements the asset's scopes (`anonymous`, or the project and workspace of a project asset given an expiry) by one asset and by the asset's size plus its versions' sizes. The decrement and the row deletes are one atomic write, the same one an asset delete uses, and the decrement applies only while the asset row exists. A failed or repeated cleanup therefore subtracts an asset once.

### Project/Workspace Deletion

A project is deleted only when it has no asset left. While it has one, expired or not, `DELETE /api/v1/projects/:id` answers `409` with the problem detail `Project still has assets` and changes nothing. The check and the deletes are one atomic write, and an asset is created only while its project exists, checked in the same atomic write as its row. An upload that ends after its project was deleted fails and creates no asset, job or usage. A version is written the same way, only while its asset exists, so a version upload that ends after its asset was deleted fails and adds no version, job or usage. A storage compatibility bucket is created only while its project exists.

What happens to the rest of the project:

| What | On project deletion |
|------|---------------------|
| Project usage counter | Deleted with the project row. |
| Workspace usage counter | Unchanged. Each asset delete already took the asset off it. |
| Storage compatibility buckets, key bindings, resumable upload sessions, credentials (ADR-019) | Deleted with the project row. What unfinished uploads staged is queued for cleanup in the same write. |
| Presigned upload sessions | Kept until they expire. They can no longer be completed. A file already uploaded for one is not served, and the scheduled run deletes it a day after the session expired ([ADR-000](./000-ephemeral-asset-hosting.md)). |
| Site names (ADR-013) | An active name needs an asset, so none is left. Released subdomains stay with the deleted project indefinitely. Cleanup purges only custom domains. |
| Extraction jobs | Rows of deleted assets stay, and nobody can read them through the API. |

Deleting a workspace, which needs it to have no projects, deletes its `workspace:<id>` counter in the same write.

### API Exposure

`GET` of one project or workspace includes `storageUsage`, also with an external directory:

```json
// GET /api/v1/projects/:id
{
  "project": {
    "id": "...", "name": "...",
    "storageUsage": { "totalSize": 1234567, "assetCount": 5, "updatedAt": 1710000000000 }
  }
}

// GET /api/v1/workspaces/:id
{
  "workspace": {
    "id": "...", "name": "...",
    "storageUsage": { "totalSize": 9876543, "assetCount": 42, "updatedAt": 1710000000000 }
  }
}
```

The counter is read at the same time as the row or its access check, so the field costs a statement but no round trip. Without a counter the field is `null`. Only a caller who may read the project or workspace gets the response. A quota that is set is the exception, because a refusal always tells something: whoever may upload can find out, by trying sizes, how much still fits, and so how much the others who share the limit store. That holds for the projects of one workspace, and for all visitors with the anonymous quota. They learn a size, not a name, a content or a project, and quotas are off by default.

The list endpoints leave the field out. With an external directory the workspace list comes from the directory, so one query cannot return the rows with their counters.

## Changes

- 2026-12-09: Anonymous assets count under the `anonymous` scope instead of being skipped, and expiry cleanup decrements the asset's scopes. Previously expiry decremented nothing and left it to a reconciliation job that was never built.
- 2026-12-24: Expiry removes the asset and its usage in one atomic write, and `assetCount` counts assets only: a version upload or delete changes `totalSize` alone. The claims that a reconciliation job corrects drift or backfills counters are removed.
- 2026-12-24: A project that still has assets cannot be deleted, and its counter is deleted with it. The workspace counter is no longer said to change then. A version adds to the counters only while its asset exists.
- 2026-12-24: The scheduled run recounts every counter at most once a day, which also backfills missing ones. `recalculate()` is removed. A version delete is one atomic write. Quotas can be set per project, per workspace and for anonymous uploads. `storageUsage` is in the project and workspace responses.
- 2026-12-26: A quota also counts what unfinished uploads through the storage-compatible API have stored (`upload_holds`).
- 2026-12-26: An open presigned session holds the size it declared until it is completed or swept. Open anonymous sessions have a limit of their own.

## Alternatives Considered

These were weighed for the original KV design, which assumed a reconciliation job.

### Embed counters in project/workspace KV records

Rejected because: Every upload/delete would require read-modify-write on the project or workspace record itself, increasing contention and the blast radius of concurrent-write data loss.

### D1 (SQLite) for counters

Deferred. D1 supports atomic `UPDATE ... SET size = size + ?` which would eliminate the consistency concern. However, D1 adds a new infrastructure dependency. KV counters with reconciliation are sufficient for the current scale. D1 can be adopted later if drift becomes a real problem.

### Real-time recalculation on every GET request

Rejected because: Reading all assets to sum sizes on every API request is too slow (O(n) KV reads). Cached counters with periodic refresh are the right trade-off.

### Durable Objects for atomic counters

Rejected because: Durable Objects provide strong consistency and atomic operations, but add cost and complexity. The eventual-consistency model with reconciliation is acceptable for storage usage display and soft quota enforcement.

## Consequences

- Storage usage is counted per project and per workspace, and shown to those who may read them
- A counter that is wrong is corrected within about a day, or later when there are more scopes than the runs of one day can handle
- Assets stored before a counter existed are added by the first pass
- Anonymous/demo-mode assets count under the `anonymous` scope, and delete and expiry take them off it
- An operator can cap storage, with the gaps listed under Quotas. Extracted files are the largest one
- `extractedSize` tracking can be added later by incrementing counters in the extraction job handler

## Appendix: KV→D1 Migration Candidates

This appendix predates ADR-003 and describes the original KV design, including its planned reconciliation. Investigating the broader codebase, several other KV usage patterns would also benefit from a future D1 migration. This section documents them as a reference for future planning.

### 1. Storage Usage Counters (this ADR)

**Current pain:** KV lacks atomic increment — read-modify-write races can lose updates under concurrent cross-location writes. Requires a separate reconciliation cron job to correct drift.

**D1 benefit:** `UPDATE storage_usage SET total_size = total_size + ? WHERE scope = ?` is atomic. Eliminates the reconciliation job entirely, and enables hard quota enforcement (reject upload if `total_size + new_size > quota` in a single transaction).

**Priority:** Medium — reconciliation is an acceptable workaround for now.

### 2. Index Lists (`addToList` / `removeFromList`)

**Current pain:** Asset, job, project, and member lists are stored as JSON arrays in a single KV key (e.g., `asset_list:project:{id}` → `["a1","a2",...]`). Every add/remove requires reading the full array, modifying it, and writing back. This has two problems:
- **Race conditions:** Two concurrent uploads to the same project can both read `["a1"]`, each append their ID, and one write overwrites the other — losing an entry from the index.
- **Scaling limit:** As arrays grow large (thousands of assets per project), the read-modify-write becomes slow and the JSON payload approaches KV's 25 MiB value limit.

**D1 benefit:** A simple `assets` table with a `project_id` column replaces all index keys. `INSERT` and `DELETE` are atomic. Listing is `SELECT * FROM assets WHERE project_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?` — no index maintenance code needed. Filtering, sorting, and pagination come free with SQL.

**Affected stores:** `KVMetadataStore`, `KVJobStore`, `KVProjectStore`, `KVMemberStore` — all use `addToList`/`removeFromList`.

**Priority:** High — this is the most fragile part of the current KV design. A concurrent-write bug here can silently drop assets from listings.

### 3. Member & Workspace Inverse Indices

**Current pain:** The member model maintains two manually-synchronized index lists:
- `member_list:{workspaceId}` → `[userId, ...]` (members of a workspace)
- `user_workspaces:{userId}` → `[wsId, ...]` (workspaces a user belongs to)

These are essentially a many-to-many join table implemented as two separate KV arrays. Adding or removing a member requires updating both lists, and a failure between the two writes leaves them inconsistent.

**D1 benefit:** A single `members` table with `(workspace_id, user_id, role)` replaces both index keys. Querying either direction is a simple `WHERE` clause. Referential integrity and atomic insert/delete are built-in.

**Priority:** Medium — current cardinality is low (few members per workspace), so the risk is manageable.

### 4. Job Status Updates

**Current pain:** Jobs are updated frequently (status transitions: `pending` → `running` → `completed`/`failed`, progress percentage updates). Each update overwrites the full JSON blob in KV. KV's eventual consistency means a rapid sequence of status updates (e.g., progress 10% → 20% → 30%) from a container may not be visible to a polling client at a different edge location for several seconds.

**D1 benefit:** Atomic `UPDATE jobs SET status = ?, progress = ? WHERE id = ?`. D1 is strongly consistent (single-writer SQLite), so a status update is immediately visible to subsequent reads. This also enables queries like "list all failed jobs in the last 24 hours" without maintaining additional index keys.

**Priority:** Low — job status polling already tolerates eventual consistency; clients retry.

### 5. Asset Metadata Queries

**Current pain:** There is no way to query assets by metadata fields (e.g., "find all assets larger than 100 MB", "find assets expiring in the next hour", "find assets by content type"). Each query pattern would require a new KV index key. Sorting (by size, date, name) is not possible without reading all entries.

**D1 benefit:** Ad-hoc queries with `WHERE`, `ORDER BY`, and aggregate functions (`SUM`, `COUNT`) become trivial. Useful for admin dashboards, usage analytics, and the reconciliation job itself (which currently must read every asset individually).

**Priority:** Low — not needed for current features, but becomes valuable for admin/analytics use cases.

### Migration Strategy Notes

- All KV stores already use **repository interfaces** (`MetadataStore`, `JobStore`, `ProjectStore`, etc.), so D1 implementations can be swapped in without changing business logic.
- A phased migration is possible — migrate high-priority stores (index lists, counters) first while keeping simple key-value lookups (sessions, upload sessions) on KV where TTL auto-expiration is a natural fit.
- KV remains the better choice for data that benefits from **edge caching** (asset metadata on the hot read path) and **TTL auto-expiration** (sessions, ephemeral assets). D1 is better for data that requires **consistency**, **relational queries**, or **atomic updates**.
