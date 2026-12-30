# ADR-017: Content-Addressed Blobs, Upload Integrity, and the Scope of Deduplication

- **Status:** Accepted (2026-12-26). Storage by hash (`BLOB_STORAGE_ENABLED`) and the
  backfill of missing hashes (`INTEGRITY_BACKFILL_ENABLED`) are built and off by default.
  The backfill also needs storage by hash to be on
- **Date:** 2026-09-16
- **Deciders:** @rot1024
- **Related:** ADR-000 (upload paths), ADR-005 (versions), ADR-010 (large
  uploads), ADR-012 (portability), ADR-014 (access modes), ADR-015 (engine
  boundary, derived slots), ADR-018 (archives served in place, job
  failure classes)

## Context

Serve's ledger (the D1 rows for assets and versions) and its bytes (the R2
objects) are linked today by **naming convention only**:

| Concern | Today |
|---------|-------|
| Object key | `assets/{assetId}/v/{versionId}/{filename}`; both IDs are random (ULID-style) and say nothing about the bytes |
| Immutability of a version | A promise in code — version keys are never overwritten — not a property of the key |
| What the ledger knows about the bytes | `size`, `contentType`, `contentEncoding`. **No hash** |
| Integrity on upload | None. Direct `PUT` streams the body into R2 as is; presigned multipart collects per-part ETags and passes them to `CompleteMultipartUpload`. No `Content-MD5`, no `x-amz-checksum-*` |
| Integrity on read | None. The store's ETag is surfaced as the HTTP `ETag` for `304`s and nothing else |
| Duplicate uploads | Two uploads of the same bytes are two assets (or two versions), stored twice |
| Order of writes | **Bytes first, ledger second** — `storage.put` then one atomic `createAsset` (asset row, job row, usage counters); presigned: complete multipart → `head` → `createAsset`. If the ledger write fails the object is deleted in compensation |
| Orphans | Cleanup is driven from the ledger (expired assets, `cleanup_pending` prefixes). An object with no row is not swept |

Before the ledger recorded hashes, `file sync` compared a local MD5 with
the store's ETag to skip unchanged files. A multipart ETag is not an MD5.

Two things now want more than a convention. ADR-015 names derived
artifacts by *input hash × processor hash*, which needs an input hash to
exist. And the trust model in ADR-014 — grants, signed URLs, datasets that
are sold — makes "the bytes behind this version are the bytes that were
uploaded, and nobody swapped them" a claim Serve should be able to prove
rather than assume.

The design sketch this ADR answers:

> Put bytes at a content address (key = SHA-256) and commit only hash +
> metadata to the ledger. The hash *is* the reference, so the ledger's
> authenticity reaches the bytes: verify after fetch and a swap is detected.
> The ledger entry is the original; the object is its vessel. Content
> addressing gives immutability by construction — no cache invalidation,
> and it is the first element of the derived-artifact key. Bytes first,
> ledger second, never a signed reference to bytes that are not there.

And the objection that comes with content addressing: if two uploads of the
same bytes short-circuit, **an uploader learns that someone else already has
that file** — the cross-user deduplication leak that Dropbox once shipped.
Under ADR-014's marketplace, that means a buyer can probe whether a
partner's dataset exists here. This ADR has to say where deduplication
stops.

## Decision

### 1. Every version carries a SHA-256, and the store verifies it

The version row gains `sha256` (hex) and `integrity`:

| `integrity` | Meaning |
|-------------|---------|
| `verified` | The store or Serve computed the hash over the stored bytes and it matches the ledger |
| `pending` | Bytes are in place, hash not yet confirmed (presigned multipart, see §2) |
| `failed` | Declared hash did not match; the version is unreadable and is deleted |

Clients **may declare** the hash on upload (`X-Content-SHA256`, or a field
of the upload session), and must for a presigned upload in one part (§2). The CLI always does — the file is local, and a pass
over a few hundred MB is cheaper than the upload. When no hash is declared,
Serve computes and records one; the version is still `verified`, just not
against a client claim.

`sha256` is the hash of the **stored bytes** — after the CLI's gzip, if it
gzipped. It identifies what the store holds and what a `Range` request
slices; it is what ADR-015's derivations hash as their input. A hash of the
decompressed representation can be a second column later if a consumer
needs it; none does today.

### 2. Verification happens where the bytes land

Three upload paths, three ways to verify, one invariant: **no version is
`verified` until the stored bytes have been hashed by something other than
the client.**

| Path | How the hash is checked |
|------|-------------------------|
| Direct `PUT` through the Worker (≤ 100 MB) | The R2 binding is given the declared hash (`put(key, body, { sha256 })`); R2 rejects a mismatch and nothing is written. Without a declaration, the Worker hashes the stream as it passes and records the result |
| Presigned single `PUT` | The presigned URL carries the declared checksum header (`x-amz-checksum-sha256`) so a store that supports it verifies on write. Portable: S3 and GCS accept an equivalent |
| Presigned multipart (> 100 MB) | Per-part checksums protect the transfer, but the whole-object SHA-256 is not something the store computes. The version is created `pending`; a built-in derivation (ADR-015 §2 — deterministic, bounded, structural) streams the object once, hashes it, and flips the row to `verified` or `failed`. A `pending` version is servable — the bytes are there and the declared hash is recorded — but a `failed` one is deleted and the asset's active version is left where it was |

A version that fails verification never becomes active and never enters a
derived slot. The declared-but-wrong hash is therefore "a name nobody can
read": the harm collapses to a rejected upload.

Serve does **not** re-hash on every read. The cost would be the whole
object per request, and the store's own integrity (ETag, R2's internal
checksums) covers bit rot. What Serve does is expose the verified hash on
the response (`X-Content-SHA256`) so a consumer that wants proof can verify
after fetch — the ledger's authenticity reaching the bytes, on the client's
terms.

### 3. Bytes are stored by content, under a blob layer; URLs stay ID-based

Storage gains a blob layer:

```
blobs/{scope}/{sha256}/{random}         ← one stored copy of the bytes (scope: see below)
assets/{assetId}/v/{versionId}/…        ← unchanged for extracted archives, slots, thumbnails
```

The key says what the bytes are and is unique to one stored copy. The
random part is what makes deletion safe (§5): a key is written for one
upload and never again, so a delete that arrives late can only remove bytes
that had been given up. Two copies of the same content are two objects with
two keys. Nobody finds content by building a key. The ledger, `blob_refs`,
has an index on scope and hash, and a row names the key of its bytes
(`blob_key`).

The **URL identity does not change**: `/files/{assetId}/…` and
`/files/{versionId}/…` resolve exactly as ADR-005 says, through the asset
or version row to the object. Nothing about content addressing is visible
in a URL, which is deliberate:

- URL stability is the whole point of ADR-005. A hash in the path would
  change on every re-upload and give away what the file is.
- Immutability of `/files/{versionId}/…` follows from the key: a version's
  blob is written once, for one hash. The year-long `immutable` cache policy
  (ADR-013 A2) rests on structure, not on discipline.

**Only a declared direct upload is written to a blob key.** The hash is part
of the key, and without a declaration it is known only after the last byte.
A direct `PUT` cannot be buffered (the Worker has 128 MB). A presigned
upload's key is fixed when the session is created, and the URL handed to the
client names it, so it must not depend on what the scope already holds (§4):
a session always uploads to its classic key, and is moved to a blob
afterwards when the scope holds the same bytes ("adoption"). Staging under a
temporary key and copying afterwards would let a session create a blob too,
but for a 250 GiB multipart object the copy is itself a multipart job. So:

| Upload | Stored at | Recorded |
|--------|-----------|----------|
| Direct, hash declared | `blobs/{scope}/{sha256}/{random}`, unless the scope holds the bytes | `sha256`, `integrity` |
| Presigned, hash declared | `assets/{assetId}/{filename}`; once the hash is confirmed, the row moves to a blob of the scope with the same bytes, if there is one | `sha256`, `integrity` |
| No hash declared | `assets/{assetId}/{filename}` or `assets/{assetId}/v/{versionId}/{filename}` (the classic key) | `sha256` (computed), `integrity` |

All are verified as §2 says; only declared uploads take part in
deduplication (§4). The CLI always declares, so its direct uploads (every
new version, and first uploads with `--direct`) land in `blobs/`, and its
presigned first uploads are adopted when the scope already holds their
bytes.

**Only store-verified writes go to a blob key:** a direct `PUT` through the
Worker with the declared hash, where a mismatch writes nothing. Presigned
uploads never write one. A multipart upload is checked part by part, not as
a whole, and could leave wrong bytes under a name that says otherwise.

**Two uploads of the same new content at the same time may both store it.**
Neither waits for the other or is refused, and later uploads share one of
the copies. Making the second one wait or share would mean pointing a row at
bytes that are not confirmed yet, to save one copy in a rare case.

**Scope.** `{scope}` is the workspace ID. A project with no workspace uses
`p_{projectId}`, and a demo upload (no project, one-hour TTL) uses
`_demo_{sessionId}`, the anonymous session that sent it, so demo bytes are
never shared with a workspace or with another session. One scope for all
demo uploads would let any anonymous caller probe for another's file by its
hash. A demo upload without a well-formed session ID has no scope and is
stored at its classic key. So is an upload into a workspace whose ID is not a
single path segment of letters, digits, `_`, `.` and `-`, or could be mistaken
for one of the other two kinds; an external directory chooses its own IDs. The
scope is the unit of deduplication in §4.

Extracted archive entries and derived slots keep their per-version prefix.
Their hashes are recorded in the extraction manifest and slot metadata
(ADR-015 §3), and content-addressing them individually is a follow-up. The
small-file count makes a blob-per-entry layout a different cost question.
See "Hashes of extracted entries" below for what the manifest records.

### 4. Deduplication is invisible to the uploader, and scoped to the workspace

The blob key includes the scope on purpose. Deduplication — one blob for
many versions — happens **inside a scope only**, and even there **no answer
shows it to the uploader**. The time an upload takes can (see below).

- **The bytes are always transferred.** Every upload sends the whole file,
  and the server reads all of it, even once a match is certain. There is no
  hash-only request: an empty body with a declared hash is an upload of zero
  bytes, checked like any other (422 unless the hash is that of zero bytes;
  400 if it is labelled gzip),
  and the answer is decided without consulting the ledger. A presigned
  session always issues upload URLs.
- **What a duplicate saves is storage, never bandwidth or time.** A direct
  upload whose bytes the scope already holds is received and hashed in full,
  then not written. A presigned upload is stored at its own key and, once
  its hash is confirmed, moved onto the existing blob; its own object is
  deleted a grace period later.
- **No response depends on a duplicate.** The status, the fields, the jobs
  that are created and listed, and the storage usage (ADR-004, charged per
  row as if every row were a copy) are the same whether or not the bytes
  were new. No blob creation time, no reference count. A quota that fails to
  move on a duplicate would itself be a signal.
- **Entity tags stay what they were.** Serve records a presigned upload's tag
  on the row (`store_etag` on an asset, in `meta` on a version). After a switch
  to a blob, the original's `ETag` and the tags of zip entries read in place
  still use that tag. For a single file, Serve lists `hash` as `md5:<hex>`
  only when the tag contains exactly 32 hexadecimal digits, ignoring one
  pair of surrounding quotes. Tags with a part count and weak tags do not qualify.
  The shape is only a hint. A store can use 32 hex digits for something
  other than an MD5. Where sync has to compare that value, a different one
  means another download, even if the bytes are unchanged. The current CLI
  uses verified SHA-256 first when it describes the bytes on disk. Older
  clients that fall back to size alone when `hash` is absent can miss changes
  of the same size. Those are
  builds of the CLI from before `0e56c503` (#267). Upgrade them before the server.
- **No text names the key.** A stored job error can quote the store's client or the
  extractor's log. The extractor and the verifier take the key out of every
  error before they cut, save or report it.
- **What a client sees never depends on the ledger.** A presigned URL names
  its object key, so a session's key is always its own classic key; a key
  chosen by what the scope holds would answer the question. A session is
  never refused, delayed or redirected because another upload of the same
  bytes is in progress.
- **The work matches, the time does not.** Both kinds of direct upload read
  the whole body, make one store round trip at the end (the `put`'s commit, or
  a `head` of the existing blob) and write the same row. But a new body also
  waits for the store to take it. Where the store is slower than the client,
  an upload of bytes the scope holds ends sooner, also when the body does not
  match its hash. So someone who knows only a hash can learn whether the scope
  holds those bytes. Today everyone who can upload in a scope can read all of
  it, so this tells them nothing new. Adoption of a presigned
  upload changes which statements ride in a write that happens anyway, and
  the superseded object is deleted later by the cleanup cron, not inline.
- **Every upload writes the ledger once before its bytes** (§5), whether or
  not the scope holds them. A direct upload always reserves a key and then
  looks the content up; when it shares a blob, the row write retires the
  reservation. A session reserves its own key and looks nothing up.

Why inside a workspace too. Everyone in a workspace can read its assets
today, so "this file is already here" would tell them nothing. That stops
holding once per-project roles arrive (ADR-016: an account may start honouring `resource_id`
without a Serve release). Then an editor of project A could learn that
project B holds a file — or, by uploading its hash, obtain it. Making
deduplication invisible everywhere removes the need to reason about who
may read what inside a scope.

It is not invisible in time yet. **Closing that gap is a condition for
per-project read roles**: before a caller may upload in a scope without being
able to read all of it, a direct upload has to write its body in every case and
leave the extra copy to the sweep, or be limited to the project's own bytes.

The workspace scope stays, for two reasons. It is defence in depth: if
anything about a duplicate ever did leak, it would leak only inside one
tenant. And it keeps a blob's lifecycle inside one tenant: references,
grace periods and deletion never cross workspaces, and deleting one
workspace's assets never touches another's bytes.
`runtime/node/blob-secrecy.test.ts` runs one script twice, once while another
scope holds the same bytes and once while it holds other ones, and requires
equal responses, jobs, and calls to the store and the ledger. A second run
inside one scope requires equal responses only, since the calls differ there.
For the same reason the API names the format of a container index and not its
key.

Bytes held only in another workspace are written again for this one, and
cross-tenant storage saving is given up. Cross-tenant bandwidth saving was
never on the table, since saving it is the leak.

Public assets (`access: public`, ADR-014) are the one place where
cross-workspace sharing would be harmless — anyone can read them anyway. It
is **not** done in this ADR: an asset can go from `public` to `restricted`,
and untangling a shared blob at that moment is exactly the kind of
special case that grows. Revisit if PLATEAU-scale public datasets make the
duplicate storage cost real.

### 5. Order of writes, and when bytes may be deleted

The order is **record the key, then the bytes, then the hash, then the
row.** A row is written only after its bytes are in place and either verified
or explicitly `pending`. There is never a signed reference (a version row, a
slot entry, a `derivedFrom`) to bytes that are not there.

Deleting is the hard half. An object store has no transaction with the
ledger, a request can stall between any two calls, a call can take effect
after it reported an error, and cleanup runs can overlap. So no step may
rely on how long another one takes. `blob_refs` records every original that
an upload may still write or that waits to be deleted, and every blob a row
uses. Five rules hold at every moment:

1. A key is reserved at most once, before anyone can write it, and is never
   used again. The database refuses a reservation that reaches it an hour or
   more after it was sent, by its own clock. Otherwise one that is executed a
   second time after the sweep would bring the key back without its object.
2. `ready` means that the bytes are stored and their hash is confirmed. A
   reservation is `uploading`. One that was cancelled or refused while
   its URL still works is `cancelled`: no row can use it, and the sweep treats it alike.
3. A row takes its bytes only from its own upload's `uploading` reservation
   or from a `ready` blob. The check is part of the batch that writes the row;
   when it fails, nothing of the batch is written.
4. The only way out of `ready` is `deleting`, at zero references, in one
   conditional statement. No row can use a `deleting` key again. The object
   is deleted after that, and the record last.
5. After every batch, `ref_count` equals the number of asset and version rows
   that name the key.

```
            blob row written          no references for a day
 uploading ──────────────────▶ ready ─────────────────────────▶ deleting ──▶ (no record)
     │                                                              ▲
     ├── classic row written ──▶ (no record)                        │
     ├── given up, shared or adopted ──▶ retired ───────────────────┤
     ├── cancelled while its URL works ──▶ cancelled ───────────────┤
     └── never finished ────────────────────────────────────────────┘
```

These rules decide both hard races. A sweep that stalls before its delete
and wakes up after the same content was uploaded again deletes a key that
nothing will use again, because the new upload has a key of its own. And an
upload that finishes after its reservation was swept finds no `uploading`
record, so its row is refused, and whatever it stored is removed. Any number
of sweeps may run at once.

**Originals at classic keys follow the same rules.** Their keys contain a
random asset or version ID, so they are unique as well. The differences are
that the reservation is dropped when the row is written, since the row alone
owns the object, and that the record has no scope and no hash, so that no
content lookup ever returns a classic key. Reserving a classic key is refused
once its row exists; a reservation that is executed a second time would
otherwise have the sweep delete an object in use.

- **A session** records its key before the client gets any URL, and its grace
  period starts when the last URL expires. That time is taken from the
  lifetime the URLs are signed with. One completion uses the reservation up.
  A concurrent completion returns the version or the current asset if the
  caller still has permission. Usage and references are counted once.
  A completion after deletion is refused even if the client stored the object again.
- **Who may complete a session.** A project's session needs the permission to
  create assets in it, checked again at completion. An anonymous one needs the
  anonymous session that started it. The upload ID is random and not
  published, but it is part of every upload URL, so knowing it is not taken as
  proof of who the caller is. A logged-in caller has no anonymous session and
  is refused.
  For a new asset the upload ID becomes its ID.
  A repeat returns the asset only to a caller who can still create and read
  it. A rejected part list (`400 invalid_parts`) leaves the session and
  reservation open for a corrected list.
- **Deleting an asset** retires its classic key in the same batch, with a
  grace period that starts no earlier than the last possible expiry of a URL
  for it, an hour after the upload began. Until then a client can still put an
  object there. The URLs of an upload in parts can live longer, but write
  nothing once the parts are joined. The classic keys of its versions are
  retired the same way, except those of versions older than 25 hours: a write
  that began before the URL expired has had a day to end.
  Deleting a version from 1 on at a classic key retires it too, with the same
  start of the grace period, and so does deleting version 0 (ADR-005). The
  sweep spares the key of an asset row that has no blob, except when version 0
  of that asset was deleted.
- **An object that arrives after the delete** is not counted by any quota
  (ADR-004), so it does not wait for the sweep. The cleanup deletes the object
  from an hour after the URL expired (`deleteResent`), and keeps the record for
  the sweep, which takes what a very slow write brings in later. When the URL
  expired is worked out from the row: an hour after its `createdAt`, which for a
  version is its completion. A key is done after one delete that worked, and a
  key that was retired after its URL had expired by then is not looked at. A
  run takes up to 50 keys in no fixed order, so keys that the store refuses do
  not hold up the others, but a long list takes several runs. Keys whose row is
  there are skipped, also when that row has a blob by now: a reader may still
  have the object open.
- **URLs signed by an older release** can live up to 24 hours for a single upload
  with a declared size above 7 GiB. For a day after the upgrade, what arrives
  through one after the look above is left to the sweep, and a write that ends
  after the sweep leaves an object without a record.
- **A failed row write** does not delete anything, because the write may have
  been applied or may still arrive. The upload gives its keys up instead: the
  ledger refuses while the row exists, and once the keys are given up the row
  can no longer be written. If the ledger cannot be reached either, the
  reservation simply stays and is swept. A key given up while a sweep is
  deleting its object goes back to `retired`, since the late write may have
  landed after that delete. A failed store write is treated in the same way:
  the object may land after its reservation was swept.
- **A zip whose row is never written** may have left a container index next to
  the original. Nothing records it when it is written, so it follows the key of
  the zip: giving the key up retires the index too, and the sweep that takes an
  open reservation (the client never completed the session again, or the process
  died) records the index in the same batch, for a later round or run to delete.
  Only these two do so. A zip whose row moved to a blob is `retired` as well,
  and that row still reads its index.
- **A session whose hash or size turns out wrong, or whose object is labelled
  gzip and is not**, ends like a cancelled one (see "Implementation status"),
  and no row can use its key from then on. A multipart upload is not finished once its
  session has expired, because its reservation may be gone.
- **A rejected verification, an expired asset and a deleted version** remove
  rows first, with the prefix of their files queued for cleanup in the same
  batch, and bytes second.

**The grace period** (`BLOB_GRACE_MS`, 24 hours) protects readers, not the
ledger: a download or an extraction that looked the key up just before it was
released can go on reading. No upload depends on it. The cleanup cron takes a
fixed share of each state per run, so that many abandoned uploads never hold
up the deletion of unreferenced blobs. An object the store refuses to delete
goes to the back of its queue.

**A count that is wrong must cost storage, not data.** The transition to
`deleting` also checks that no row names the key, and that no row without a
`blob_key` resolves to it as its classic key. If one does, the object stays:
the record of a classic key is dropped, and the count of a blob is corrected.
The same holds for the second line of defence, a listing of `blobs/` compared with the ledger one
page at a time: it deletes an object only if there is no record of it, no row
names it, and it is older than the grace period. It finds bytes that a write
stored after the sweep had already dropped the record.

**What a URL holder can still do.** Until a single `PUT` URL expires, whoever
holds it can replace the bytes of that one asset, also after completion, if the
store neither checks the signed hash nor evaluates the signed condition (§2), or
if an older release signed the URL without them. The recorded hash may then no
longer match. No other row is affected, because a classic key is never shared.
`/files` sends the hash only while the object
still has the tag recorded at completion, if one was recorded, so it does not
send the old hash with the new bytes. The check is as strong as the store's
entity tag, which for a single `PUT` is usually an MD5. The API still lists the row as `verified`
with the hash of the bytes that were checked. For a single file that has not
moved to a shared blob, the file list omits `sha256` and `integrity` when the
object's tag differs from the one recorded at completion.

**Sessions created before reservations existed** carry no mark for one and
are completed under a weaker check: a create never replaces an existing asset
row, and it is refused when the ledger has any record of the key. Deleting an
asset leaves such a record for longer than the session lives, so a completion
that is repeated, or that overlaps the delete, cannot bring the asset back
without its access setting. An asset that the previous release deletes during
the upgrade leaves no record. That path is dead once those sessions have expired, a day after the
upgrade, and can then be removed. No released version stored blobs under
other keys or states, so the ledger has nothing else to convert.

How this is tested: `core/blob/lifecycle.test.ts` runs random interleavings of
uploads, deletes, expiry, verification and up to three overlapping sweeps
against SQLite and the in-memory store. Calls stall, fail before or after
taking effect, run twice, or arrive late, and the clock jumps. After every
step it checks that each row has its bytes and that the counts are right, and
at the end that nothing is left over. It does so with storage by hash on,
switched on and off at random, and off with the previous release serving at
times (`core/blob/previous-version.testing.ts`, §7).

### 6. What this gives ADR-015

Derived artifacts are named by *input hash × processor hash*. With §1 the
input hash exists for every version, and with §3 it is the blob key: a
derivation's identity is `sha256(input) · processorId · processorVersion`,
stable across re-uploads of identical bytes and across workspaces (the
derivation is deterministic by admission; the *storage* of its output is
still per version, per §3). Slot registration by an application records
the output's `sha256` the same way, so a slot is as verifiable as an
upload.

### 7. Rollout

One setting, `BLOB_STORAGE_ENABLED`, decides whether anything is stored by
hash. It is off by default on both runtimes. The release that brings this
ADR is deployed with it off, and an operator turns it on later.

| | Off | On |
|---|---|---|
| Direct upload, declared | classic key, hash verified and recorded | blob, or a reference to one the scope holds |
| Presigned upload, hash confirmed by the store | classic key, hash recorded | as off, or switched to a blob the scope holds |
| Presigned upload, hash not confirmed | classic key, `sha256` and `integrity` omitted | `pending`, with an `integrity-verification` job |
| Wrong declared hash that the store reports | refused | refused |
| `INTEGRITY_BACKFILL_ENABLED` | no effect | hashes rows without a hash |
| Ledger records for classic keys, sweep | yes | yes |
| Rows that have a `blob_key` | read, extracted, verified, deleted, swept | the same |

**Off, a rollback to the release before this ADR is safe**, and so are the
minutes in which both serve. That release sees rows and objects laid out as
it writes them itself, and gets no job or queue message that it would take
for an extraction. Migrations 0012 to 0014 only add nullable columns, a
table and indexes that are not unique, so none of its statements can fail on
them.

It does not know the ledger, however:

- It completes a session without using up the reservation, or writes a row
  for a key that was given up. The sweep finds that a row uses the key and
  drops the record instead of the object (§5).
- A session it created has no reservation and is completed under the weaker
  check for unmarked sessions (§5).
- It completes a session whose reservation the sweep has already taken. That
  needs a request that creates the session and one that completes it, whose
  delays add up to more than a day while both releases serve. The row could
  then lose its bytes; this release refuses the completion.
- It can leave an object that no row uses, as it always could: when a row
  write of its own or a cleanup of its own fails, when a session it created
  is never completed, when a version arrives for an asset that was just
  deleted, and when a client uses a URL that is still valid after it deleted
  the asset. The ledger has no record of these.
- After blob storage was on, its cleanup takes the container index of a blob
  for an object without a record and deletes it a day after it was written.
  Reads then use the zip's own directory, which gives the same answers more
  slowly. Nothing builds the index again.
- The same slower reads are left when it completes a session that this release
  was refusing at the same moment: the sweep keeps the zip that the new row
  uses, and deletes the index that was given up with it.
  An upload in parts has no file left when its row is written between the end
  of the refused or cancelled upload and the delete of its file, which follow
  each other at once. A row that is there before keeps its file.
- A completion by one release that overlaps a completion and a deletion by
  the other can write the row again after its bytes are gone. Two
  overlapping completions can count usage twice. Two instances of the
  previous release have the same races between them.

If every upload and every new session answers 500 and the log says that the
reservation came too late, the database's clock is more than an hour ahead of
the server's (§5). Correct the clock; nothing was stored.

**To turn it on**, set `BLOB_STORAGE_ENABLED` to `"true"` once every
instance runs this release and no rollback to an earlier one is planned.
**From then on, only a release that reads blobs can be rolled back to.** An
earlier one answers 404 for a file stored by hash, and does not release the
reference when it deletes the asset, so the bytes stay for good.

Before that, on both runtimes, the cleanup cron must run, since nothing else
deletes released blobs. On Cloudflare the archive-extractor container of this
release must be deployed, because it hashes the uploads that the store did not
confirm. A verification job that ran out of retries is listed under
`/api/v1/jobs` as `failed` and runs again with `POST /api/v1/jobs/{id}/retry`.
A browser that uploads with a single presigned `PUT` sends
`x-amz-checksum-sha256` and `If-None-Match`, which the bucket's CORS rules must
allow, on R2 as elsewhere, whether the setting is on or off.

**Turning it off again** stops new blobs, switches to blobs and new hash
jobs. It does not move anything: blobs stay readable, are deleted when their
last reference goes, and verification jobs that exist already run to their
end. It does not make a rollback to an earlier release safe.

## Alternatives Considered

### Hash in the URL

`/files/{sha256}/…` — content addressing all the way to the consumer.
Rejected: it breaks ADR-005's stable URLs (every re-upload is a new URL),
leaks the hash of private data to anyone who sees a link, and gains
nothing the version-ID URL does not already give once the version is
backed by a blob.

### Global deduplication

One blob per hash across the whole deployment. Rejected for the reason in
the Context: it turns upload into an oracle for "does anyone here have this
file", which is unacceptable under ADR-014 and unnecessary for the storage
bill at Serve's scale. Workspace-scoped, invisible deduplication keeps the
storage saving where it is cheap to keep and gives it up where it is not.

### Proof of possession instead of scoping

Answer a hash-only upload with a challenge (send bytes at these offsets)
before short-circuiting. Rejected as the primary defence: it stops an
attacker who knows only the hash, not one who holds the file — and the
marketplace threat is the latter, who could still learn that the bytes are
already stored. There is no hash-only upload at all (§4),
so there is nothing for a challenge to guard.

### No hashing; keep the convention

Rejected. ADR-015 cannot name derivations without an input hash, and
ADR-014 makes "these bytes are what was uploaded" a claim worth being able
to prove. The cost — one hash column, one verification path per upload
route — is small.

## Consequences

### Positive

- The ledger's authenticity reaches the bytes. A consumer can verify after
  fetch; a swapped object is detected; a mistaken client claim rejects the
  upload rather than poisoning the store.
- Version immutability is structural. The year-long cache policy stops
  depending on nobody ever overwriting a key.
- Identical bytes inside a workspace are stored once, and the CLI's
  `file sync` gets a real content hash instead of an ETag that may or may
  not be an MD5.
- ADR-015's derivation keys have their first element.
- Deduplication cannot be used to probe other tenants, other projects, or
  other anonymous sessions: nothing an uploader sees depends on it.

### Negative

- A new layer (`blobs/`) and two new ledger tables/columns; a migration
  that backfills `sha256` for existing versions by reading them once (a
  cleanup-cron job).
- Presigned multipart uploads spend one extra full read to verify, and
  are `pending` for that window. For a 250 GiB archive that is minutes.
- No cross-tenant storage saving, by design. Ten workspaces holding the
  same PLATEAU archive hold it ten times.
- No bandwidth saving anywhere, by design: a re-upload of
  bytes the workspace holds is a full upload.
- The Node runtime (ADR-012) has no store-side checksum on `put`; it
  verifies by hashing the stream in-process, which is what it already does
  for everything else.

## Follow-ups

- Migration plan: settled by P4 (see Implementation status). There is no
  `unknown` state; a pre-ADR row omits both fields until it is hashed.
- Content-addressing extracted archive entries and slot contents
  individually (a blob-per-file layout) — a separate cost question. If
  ADR-018 serves zip entries in place from the archive's blob, an entry is
  a byte range of that blob and the question applies only to archives that
  are still extracted.
- Whether `public` assets should share blobs across workspaces once a real
  duplicate-storage bill exists.
- A `sha256` on `derivedFrom` links (ADR-015 §3a) so a loose link can at
  least say which bytes it meant.

## Implementation status

**P1a — integrity, no storage layout change (done).** Object keys are as
before; there is no `blobs/` layer yet.

- Ledger: migration `0012_content_sha256.sql` adds `sha256` (lowercase hex)
  and `integrity` to `asset_versions` **and** `assets`. The asset row needs
  them because a first upload creates no version row (ADR-005); its hash
  lives where its `size` does. NULL on both means "stored before ADR-017";
  the API omits the fields for such rows.
- Declaring: `X-Content-SHA256` on `POST /api/v1/assets` and
  `POST /api/v1/assets/{id}` (64 hex characters, any case, stored lowercase;
  malformed → 400), and a `sha256` field on `POST /api/v1/assets/uploads`.
- Direct `PUT` through the Worker: `FileStorage.put` takes the declared hash
  and returns the SHA-256 of what it stored. The R2 adapter passes a declared
  hash to `bucket.put(…, { sha256 })` and otherwise hashes in line through
  `crypto.DigestStream`; the memory adapter (Node) hashes with `node:crypto`
  and writes nothing on a mismatch. A mismatch is `ChecksumMismatchError` →
  **422**, with no object and no row. Either way the row is `verified`.
- Presigned single `PUT`: the session must declare the hash (400 without it,
  for a first upload and for a new version). It is signed into the URL as
  `x-amz-checksum-sha256` (base64), together with `If-None-Match: *`, and the
  session response lists both in `headers`. A store that checks the signature
  refuses a request without them.
  Both exist because the URL outlives the completion: a store that checks the
  hash takes no other bytes, and one that evaluates the condition takes no
  second write. The key belongs to one session, so the first write is always
  allowed. A client that lost the answer to its `PUT` sends it again. If it
  then gets 412, an object is already there, and it goes on to the completion;
  the CLI does. Where the store checks the hash, that object is the client's
  file. Where it does not, the completion compares the hashes, if the store
  reports one or storage by hash is on. Thumbnail URLs carry neither
  header, because a thumbnail may be made again. A server without presigned
  uploads answers 501 before it asks for the hash, because older clients that
  send none then upload directly. R2 checks the hash (see Open issues), but not
  every store does. Completion therefore
  trusts only what the store itself reports: when `head` returns a SHA-256
  for the object (R2 `checksums.sha256`), the row is `verified` (a
  different hash from the declared one is answered with 422);
  when it does not, the declared hash is recorded as `pending`, or not at
  all while storage by hash is off (§7).
- Presigned uploads of any kind: a presigned URL does not limit how much a
  client stores under it, so completion compares the stored size with the
  declared one. A larger object is answered with 422, like a mismatch. The
  declared size of an upload labelled gzip is the size before compression, so
  there the object may be a seventh and 1 KiB larger than declared.
- A completion that refuses the object ends the upload as a cancel does
  (ADR-004). An object that came in parts is deleted at once. A single one goes
  with its reservation, which is `cancelled` until then. A retry gets the same
  answer while the record of the session is there.
- Reads: `/files` sends `X-Content-SHA256` (CORS-exposed) only when the body
  is the upload's own stored bytes (whole, ranged, or gzip passed through),
  the row is `verified`, and the object was not replaced since completion (§5);
  never for extracted entries (see "Hashes of extracted entries"), decompressed
  bodies, thumbnails or `404.html`. Asset and version JSON carry `sha256` and
  `integrity`.

**P1b — the verification job (done).** Every presigned upload the store did
not vouch for is now hashed once by Serve.

- Scope: a first upload through an upload session. The job settles the
  **asset** row. A new version uploaded through a session has a job of its own,
  which settles only that version (ADR-005, Presigned Upload). Completion records `integrity: "pending"` for a
  declared multipart or unconfirmed single PUT (with the declared `sha256`)
  and, new in P1b, for an undeclared presigned upload (no `sha256`), and
  writes an `integrity-verification` job in the same batch as the asset.
- Job: a new job type, `integrity-verification` (`JobType` in the OpenAPI
  document), on the existing machinery: the extraction queue carries its
  messages (`kind: "integrity-verification"`), the cleanup cron re-sends it
  when it is stuck or failed, and `/api/v1/jobs` lists it. Its ID is its own;
  the asset's `jobId` stays the extraction's. The failure class of ADR-018 §6
  is derived from the job type (`jobFailureClass`, `core/job/model.ts`)
  rather than stored, since every job of a type has the same class:
  extraction is "missing feature", verification "rejected version".
- Verdict (`core/integrity/verification.ts`): the verifier only reports the
  hash; Serve compares. Nothing declared, or a match → `verified` with the
  computed hash. A mismatch → the asset is deleted through the ordinary
  `deleteAsset` use case (rows, bytes, extracted output, usage counters, site
  hosts released), the archive's extraction job is closed, and the
  verification job ends `failed` with its retry count past the budget.
  The stored error keeps both hashes. The API returns `SHA-256 mismatch`. A mismatch is final. A read
  error is transient: the job fails with budget left and the cron re-runs it;
  if it runs out of retries the upload stays `pending` and servable and no
  `status` is touched. `failed` is therefore never written to a row: a
  rejected upload has no row left to carry it. The uploader is not notified
  beyond the job record; there is no notification channel yet.
- Active version: a rejected first upload has no versions to protect,
  because while a *declared* first upload is pending the asset refuses new
  versions with `409` (`UploadUnderVerificationError`). An undeclared one
  cannot fail, so it does not block. When the job runs out of retries the
  asset keeps refusing versions, since a retry of the job may still reject the
  upload. The answer then has the code `verification_stopped` and names the job
  to retry, because waiting does not help. "The active version is left where it
  was" then holds trivially: the only thing deleted is the asset that never
  had another version.
- Archives: verification runs in parallel with extraction, since a pending
  upload is servable. A rejection deletes the asset while the extractor may
  still be writing; the extractor checks `/api/internal/assets/:id/exists`
  at every checkpoint and stops at the 404. Its final status report, which
  comes after its last write and its log, finds the asset gone and re-queues
  the asset's prefix in `cleanup_pending`, so the cron removes what it wrote
  after the delete. The cron also now closes extraction and verification jobs
  whose asset is gone instead of skipping them every tick.
- Where it runs. Cloudflare: the archive-extractor image in `MODE=verify`
  (`container/archive-extractor/verify.go`), launched through the extractor's
  Durable Object class under its own name (`verify:{jobId}`). It needs what
  extraction needs (S3 credentials, the callback secret, long lifetimes), so a
  separate container class would duplicate the image and the lifetime
  handling for nothing. It streams the object over the S3 API, resumes a
  broken read at the offset it reached (up to five attempts), and starts over
  when the ETag or the size shows that the object was replaced meanwhile, or
  when the store sends no ETag. It posts
  `running` every two minutes, and reports `completed` with `sha256` or
  `failed` to `POST /api/internal/jobs/:id/status` with
  `INTERNAL_API_SECRET`. Node: `ContainerLauncher.verifyIntegrity` hashes in
  process and returns the hash, which the queue consumer settles at once.
  `core/` sees one port and does not branch on the runtime. On Cloudflare an
  object of up to 32 MiB is read and hashed in the queue consumer
  (`adapters/cloudflare/small-object.ts`), and only a larger one starts a
  container. Otherwise every small upload would start one, for longer than the
  read takes, and hold an instance that extraction needs.
- Ledger safety: the job-status callback rewrites the asset row from a copy
  read earlier, so the asset upsert keeps `sha256` / `integrity` once the row
  is `verified`, whatever the copy says.

**P2: the blob layer (done).** Declared direct uploads are stored in
`blobs/`; everything else keeps its classic key. URLs, responses and usage
accounting do not change.

- Ledger: migration `0013_blob_layer.sql` adds `blob_key` to `assets` and
  `asset_versions` (NULL is the classic key) and the table `blob_refs` (`key`,
  `scope`, `sha256`, `ref_count`, `state`, `zero_since`). `blob_key` is written
  with the row and moves at most once, from classic to a blob, by adoption.
  The asset upsert keeps an existing value over the model's, so a stale copy of
  the row cannot undo it.
- Readers resolve the original through `originalKey` (`core/blob/model.ts`):
  `/files`, the file listing, extraction launches and retries, thumbnail
  messages, the verification message's `objectKey`. Extracted entries,
  thumbnails and slots stay under the asset's prefix. The extractor and the
  verifier read the key they are given. `blobKey` is on the domain model but
  not in the API: `core/asset/response.ts` drops it.
- Row writes (`adapters/sql/blob-refs.ts`, `originalStatements`): the caller of
  `AtomicWrites.createAsset` or `createVersion` states where the row's bytes
  come from (`OriginalSource`), and the batch checks the record. D1 has no
  interactive transaction and `RAISE()` works only in triggers, so a check that
  fails inserts a row with a NULL `state`, which the NOT NULL constraint
  refuses, and the batch with it.
- Rows are written once: a create never replaces an existing asset, and a
  version is refused when its asset is gone.
- Deletes: `deleteAsset` releases the references the asset row and its versions
  hold, counted from the rows inside the batch. `AtomicWrites.deleteVersion` is
  one atomic write of row, reference and usage. No path deletes a blob inline.
- Cleanup cron (`sweepBlobs`, `core/blob/usecase.ts`), after the prefix drain
  and on the same subrequest budget, of which 30 are kept for it: up to 100 due
  records of each state at a time, in up to five rounds, then one page of 200
  keys of `blobs/`. Each step of a round is one statement or one store call for
  the whole page, so a run sweeps at least what a run can expire. An object the
  store refuses to delete keeps its `deleting` record, moves behind the others
  and is tried again by the next run; it holds up nothing else. The listing cursor lives in the `cache` KeyValue;
  losing it restarts the listing.
- A single-request upload through the compatible APIs (ADR-019), and an import from an
  upstream, reserve their classic key in the ledger like any other upload without a
  declared hash. The commit of a resumable or multipart upload writes classic keys
  under its own generation hold and takes no part in the ledger. When its row write
  fails it looks the row up, removes its bytes if it is not there, and keeps
  them if the lookup fails. Every upload names its check, the ledger or such a
  lookup (`RowCheck`, `core/asset/usecase/shared.ts`); there is no default.
- Usage (ADR-004) moves per asset and version row by the row's size, whether or
  not the bytes are shared.

**P3: deduplication inside the scope (done).** An upload of bytes the scope
already holds does not keep a second copy.

- What can be shared: a `ready` blob of the uploader's own scope that a row
  references. One at zero references would do as well, but a sweep may take it
  while a long upload is still arriving.
- Direct uploads, first upload and new version (`storeDirectUpload`,
  `core/blob/direct-upload.ts`). The body is read to the end and hashed through
  `FileStorage.digest` (R2: `crypto.DigestStream`; Node: `node:crypto`), which
  stores nothing and checks the length as `put` does. A mismatch is 422 and an
  overrun 400, as for a fresh upload. Then the blob is `head`ed in place of the
  `put`: one store round trip for another, and it confirms the object is there
  before a row points at it.
- The row of a shared upload is the one a full upload would have written:
  `size` from the stored object, `contentType`, `contentEncoding` and
  `originalSize` from the request, the declared `sha256`, `verified`. `/files`
  serves an original by its row, never by the object's metadata.
- An empty body with a declared hash is checked before the ledger is looked at:
  422 unless the hash is that of zero bytes, which stores (or shares) an empty
  file. Without a declaration, or labelled gzip, `Content-Length: 0` is 400.
- If the blob is no longer `ready` when the row is written, the batch fails and
  the route answers **409** (`BlobUnavailableError`, code `blob_unavailable`):
  the body is gone by then and was not stored, and the client uploads again.
  It takes an upload longer than the grace period, or a blob whose object the
  store does not have. Such a blob is not offered again, so the next upload
  stores the bytes. The error is recognised by reading the record again, not by
  parsing a driver's message, and its text does not mention a stored copy.
- Presigned sessions (`core/asset/usecase/create-upload-session.ts`) always
  issue URLs for their own classic key, and record the scope
  (`UploadSession.blobScope`) for later. They never answer 409.
- Adoption (`core/blob/adoption.ts`). Once a declared upload's hash is
  confirmed, at completion when the store vouched for it or when the P1b job
  matches, and the scope holds a blob to share, the row is switched to it in the
  write that happens anyway. The same batch retires the classic object, guarded
  on the asset still having no `blob_key` and the blob's hash. The P1b job adopts
  only if the object still has the entity tag recorded at completion, which
  costs one `head` for every declared match, adopted or not. The blob's object
  is `head`ed before the row gives up its own, or the row's own when there is no
  blob. A blob whose object is missing is not adopted and not offered again. If
  the blob is no longer `ready`, or no longer offered, when the row is written,
  the write is repeated without adoption and the row stays on its classic key. Responses, jobs, usage and the request's store round trips
  are the same with and without adoption. Undeclared uploads are never adopted.
- The classic object goes after its grace period, not inline: an extraction
  launched at completion can read it for hours, and an inline delete would be a
  round trip that a request without adoption does not make.

**P4: backfill of pre-ADR rows (done).** Assets and versions stored before
ADR-017 get their hash recorded by a background job. URLs, responses and
usage accounting do not change, and nothing moves into the blob layer.

- Where the hash is computed: the P1b verifier, unchanged. Cloudflare runs
  the archive-extractor image in `MODE=verify` (the container only hashes
  and reports, and never sees a declared hash, so it needed no change);
  Node hashes in process through the same `ContainerLauncher.verifyIntegrity`
  port. Small objects are hashed in the queue consumer here too.
- Job: a new type, `integrity-backfill` (`JobType` in the OpenAPI document),
  rather than a mode of `integrity-verification`. Verification settles only
  asset rows and can delete the upload; the backfill settles asset and
  version rows and must never delete anything, and the job type is what
  `jobFailureClass` and the status callback branch on. Its failure class is
  a new one, `slower-reads` (ADR-018 §6's optimisation class): nothing a
  reader sees depends on the job, so a failure is retried and then closed,
  and no `status` or `integrity` is ever written by it. It rides the
  extraction queue (`kind: "integrity-backfill"`, `ContextDeps.backfillQueue`)
  and is handled after extraction in a batch. The container reports to the
  same `POST /api/internal/jobs/:id/status`, which dispatches on the job type.
- Selection and pacing (`enqueueIntegrityBackfill`, `core/integrity/backfill.ts`):
  a cleanup-cron step after the blob sweeps, on what is left of the shared
  subrequest budget. It counts the backfill jobs still open (not completed,
  retry budget left) and tops them up to `INTEGRITY_BACKFILL_BATCH_SIZE`
  (default 2) with one page of rows that have no `sha256`, no `integrity`,
  no blob key and **no `integrity-backfill` job of any status**: assets
  first, then versions, oldest first; nothing depends on the order. The
  batch size bounds open jobs, not only new ones per tick, so a few
  multi-hour reads cannot pile up and take the extractor's `max_instances`
  from extraction. `INTEGRITY_BACKFILL_ENABLED=true` turns the step on, together with
  `BLOB_STORAGE_ENABLED` (§7); it is off by default, because turning it on
  is a capacity decision. Migration
  `0014_integrity_backfill.sql` adds partial indexes over the unhashed rows,
  so the page does not scan every asset every tick and the index is empty
  once the backfill is over.
- No new row state. The job row is the only marker: it is saved before the
  message is sent, so the next tick never selects the row again, and a
  failed send leaves a `pending` job that the cron's retry pass re-sends once
  it is stuck. Readers see either no hash (fields omitted, as for every
  pre-ADR row) or `verified`. Marking the row `pending` while it is hashed
  was considered and rejected: a row whose object is missing would then stay
  `pending` for good, which claims a check is under way when none is.
- Writing the result (`applyBackfillResult`): one batch of the job and a
  conditional `UPDATE` (`SqlIntegrityBackfillStore.complete`) that sets
  `sha256` and `integrity: verified` only while the row still has no hash, no
  integrity and no blob key, and still has the filename its key was built
  from. A row deleted meanwhile closes the job `failed` ("no longer exists");
  a row hashed meanwhile closes it `completed` and keeps its hash. The asset
  upsert's rule that a `verified` row keeps its hash protects the result from
  stale rewrites (the extraction callback). `blob_key` stays NULL.
- Missing objects: before starting a run the consumer `head`s the row's key,
  and a `failed` report is checked the same way. When the store answers "no
  such object", the job is closed (`retryCount` past the budget) and a warning with
  the key is logged; nothing is written to the row. Because the
  row now has a job, it is never selected again. Any other read failure is
  transient and retried; when the retries run out the job is closed and the
  row stays as it was. `POST /api/v1/jobs/{id}/retry` re-runs either.

**P5: the CLI declares every upload (done).** Every CLI upload declares the
SHA-256 of the bytes it sends, and `file sync` compares by SHA-256 where the
ledger has a confirmed one. Code: `cli/transfer.ts` (uploads), `cli/hash.ts`
(streaming hashes), `cli/sync-compare.ts` (sync).

- When the hash is computed: before the first request, always. A single `PUT`
  carries it as the signed checksum, and a direct upload sends it ahead of the
  body. A file of up to 1 GiB is already read into memory for the upload, so it
  is hashed from that buffer. A larger file is streamed from disk, so it is read
  twice: once to hash it, with a progress line on stderr, and once to upload it.
- What the hash covers: the bytes sent, after the CLI's own gzip. Every upload
  states its encoding, so the CLI never predicts the server.
- Encoding on sessions: `POST /api/v1/assets/uploads` takes an optional
  `contentEncoding`, `gzip` or `identity`. When given, the server stores exactly
  that encoding and the response echoes it; any other value is 400. When
  omitted, the server decides with `shouldCompress`. A client that then hashed
  the plain bytes, and is told `gzip`, has to start another session. If a server answers a different encoding, the CLI stops with an
  explanation instead of uploading bytes its hash does not name. Mirroring
  `shouldCompress` in the CLI was not chosen: the two copies would have to agree
  forever.
- `partCount` is computed from the bytes the CLI sends, not from the raw size.
- Upload errors use the REST API's `Problem` schema. Both `code` and `detail`
  are required. The CLI branches on `code`. Only codes in the OpenAPI
  document's `x-error-codes` map are stable. Uploads use `checksum_mismatch`
  (422), `upload_under_verification`, `verification_stopped`, and
  `blob_unavailable` (409).
- What the CLI does with each 409:
  - `upload_under_verification`: it waits, polling `GET /api/v1/assets/{id}`
    (5 s, doubling to 60 s) rather than sending the body again, and uploads the
    version once the asset is no longer `pending`. `--wait <minutes>` on
    `asset upload` bounds the wait (default 30; 0 fails at once). A 404 while
    waiting means the first upload failed verification and was deleted, and the
    CLI says that.
  - `blob_unavailable`: retried at once, up to twice.
- `file sync` compares size and verified SHA-256 for an unencoded file.
  Otherwise it compares the optional `md5:` value or the CRC-32 and size of
  an entry read in place. Without a comparable hash it downloads the file.
  For gzip storage, a matching MD5 or CRC-32 is enough unless the local
  file starts with the gzip signature. In that case, sync downloads again
  if the verified SHA-256 is missing or matches the local file. A match
  identifies the compressed bytes in storage. A different SHA-256 lets
  sync skip a decoded tile that is itself gzip.

**Hashes of extracted entries (done).** The extractor hashes each entry's
upload as the storage client reads it, so no entry is read twice or held in
memory. The manifest line gains `sha256` and `integrity: "verified"`, the names
an original uses, and the file listing passes them on.

- The hash names the stored bytes, after gzip when the entry is stored
  gzipped. `hash` stays the MD5 of the entry's own bytes. `verified` has its §1
  meaning: Serve computed the hash over the bytes it stored. The archive
  declares nothing to compare with.
- No hash is better than a wrong one. When a path was stored more than once
  with different bytes, or one upload of it failed and another succeeded, in
  either order, the manifest lists the path without `sha256` and `integrity`.
  A failed upload may still have been written, and last. This happens when a tar
  repeats a name, and when a resumed run stores other bytes than the run before
  it. Of the zip entries that end up under one path, only the last is stored,
  and it keeps its hash. A path stored again with the same bytes keeps its hash
  too.
- One case is not covered. A tar repeats a name, the run stops after it stored
  the later entry and before it noted that, and the client replaces the
  archive through a URL that is still valid. If the new archive has the name
  once, the next run may list the hash of bytes that were replaced.
- When lines for a path disagree, the last stored one gives the size and MD5.
  The final manifest is then built in a second pass, and the first pass stores
  nothing, so a listing never shows a hash that is taken back later.
- Both formats stay readable. Manifests and checkpoint chunks from before this
  change have no such fields and list as they did. Readers of the old format
  ignore the new fields. An archive extracted earlier gets hashes only when it
  is extracted again; the backfill covers originals only.
- The manifest stays bounded by the existing entry cap: a listed entry grows by
  about 100 bytes. A failed upload adds one line to the job's temporary chunks,
  never to the manifest, and none when its path is longer than the 1,024 bytes
  a key can have.
- `/files` does not send `X-Content-SHA256` for an extracted entry. The hash is
  known only when the upload ends, too late for the object's own metadata, so
  it lives in the manifest. Finding it there would cost an extra store read of
  a file that grows with the archive, on each request. The listing has it.
- A zip entry served or listed in place has no SHA-256, because Serve has not
  hashed its bytes. The listing shows the archive's CRC-32 as `crc32:` in
  `hash`. That finds accidental damage only: whoever makes the archive chooses
  both the bytes and the CRC-32, so it is no protection against tampering.

**Open issues.**

- R2 checks a presigned single `PUT` that declares its hash. On a real bucket
  on 2026-12-25 it refused other bytes with `400 BadDigest`, before and after
  completion, and a missing or changed hash header with `403`. It also honoured
  `If-None-Match: *` sent along with a presigned URL: a second write got `412`,
  before and after completion, and the file stayed the same. In that test the
  header was not part of the signature, so the signed form is not confirmed. A
  store that ignores the condition still takes no other bytes. A store that refuses it cannot
  take single presigned uploads at all; there is no setting to leave it out.
  **To check another bucket**, or another store that accepts the signing region
  `auto`, take a bucket
  that holds nothing of value and a key that may read, write and delete in it,
  put them into `CHECK_S3_ENDPOINT`, `CHECK_S3_BUCKET`, `CHECK_S3_ACCESS_KEY_ID`
  and `CHECK_S3_SECRET_ACCESS_KEY`, and run
  `npx tsx scripts/check-presigned-checksum.ts`. For R2 the endpoint is
  `https://<account>.r2.cloudflarestorage.com`. Six times `yes` means that the
  store accepts a correct upload, refuses other bytes, a missing header, a
  changed one and a second write, and keeps the hash. The Worker reads the hash through its R2 binding, not through the S3
  API, so finish with Serve itself: upload a file through a session that
  declares `sha256` and complete it. `integrity` is `verified` in that answer
  if the binding reports the hash, and `pending` or absent if not.
- The R2 adapter recognises a checksum mismatch by the error message
  (`/sha-?256|checksum|digest|10037/i`). R2 has no typed error for it; if
  the wording changes, a mismatch surfaces as 500 instead of 422.
- Verification of an object over 32 MiB runs in the archive-extractor container
  and shares its `max_instances`, so it competes with extraction for capacity. The P4
  backfill does too; `INTEGRITY_BACKFILL_BATCH_SIZE` bounds its share, but
  nothing yields to extraction when the instances run out.
- A rejected upload is recorded only on its job. There is no channel to
  notify the uploader (ADR-018 §6 asks for one).
- `deleteAsset` leaves job rows behind, so the jobs of a deleted asset stay
  listed. This predates ADR-017.
- The orphan sweep needs the store to report when an object was written. R2
  and the memory adapter do; a store that does not leaves orphans alone. A full
  pass over `blobs/` takes one tick per 200 keys.
- Rows stored before P2 have `blob_key` NULL and stay at their classic keys,
  and P4 leaves its rows there too. P4 provides the hash such a move needs,
  so what is left is a copy per object into `blobs/` (a
  multipart job for a large one) and switching the row's key with a
  reference taken; nothing does it yet. Until then those rows take no part
  in deduplication.
- Backfill rows that cannot be hashed — the object is missing, or the reads
  kept failing until the retries ran out — stay without a hash. They are
  recorded only as closed `integrity-backfill` jobs; finding them means
  listing those jobs, and only a manual retry runs one again.
- Backfill jobs are listed under the asset's project or session like its
  other jobs, so users see maintenance jobs they did not start. The OpenAPI
  `JobType` enum gained `integrity-backfill`.
- The backfill's selection and its job insert are separate statements. Two
  cron ticks running at the same moment could both select a row; the result
  is one duplicate read, and the second write finds the row hashed and does
  nothing.
- An empty file can be uploaded directly only with
  `X-Content-SHA256: e3b0c442…b855` (the hash of zero bytes); without a
  declaration `Content-Length: 0` is 400.
- Presigned uploads never create a blob (§3): a file first uploaded through
  a session is stored at its classic key and is deduplicated only against
  blobs that direct uploads created. The CLI uploads first uploads through
  sessions, so two large first uploads of the same file are two objects
  until one of them is re-uploaded directly (as a version). Promoting a
  confirmed classic object into the blob layer — a server-side copy, a
  multipart copy for a large one — would close this; nothing does it yet.
- The time of a direct upload can show whether the scope holds the declared
  bytes (§4). A new body waits for the store, a held one is only read and
  hashed; with a store slower than the client the difference is as long as the
  write. A wrong body shows it too, so the hash is enough to ask. Writing the
  bytes again in every case would close it, at the cost of the write it saves.
  That is a condition for per-project read roles.
- A store that limits how much it holds refuses a new body when it is full,
  while a duplicate, which needs no room, is accepted.
- A blob that serves several direct uploads has one entity tag. On a store
  whose tag is the MD5 of the bytes (R2, the in-memory store, S3 without KMS)
  each upload would have had the same tag anyway. On one that gives every
  object its own tag, equal tags show inside a scope that the bytes are shared.
- An unfinished multipart upload is not aborted. The bucket needs a lifecycle
  rule that removes incomplete multipart uploads. R2 has one by default, after
  seven days; other stores need it added.
- On a store that neither checks nor reports the hash signed into a `PUT` URL,
  an uploader can replace the object between completion and verification. The
  row is then left on its own key unless the object still has the tag recorded
  at completion. Swapping the bytes back and forth around that check can still
  leave the uploader's own file with the tag of other bytes.
- Adoption keeps two copies of the bytes, the blob and the retired classic
  object, until a day after the switch, or after the upload's URL expired when
  that is later.
- The commit of a resumable or multipart upload (ADR-019) whose row write reports an error decides
  by reading the row back whether to keep its bytes. A write that arrives after
  that check leaves a row without bytes, and a failed delete there leaves bytes
  without a row. A row write that is executed again after its version was
  deleted brings the row back without bytes. Reserving those keys in the ledger too would close all three.
- An upload that takes more than a day between reserving its key and storing its
  bytes may find the reservation swept. It then gives the key up, which records
  it again. If that write fails too, an object at a classic key stays without a
  record.
- A store that applies a write more than a day after it reported an error can
  leave an object at a classic key with no record of it. Under `blobs/` the
  listing finds such an object; under `assets/` nothing does.
- An asset deleted soon after a direct upload, with each of its versions
  from the last 25 hours at a classic key, and any version from 1 on deleted at one, leaves a `retired` record for a
  key that no URL was ever issued for. The sweep drops it about a day later,
  or later when more is deleted than its rounds can take.
- The CLI's wait for a pending first upload is 30 minutes by default. Hashing
  a 250 GiB upload can take about that long once the container is running, so
  a version uploaded right after such an upload may need a longer `--wait`.
- Files over 1 GiB are uploaded by the CLI without gzip: compressing them
  would take another full pass to learn the size before the parts are cut.
- A gzip-stored file's SHA-256 cannot prove the decoded content is unchanged.
  `file sync` can download a single file every time when the listed MD5
  describes the stored bytes. An extracted gzip tile with a matching plain
  MD5 still downloads every time if the manifest lacks a verified SHA-256.
- A blob's object metadata (`Content-Type`, `Content-Encoding`) is whatever its
  first writer sent. `/files` does not read it, but readers that go through
  the S3 API (the extractor and the verifier) get it with the bytes.
- The scope is fixed when the bytes are stored. A project that later moved to
  another workspace would keep its blobs in the old scope (reads still work,
  because the row records the key). No API moves a project today.
