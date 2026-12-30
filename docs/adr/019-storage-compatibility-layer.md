# ADR-019: Storage Compatibility Layer, GCS and S3 APIs over Serve Assets

- **Status:** Accepted (2026-12-26). The GCS, S3 and objects hosts are built, and each
  is off until its setting (`COMPAT_GCS_HOST`, `COMPAT_S3_HOST`,
  `COMPAT_OBJECTS_HOST`) is set. S3 also needs `COMPAT_SECRET_KEYS`. Not built:
  reading the entries of a mounted 7z (§8), and copies that share a blob (§3). Two
  checks on real CMS data are [open](#open-questions)
- **Date:** 2026-11-09 (revised 2026-11-19 with spike results)
- **Deciders:** @rot1024
- **Related:** ADR-005 (versions), ADR-007 (webhooks), ADR-012
  (portability), ADR-013 (site hosting), ADR-014 (access modes), ADR-016
  (service callers), ADR-017 (content-addressed blobs), ADR-018 (archives
  served in place)

## Context

Server applications that already store files in Google Cloud Storage or
Amazon S3 can move to Serve today only by rewriting their storage layer
against Serve's REST API. For Re:Earth CMS that layer is
`server/internal/infrastructure/gcp/file.go`, plus a Cloud Build job that
unpacks archives and a Pub/Sub topic that reports the result. The
rewrite is the main cost of migrating, and it is the same cost for every
application.

This ADR adds a layer in which Serve answers a subset of the GCS and S3
APIs. An application keeps its client library and changes configuration:
the endpoint, the credentials, and the public base URL. The layer turns
every call into an existing Serve operation (create an asset, upload a
version, delete, list, read), so the data ends up as ordinary Serve
assets with versions, access modes and thumbnails.

ADR-012 also mentions S3 and GCS, in the other direction. There Serve is
the client and the cloud store sits behind the `FileStorage` port. Here
Serve is the server and the application is the client. The two are
independent: this layer is a driving adapter in front of the use cases,
and it does not touch the storage ports.

### What Re:Earth CMS does with GCS

CMS is the first application to migrate and the only one that is
GCS-only, so its usage sets the first scope. From the CMS source:

| Behaviour | Where |
|-----------|-------|
| Object key `assets/{uuid[:2]}/{uuid[2:]}/{fileName}` | `getGCSObjectPath`, `file.go` |
| Public URL `{publicBase}/assets/{uuid[:2]}/{uuid[2:]}/{fileName}`, with `publicBase` configurable | `getURL`, `GetAccessInfoResolver` |
| `.zip` and `.7z` are unpacked by gcs-unzip v0.1.10 on Cloud Build, with `-skip-top -old-windows`, into a folder named after the archive (its name without the extension) **inside the asset folder** | `interactor/asset.go`, `taskrunner.go:135`, `worker/decompressor.Dockerfile`; gcs-unzip `main.go:318` |
| Completion is reported on a Pub/Sub topic and stored as `archiveExtractionStatus` | `taskrunner.go`, `pkg/asset/status.go` |
| The file list of an asset is a prefix listing of its folder | `GetAssetFiles` |
| Uploads use `Writer` after deleting any existing object; reads use `NewReader` / `NewRangeReader` with `ReadCompressed(true)` | `Upload`, `Read` |
| Private assets are toggled with the object ACL for `allUsers` | `publish` |
| Browser uploads go to a V4 signed `PUT` URL whose host can be rewritten to `publicBase` (`replaceUploadURL`) | `IssueUploadAssetLink`, `toPublicUrl` |
| Deleting assets is a prefix listing followed by per-object deletes | `batchDelete`, `deleteByPrefix` |
| The client is created with `storage.NewClient(ctx)` and no options | `bucket` |

Two consequences shape the design. A CMS asset is a **folder**, not an
object: one original file, and for an archive, its entries under
`{archive name}/` next to it.
And every folder with many files has its archive in it, so a migration
has to copy only the originals.

## Decision

### 1. One object layer, two protocol front ends

```
GCS JSON/XML front end ─┐
                        ├─▶ object layer (key → asset, mounts) ─▶ asset use cases
S3 front end ───────────┘
```

The object layer resolves a `(bucket, key)` to an asset, a version and a
path inside it. It is shared. Each front end owns only its routing, wire
format, errors and authentication. The code lives in `core/compat/`
(object layer) with `core/compat/gcs/` and `core/compat/s3/` beside it.
Because it calls use cases and not adapters, it runs unchanged on the
Node runtime.

**GCS comes first.** CMS is the application that has to move, and it
has no S3 driver. S3 came second, with the same object layer.

The S3 API answers on a host of its own, `COMPAT_S3_HOST`, and is off while
it is unset. It takes path-style URLs only; `{bucket}.{host}` answers
`NotImplemented`. The host may not equal, contain or sit under the other
compatibility hosts or cover the `BASE_URL` host. `COMPAT_S3_HOST` and
`COMPAT_SECRET_KEYS` (§4) come together or not at all, and
`COMPAT_S3_REGION` (default `us-east-1`) only with them; any other
combination refuses to start. On Cloudflare, where each setting takes effect
on its own, change the two in one `wrangler secret bulk`.

### 2. Buckets and keys

A **compat bucket** is a name that belongs to one project. Its objects
are that project's assets; there is no second store. A project holds at most 20
buckets, since names are shared by every project of a server. The insert itself
checks the limit, so requests at once cannot pass it. One over it answers `409` with `limit_reached`.
A project that already holds more keeps them.

```sql
compat_buckets(name PRIMARY KEY, project_id, mount_rule, upstream, last_generation)
compat_bindings(bucket, key, binding, asset_id, PRIMARY KEY (bucket, key))
```

`upstream` is the name of a profile the operator configured (§7), or empty.

A binding row names either one exact key (`binding = 'object'`) or one
mounted folder (`binding = 'folder'`, key ending in `/`). Its
`asset_id` is empty while a writer holds the key (below).

A key resolves in this order:

1. **Exact key.** An `object` binding names a single-file asset.
2. **Folder mount.** The bucket's `mount_rule` turns the key into a
   folder and a remainder. A `folder` binding names one asset:
   - the remainder equal to the asset's original filename → the original
     file;
   - a remainder found in the version's **entry table** → that entry,
     read through ADR-018's in-place path (§3 of that ADR for zip);
   - anything else → not found.
3. Otherwise, the upstream fallback (§7) or `404`.

A mount rule is data, not a pattern language:
`{ prefix, depth, strip }`. `prefix` is a fixed key prefix, `depth` the
number of path segments after it that form the folder, and `strip` the
rule the source used to name archive entries (`none` or `skip-top`).
CMS's `assets/{uuid[:2]}/{uuid[2:]}/` is
`{ prefix: "assets/", depth: 2, strip: "skip-top" }`. Nothing in core
knows it is a UUID. Every folder segment has at least one character, so
`assets//x/y` lies in no folder. A bucket without a mount rule binds
every key by itself.

**What a write binds.** In a bucket with a mount rule:

| Key written | Result |
|-------------|--------|
| `{folder}{one segment}`, folder unbound | A `folder` binding, whose asset has that segment as its filename |
| The original's key | A new version of the folder's asset, whose entries replace the old version's |
| An entry of the live version | `409`, and nothing changes |
| Any other key in a bound folder, or a deeper key in an unbound one | An `object` binding of its own |
| The folder's own key, ending in `/` | `409`: it would stand where the folder's binding goes |

An exact binding comes first, so a key bound before a later version
brings an entry of the same name keeps its object, and the entry shows
once that object is deleted. `object` bindings made before the bucket's
folders were mounted keep working, one at a folder's own key included;
keys under such a folder bind one by one. A resumable upload to an
entry's key is refused when it starts, and again at the commit if the
key became an entry in between.

Entries are never stored as objects of their own. The layer depends on
ADR-018's read path, not on extracted objects. Until ADR-018 reads a
format in place, an entry read of that format answers `404`, and the
upstream fallback covers it during a migration.

**Entry names must match the source byte for byte.** gcs-unzip writes
an entry to `{folder}/{archive name}/{path}`, where the archive name is
the object name without its last extension (gcs-unzip `main.go:219` and
`488-490` for the name, `312-318` for the strip and the join).
Its `-skip-top` removes a top folder only when every file's first path
segment equals that archive name. Serve's own root stripping
(`RootPrefixDetector`) decides differently in 9 of 21 cases tested
(Spike results), so it is not reused. Each version of a mounted archive
gets an entry table, computed once from the central directory with the
source's rule and stored beside the version:

```
ext         = last extension of objectName, case kept
if ext is not ".zip" or ".7z": no entries
archiveName = objectName without ext
name(e)     = e.name; Shift-JIS decode when not valid UTF-8; for zip, "\" becomes "/"
isMeta(n)   = a non-final segment is "__MACOSX", or the last segment is
              ".DS_Store", "Thumbs.db" or "__MACOSX"
files       = entries that are not directories and not isMeta
strip       = strip rule is skip-top and every file's first segment == archiveName
for e in files, in central-directory order (a later entry wins):
    rel = name(e), with "archiveName" and the "/" after it removed when strip
    key = path.Join(archiveName, rel)
    skip the entry unless key is archiveName or under "archiveName/"
    table[key] = e
```

Matching is byte-exact, with no case folding and no Unicode
normalization. The source joins `key` onto the folder with `path.Join`
too, so no name keeps a leading slash. Under strip a file named exactly
`archiveName` keeps that name.

There is one deliberate difference. The source lets a `..` in an entry name
lead out of the archive's folder to a key beside it, where it writes an
ordinary object. An entry cannot be written or deleted, so here it would hold
that key against the application. Such an entry is left out, and so is every
entry of an archive named only by its extension (`.zip`), which has no folder
of its own.

**A key keeps its name.** A folder's original is found under the filename its
asset was created with, and that name also decides whether entries are mounted.
A version uploaded through the REST API can have another filename. The key then
serves the new version's bytes, and the version's own name is no key. Using the
served version's name instead was considered and rejected: an upload or a pin
through the other API would then take away the key an application has stored and
let another appear, which may already name an object. An exact binding keeps its
key in the same way. Two consequences follow. A version under a `.zip` key that
is no readable zip has no entries, as above. A zip uploaded as a version of an
object whose key does not end in `.zip` is served whole, without entries. An
overwrite through this API takes its filename from the key, so there the two
names never differ.

One key beside the archive stays in reach: its own name without the
extension. `report.pdf.zip` with the single file `report.pdf` unpacks to
`report.pdf` at the source, and is served so here. A write to that key is
refused while the archive has the entry. An object written there first wins.

Shift-JIS is decoded as `golang.org/x/text` does, which differs from the
platform's decoder on control bytes, user-defined characters and unmapped
pairs. The table also leaves out an entry whose name is no use as a key:

- one that would take the original's own key;
- one whose key is not a valid object key (over 1,024 bytes, or with a line
  break);
- one with a control character that XML cannot carry, which would make an S3
  client reject the whole listing;
- every entry of an archive with a backslash in its own name, which the
  archive reader does not take in a path.

An entry that declares a size over 2^53 - 1 bytes is
left out too. No archive holds one, and clients fail on the whole list page
that names such a number.

**Storing the table.** The table is built the first time something needs
it: a read, a list, or a write of another key in the folder. It is one
object, `_archive/mount.v1` under the version's prefix, so deleting the
version or the asset deletes it. It holds a CRC-32 and all it was
computed from: the folder, the original's filename, the strip rule, and
the original's size and ETag. A reader checks these, the bounds and the
order of the names, and builds the table again when anything differs. The
bytes depend on nothing else, so concurrent builders store the same
object. A builder that stores a table after its version was deleted
deletes it again. A table that cannot be stored costs only the next
build. In memory it shares ADR-018's archive cache and that cache's byte
limit.

The limits are ADR-018's for a container index and an in-memory table:
100,000 entries, a 20 MiB central directory and a 32 MiB table, checked
before the memory is taken. Over a limit, an entry read, a write of
another key in the folder and a list that needs the table answer `501`,
never a partial answer. The original still reads, takes new versions and
deletes. A `.zip` whose directory cannot be read has no entries.

### 3. Operation mapping

| Operation | GCS | S3 | Serve |
|-----------|-----|----|-------|
| Write | `uploadType=media/multipart/resumable` | `PutObject`, multipart upload | New asset, or new version of the asset the key resolves to (ADR-005) |
| Read | XML path `/{bucket}/{object}`, JSON `alt=media`; `Range`; `Accept-Encoding: gzip` | `GetObject`, `HeadObject` | Existing `/files` delivery, including gzip passthrough, after the front end authorizes `read_asset` for its service principal |
| Metadata | `objects.get`; `objects.patch` and `objects.update` for custom metadata | `HeadObject` | Version row; generation as below |
| List | `objects.list` (`prefix`, `delimiter=/`, `pageToken`, `startOffset`, `endOffset`) | `ListObjectsV2` | Range scan on `(bucket, key)`, merged with each mounted folder's entry table (see below) |
| Delete | `objects.delete` | `DeleteObject`, `DeleteObjects` | See below |
| Copy | `objects.copy`, `rewrite` | `CopyObject`, `UploadPartCopy` | One use case: open the source, write the target (see below) |
| Visibility | `predefinedAcl`, object `acl`, `x-goog-acl`; ACL `allUsers:READER` set / delete | `x-amz-acl: public-read` / private | ADR-014 `public` / `restricted`, stamped on the asset when it is created (see below) |
| Custom metadata | `metadata` | `x-amz-meta-*` | Version `userMeta` |

**A new object is private unless someone asked otherwise.** Cloud Storage
gives a new object its bucket's default: a fine-grained bucket's
`defaultObjectAcl` (private unless changed), or bucket-level IAM that makes
every object public. CMS relies on both. With `Asset_Public=false` it writes
with no ACL and publishes through `ACL().Set(AllUsers, RoleReader)`. With
`Asset_Public=true`, its default, it never sends an ACL and serves every
asset from `publicBase`, because its bucket is public. Each compat bucket
therefore has a `defaultObjectAccess`, `restricted` unless a project admin
creates or changes it as `public`. A write that names no ACL gets the
bucket's default. `predefinedAcl=publicRead`, an `allUsers` `READER` entry
in the object's `acl`, or `x-goog-acl: public-read` makes it `public`.
`private`, `projectPrivate`, `bucketOwnerRead` and `bucketOwnerFullControl`
keep it `restricted`, and so does an empty `acl`: it grants no reader, and
it is the stricter of the two readings. Every other value or entity,
`authenticatedRead` included, and a `predefinedAcl` given more than once,
answers 400 before anything is stored, because an ACL the layer ignored
would leave the object more visible than its writer asked. For the same
reason an ACL in a form the request does not read answers 400, whether
it is a header or a query parameter: the other API's form (`x-goog-acl` on
the request that starts a JSON upload, `predefinedAcl` on an XML `PUT`), a
misspelt `predefinedacl`, `destinationPredefinedAcl`, which belongs to a
copy, `x-amz-acl`, the `x-amz-grant-*` headers, and any ACL on a chunk of a
resumable upload. So does a name for an ACL other than
`acl` in the metadata of a JSON upload. A copy, which reads only
`destinationPredefinedAcl`, and a metadata edit, which reads none, refuse
the same forms. A V4 signature
covers the method, path, query and signed headers, not the body. On a
signed `PUT`, `x-goog-acl` therefore counts only when the URL signs it, and
on a signed JSON upload an `acl` in the body answers 400 while a signed
`predefinedAcl` applies. The object's name on such an upload must be in the signed
query too: a name only in the body answers 400.

The mode is written with the asset row, in the same write, and reads never
consult the bucket: changing a bucket's default never publishes or hides an
existing object, and the object ACL routes (see **Visibility** below)
change one object alone. A new version keeps its asset's mode, so an overwrite never undoes a member's
REST `restricted`. Its ACL may restate the mode, and one that contradicts it
answers 400. This differs from Cloud Storage, where an overwrite is a new
object that takes the write's ACL or the default; CMS deletes an object
before it writes it, so it always takes the new-object path.

Rollout: the default's column and its PATCH route ship in the same
deploy, so every existing bucket reads as `restricted` from the first
request after it. Right after the deploy, PATCH each bucket whose objects
must stay public, such as one serving a CMS with `Asset_Public=true`, to
`defaultObjectAccess: public`. Objects written in between keep the mode they
were created with and are changed one by one, with an object ACL or over
the REST API. An object
written through this layer before the deploy has no stored mode, which
reads as `public`, and a new version keeps it. On a deployment that
already ran the layer, also list the assets bound in `compat_bindings`
whose `access` is NULL right after the deploy, whether or not
`COMPAT_GCS_HOST` is still set, and set each one that must be private to
`restricted` over the REST API. The REST API reports a NULL as `public`,
so list them in the database:

```sql
SELECT b.bucket, b.key, b.asset_id FROM compat_bindings b
JOIN assets a ON a.id = b.asset_id WHERE a.access IS NULL;
```

Then purge shared caches, which may hold copies served before the change.
Keep `COMPAT_OBJECTS_HOST` unset until this is done: that host (§6) serves
an object by its key. A deployment that already sets it unsets it before
the deploy. Run the query once more just before setting it.

**An entry reads like an object.** It is read in place through
ADR-018's path, with ranges, `HEAD`, conditional requests and gzip
passthrough of a deflated entry. Its size is the uncompressed size, its
type comes from its name, its generation is the archive version's, and
its ETag is the version's with the entry's CRC-32. It has no MD5, no
CRC32C and no custom metadata. Cloud Storage ignores a `Range` on an
object stored as gzip, and so does the layer, but an entry is not such
an object: its `Range` counts uncompressed bytes. On the public objects
host, and through a signed URL, a `Range` that starts more than 64 MiB into
a deflated entry is answered with `200` and the whole entry (ADR-000); a
service that sends its own token, or signs its S3 request with headers, gets
the part it asked for. Over the storage APIs the strong ETag of an entry names
its decoded bytes, whole or in part. Its gzip form goes out under the weak one,
so no client joins parts of the two. For an object stored as gzip it is the
other way round, and on the public objects host it is so for both, as under
`/files`. A read whose `If-Match` does not name the strong tag of what it would
get answers `412`. The tag may come without quotes, as clients send the `etag`
of an object resource. An encrypted entry, or one compressed with a method other
than store and deflate, is listed and its read answers `501`.

**A list is merged and bounded.** Keys come in UTF-8 byte order: the
exact bindings, each mounted folder's original, and its entries, with an
exact binding winning over an entry of the same name. A folder whose
keys all fold into one common prefix is not opened, so the prefix shows for
as long as the folder is bound, whatever is in it. A page describes at
most 200 results and opens at most 20 archives and 200 folders; it then
ends early, with a token that resumes at the next folder. A page
therefore costs at most two storage reads per archive whose table is
stored. An archive seen for the first time costs up to five for one with
a central directory in its last MiB or of at most 8 MiB, one more pass
over a larger directory, and one write. In the database it costs two
reads per folder or object, one per table built, and a few for the bucket
itself. In a bucket with an upstream (§7) each scan of the listing also asks
once which of its entries were deleted, and a page ends early once ten scans
have found some. Only a scan that ends inside a common prefix the page already
holds goes on past it.

**Deletes are idempotent.** CMS lists a folder and deletes each object,
and the order is not defined. Deleting the original deletes the asset.
Deleting an entry inside a mount answers success and leaves the archive as
it is, because an entry is part of an immutable version. In a bucket
without an upstream it does nothing more. In a bucket with one, the
entry's key names nothing from then on (§7, "Deletes hold"). Deleting a key that no
longer resolves (its asset already gone) also answers success. Every
order of the per-object deletes therefore ends with the asset deleted
and no errors.

**Visibility is the asset's access mode.** An object ACL holds exactly
one grant Serve can enforce: `allUsers` with `READER`, which is ADR-014
`public`. Setting it (`objectAccessControls.update` or `insert`, which
is what `ACL().Set` sends) makes the asset `public`; deleting it makes
the asset `restricted`. Both go through the same use case as the REST
API's access change, so they need `update_asset` on the bucket. Reading
the ACL needs `read_asset` and reports the grant exactly when the asset
is `public`. CMS changes visibility with one call on the original's key
(`publish`), so an ACL write on an entry inside a folder mount answers
`409` and never changes the asset: the entries share the asset's single
mode, and a success would report a grant the entry does not have.
Reading an entry's ACL reports the asset's.

Nothing else is stored or silently dropped. Another entity, another role
for `allUsers`, a `generation` or a precondition answers `501`, since
Serve keeps no ACL per entity or per generation. A V4 signed URL on an
ACL route answers `501` too: Cloud Storage signs URLs for the XML API
only. A password asset is
never changed by an ACL: a grant answers `409`, because making it public
would drop a password someone set on purpose, and a revoke answers
success and keeps the password, because `allUsers` already cannot read
it. Revoking a grant that is not there also answers success, so a
repeated `ACL().Delete`, which the Go client does not retry, converges
on the same state. Real GCS answers `404` there. The write is a
compare-and-set on the mode the decision read, so an access change that
lands in between, a REST password above all, is never overwritten: the
ACL call answers `503` instead, and the Go client leaves the retry to the
application. The mode and the credential are read again once the call's
body has arrived, so a slow body cannot carry a permission past its
revocation. Delivery reads the mode
on every request (ADR-014 §5), so `/files` and the public delivery host
(§6) follow the change at once, apart from copies of a version URL
that caches already hold.

**A metadata update changes custom metadata and nothing else.**
`objects.patch` merges the names it is given and drops one set to `null`;
`objects.update` replaces them all. Both need `update_asset`. The bytes, the
generation, the hashes, the access mode and the times stay as they are. Two
edits at once both land, since the merge is one conditional write. Reads,
metadata edits and deletes apply `generation`, `ifGenerationMatch` and
`ifGenerationNotMatch` together. Serve keeps no metageneration, reports it
as 1 and answers `501` to a condition on it. A field Serve cannot change
(`contentType`, `cacheControl`, `acl`, and the rest) answers `501` when it asks
for something other than what the object has, so nothing is dropped in silence.
The content type is among them: it decides how a browser treats the object, and
it was fixed when the version was written. An object's metadata is that of the
version it serves. An asset's first version has metadata of its own once it is
a version 0 (ADR-005), and this API and the REST API's version routes then read
and write that one copy. The asset's own `userMeta` is another field, which an
edit here leaves alone. Without a version 0 the asset's is the only copy.
`ORIGINAL_VERSIONS=undo` drops the metadata of version 0, so also what was
edited here since: the object then has the asset's own again.
Metadata is at most 8 KiB, with 32
bytes added for each name so that the headers of a read stay below what clients
accept, and a name, a value or a content encoding that no header could carry is refused. The
same check holds for every write, copy and start of an upload, in both
protocols, since each read sends these on as headers. An entry of an archive
answers `409`, as its ACL does, and a signed URL `501`.

**Hashes are either right or absent.** The Go GCS reader checks CRC32C
against `x-goog-hash` after a full read, and some S3 tools compare a
single-part ETag with MD5. The Node GCS client goes further and deletes
an upload whose response lacks a matching `crc32c` or `md5Hash`
(Spike results). The layer computes MD5 and CRC32C while it streams a
write and stores them per version in its own table,
`compat_hashes(version, md5, crc32c)`, because WebCrypto has neither
digest and ADR-017's ledger belongs to that ADR. It sends a hash only
when that table holds one for the exact bytes sent: a `200` whose
encoding equals the stored encoding, never a `206`. An entry read in
place carries its central-directory CRC-32 only where the protocol has
a field for it, and nothing otherwise.

**A generation is never reused for a key.** It is not the version
number: Serve numbers versions from the highest remaining one, so a
deleted version or a deleted and recreated asset would hand its number
to different bytes, and a version pinned over the REST API would make
the generation go backwards. Nor is it a creation time, because a REST
version that lands after a write through the layer could then be live at
a lower generation, or share one with it. Every generation comes from
the bucket's high mark, `compat_buckets.last_generation`, which survives
the deletion of every object in the bucket, so a generation is unique in
its bucket. A new bucket's high mark starts at the clock in
microseconds, and each generation after it is the high mark plus one.
Deleting a bucket drops its high mark, but a bucket recreated under the
same name still never reissues a generation: to reach the new bucket's
starting value, the deleted bucket would have had to issue more than one
generation per microsecond of its lifetime. Generations are therefore
16-digit numbers, as in Cloud Storage. A version written outside the
layer, by a REST upload or a REST version upload, has no record until
the layer first observes it in `head`, `list`, `open` or a precondition
check. Records are stored in version order: storing the record of any
version, by an observation or by a write through the layer, first stores
one for the asset's original upload and every older version of that
asset that has none, oldest first, each at the next generation above the
high mark, in one atomic write that raises the high mark and keeps every
record already there. Concurrent observers therefore answer the first
record, and a writer whose version an observer recorded first answers
that stored generation, with its hashes added. A listing stores the
missing records of its whole page in one such write. The raise writes
nothing when every record was already stored, so a `head`, `list` or
`open` of recorded objects is a read only. Because a version's
generation is always above that of every older version recorded with it
or before it, a newer live version is always above every generation
observed before it. A write through the layer also makes its version the
live one. It clears a pin set over the REST API in the write that adds the
version, so also one set while the body arrived, and `objects.get` answers
the generation the write returned until another version becomes live. A
REST pin to an older version answers that version's stored generation.

**Writes to one key are serialized.** A writer to a new key inserts the
binding row with no asset (a claim) before it writes any byte, so two
writers cannot each create an asset. An overwrite or a delete of a bound
key first takes a lease on its binding row in one conditional update,
and checks `ifGenerationMatch` only while it holds the lease. A second
writer, or a delete during a write, gets a retryable `503`, so two
writers with the same precondition cannot both succeed and a write never
completes onto a deleted asset. The body can arrive long after that
check, and a version from the REST API takes no lease, so an overwrite
with `ifGenerationMatch` names the version it replaces, and the write
that stores the new one applies only while the asset still serves that
version. That write also clears the active version, so the new one is
served at once. Otherwise it stores nothing and answers `412`. When that happens
while a resumable commit copies, the commit answers `503`, and `412` when
it is tried again. A writer renews its claim or lease while it copies, and
only while it still holds it. One that went silent for a
fixed age is taken over, its old holder can never renew it again, and a
sweep removes old claims. The original of a mounted folder is held by its
folder's row. A first write there claims its own key first, then the
folder, and only then lets go of its own key, so two writers of one key
never end up with one asset on the folder and another on the key. A
write of another key re-checks the folder while it holds its own claim.
A commit publishes only while it still holds its session revision and, on an overwrite, the lease on a binding that
still names the asset it writes. A swept or cancelled session is
removed in the write that queues what it stored for cleanup, so a failure
in between cannot lose the only record of those objects.

**Resumable uploads are staged, then committed once.** The Go client
uploads anything at or above its 16 MiB chunk size as a resumable
session: one `POST ...?uploadType=resumable`, then one request per chunk
with `Content-Range: bytes a-b/*` and a final `bytes a-b/total`, or
`bytes */total` with an empty body when the size is a multiple of the
chunk size (16 MiB exactly, for one). The final chunk also carries
`X-Goog-Hash: crc32c=` for the whole object, which the layer checks
against the CRC32C it computed and refuses on a mismatch. Each
chunk request carries `X-GUploader-No-308: yes`, so an incomplete chunk
answers `200` with `X-Http-Status-Code-Override: 308` and
`Range: bytes=0-N`. A bare `308` fails the client; other clients that do
not send the header get a real `308`.

Every chunk but the last holds at least 256 KiB, as Cloud Storage asks,
and an upload holds at most 900 chunks; any other chunk is refused with
`400`. A commit reads each chunk with one storage request, and a Worker
invocation has at most 1,000. The limit also keeps the list of chunks in
the session's row near 110 KB, far below what D1 stores in one row. The
largest object is 900 times the client's chunk size, 14 GiB at the Go
client's 16 MiB, where the storage takes that much.

An unfinished upload holds no more than its completion can store. A chunk that
goes past that size, or a declared total above it, is refused with `413` before
it is read, and the upload stays open with what it held. Requests that arrive
together are each checked against what is stored by then, so they can stage
more while they run. The write that records them keeps only what fits, and the
rest is deleted at once.

| | Cloudflare | Node |
|---|---|---|
| A resumable upload in all | 4.995 GiB, the most R2 takes in one put, which is how the commit writes | 5 TiB, the largest object of Cloud Storage and S3 |
| One of its chunks | 2 GiB, which one request can hash (see **S3 multipart uploads** below) | as the upload |
| The parts of an S3 upload in all | 2 GiB, which `Complete` can hash | 5 TiB |

Cloudflare's own limit on a request body does not replace these. It depends on
the zone's plan: 100 MB on Free and Pro, 200 MB on Business and up to 5 GB on
Enterprise ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)).
On the first three no chunk or part comes near 2 GiB, but 900 of them pass both
totals: 900 times 100 MB is 90 GB. On Enterprise one body can pass 2 GiB.

A session belongs to the credential that began it. The bucket and the
role are checked first; then a session of another credential answers the
same `404` as one that does not exist.

Every change to a session is a compare-and-set on its revision. Each
chunk request stages its bytes through the existing `FileStorage.put`
under a key of its own, and records that key in the same step that
advances the received count and the MD5 and CRC32C state, so a slower
duplicate of a chunk can never replace bytes the session already hashed.
The first declared total is stored, and a request that declares another
one is refused. The final chunk is staged too, so the client's
`X-Goog-Hash` is checked before any asset exists.

A commit has one owner. The move to committing records a random owner
token and the ids derived from it; any other request gets a retryable
`503` until the owner finishes or has been silent for a fixed time, and
a takeover is another compare-and-set that records the new owner's ids
beside the earlier ones. While it copies staged bytes, the owner
refreshes its timestamp and its claim or key lease at a quarter of that
time, so a slow but live owner is never displaced. The owner streams the
staged chunks into the object's storage key under asset or version ids
derived from its own token, so no two owners can collide on one row or
delete each other's bytes. It then publishes in one atomic, guarded
write: the create-asset or create-version write takes an optional
publish, and the adapter applies it in the same batch that inserts the
row, its job and its usage increments. That one write fills the key's
claim with the new asset, or on an overwrite clears the asset's pinned
version so the new version is live; records, in version order, every
older version of the asset that has none, then takes the next generation
from the bucket's high mark, so every older version, including one a
REST upload added while the commit streamed, ranks below the published
one; stores the hash record at that generation; queues the storage
prefixes of the session's earlier owners for cleanup; and moves the
session to committed with its result. It applies only while the session
is at the owner's revision and the key is still held: by the owner's
unfilled claim for a new key, or by the owner's lease on a binding that
still names the asset for an overwrite. For SQL, every statement of the
batch selects or updates only under that condition. If the hold is lost,
nothing is written, the owner deletes only the bytes it streamed, and
the request answers `503`. If the write fails any other way, its outcome
is unknown, so the owner re-reads the row it wrote. The owner deletes
its bytes only when that row is absent, and keeps them when the row is
present or the re-read fails. A leaked object costs less than a live
object without bytes. A takeover, a cancel or the expiry sweep therefore
also stops any later publish by the old owner. Nothing about publishing
happens after that write, so a crash, sweep, cancel, REST pin or newer
write never sees a half-published object: the session is either still
committing, and a replay takes it over once the owner is stale, or
committed, and every replay, status query or cancel answers from the
recorded result. The publish is an additive, optional input to
`AtomicWrites`; the storage ports do not change. A commit's heartbeat
clock starts at the owner's last refresh, and a staged chunk that has
disappeared counts as a lost hold (`503`). An overwrite records its
target asset before it writes, so a replay after the key was deleted
answers `412` and never writes the object again. A precondition that
fails at the commit ends the session with that error and drops its
staged chunks at once. `DELETE` on the session URI cancels an unfinished
session (`499`); on a committed session it answers the object, and the
session stays until the sweep. Expired sessions and their staged chunks
are swept. When a cancel, a failed commit or the sweep ends a session
that never committed, each recorded owner's prefixes are queued for
cleanup too. None of them can hold the published object, because every
owner writes under ids of its own.

**Unfinished uploads are limited.** A credential may have 1,000 uploads,
GCS sessions and S3 multipart uploads together, that are neither finished nor
expired. The limit is counted in the insert itself, so requests at the same
time cannot pass it. The next one is refused, with `429` over GCS and with
`SlowDown` over S3, which clients retry; a finished, cancelled or expired
upload makes room. A client that lost its upload ids cannot ask for them, since
neither API lists unfinished uploads here, and has to wait. The number is far above what clients keep open. The AWS
CLI runs 10 transfers at once, rclone 4, and the Go client opens one session
per object, so 1,000 is about a hundred busy clients on one key. Uploads that
were abandoned count for 7 days, which leaves room for 140 a day. A finished
upload does not count, however many there are. One pass of the sweep takes up
to 80 expired sessions, finished ones too, and drains up to 100 prefixes, so
finished uploads alone do not make the queue grow that deletes share. It can
still grow for a while when many expired assets use up the pass, or when many
commits were tried and never ended, since each try queues a prefix of its own.
On Cloudflare 80 a pass is 11,520 sessions a day, what 80 credentials leave
behind that abandon all they may, all the time. Above that, expired sessions
stay longer. The count reads every session of the bucket that was not swept
yet, finished ones included.

**A write leaves its events.** Every change of an asset through the layer is
recorded in the event log (ADR-007) in the same batch as the change, with the
credential or access key as its actor. Hiding a key that only the upstream holds
(§7) changes no asset and leaves none. An import (§7) names the system, since
nobody asked for it with a credential.

**A copy is a read and a write.** `objects.copy`, `objects.rewrite` and
`CopyObject` share one use case. It opens the source, streams its bytes
through the storage port into an ordinary write, and so takes the same
lease, claims, hashes and publish as any other write. It has bytes of its own,
so it outlives its source. Letting it reference the source's blob (ADR-017)
instead is a later change behind the same use case.

- Both ends are in the credential's bucket. A name of any other bucket gets
  the answer a bucket that does not exist gets.
- The source's type, encoding and metadata are kept unless the request
  replaces them: `x-amz-metadata-directive: REPLACE`, or a GCS body that
  names a type, an encoding or metadata.
- A copy takes the bucket's default access, but is `restricted` when its
  source is not `public`, unless the request names an ACL. A copy that names
  none cannot land on a public object from a source that is not public; it
  answers 400.
- A copy onto itself is held to the generation it read, so bytes written in
  between are never replaced by older ones, and it keeps its access. One of
  an object that only the upstream has (§7) stores it for the first time, so
  it follows the rule above. S3 refuses one that changes nothing.
- `rewrite` finishes in one call (`done: true`), so a `rewriteToken` answers
  `501`. Source and target generations and `destinationPredefinedAcl` are
  honoured; the other preconditions, keys and storage classes answer `501`,
  and so does a signed URL.

**S3 multipart uploads.** Parts arrive in any order, in parallel, and may be
sent again, so each part is a row of its own, `compat_upload_parts`, and
its bytes a staged object of its own. A part is stored only while its upload
is open, and the last one sent for a number wins. `CompleteMultipartUpload`
seals the upload to the parts it lists in one compare-and-set, checks each
listed ETag, and then uses the commit engine of the resumable uploads above:
one owner, one atomic publish, takeover of a silent owner, and the recorded
result for a repeated request. The preconditions and checksum of a
`Complete` are stored when it seals, so a takeover applies them too. A
precondition or checksum that fails at the commit ends the upload, as it
does for a resumable session.

- Only the credential that created an upload may use it. A GCS session id
  is not an S3 upload id, nor the reverse.
- Abort, an upload's expiry after 7 days and the deletion of its bucket
  remove the part rows and queue the staged bytes for cleanup.
- An upload has at most 900 parts, numbered 1 to 10,000, so that a commit
  fits one Worker invocation. S3's 5 MiB minimum part size is not enforced.
- On Cloudflare a `Complete`, a copy over either protocol and each copied part
  take at most 2 GiB, since one request reads and hashes all of it. A larger
  one is refused with `EntityTooLarge` (`413` over GCS) before it is read, and
  the upload stays open. So is a part that would take the upload's parts past
  2 GiB in all, counting a part that replaces another once. Parts sent at once
  are counted again by the write that stores them. A GCS resumable session
  hashes as its chunks arrive, so for it the number bounds one chunk. The
  number assumes a request's default 30 seconds of
  processor time and was not measured on a Worker. Node has no such limit.
- An upload to a mounted archive's entry is refused when it begins, as a
  resumable session is.
- An object with a part copied from a source that is not `public` is
  `restricted` unless the upload named an ACL. What counts is the source's
  access when the part was copied, not when the upload completes.

**What an S3 ETag is.** It is the hex MD5 whenever Serve knows the MD5 of the
exact bytes, a completed multipart upload included, since the commit reads
every byte. Otherwise it is an opaque value containing `-`, which tools do
not compare with an MD5. Put, Head, Get, List and Complete answer the same
one.

**S3 checksums are checked or refused.** `Content-MD5` and the five
`x-amz-checksum-*` algorithms (CRC32, CRC32C, CRC64NVME, SHA-1, SHA-256), in
a header or a trailer, are compared before the object becomes visible. A
request that names two of them, or one Serve does not know, is refused.

**What the S3 API answers.** `GetObject`, `HeadObject`, `PutObject`,
`DeleteObject`, `DeleteObjects`, `ListObjectsV2`, `HeadBucket`,
`GetBucketLocation`, `CopyObject` and the multipart operations (create,
upload part, copy part, list parts, complete, abort). Each accepts a fixed set
of query parameters and `x-amz-*` headers. Anything else answers
`NotImplemented` in S3's XML, so a setting Serve would not honour, such as
encryption, tagging, a grant, a version id, an expected owner or a storage
class other than `STANDARD`, is never dropped silently.

- A `GetObject` sends the stored bytes and never transcodes them. Types a
  browser could run get an attachment disposition and a sandboxing policy.
  `response-content-type`, `-disposition`, `-language`, `-cache-control` and
  `-expires` apply; `response-content-encoding` is refused.
- `GetObjectTagging` is one of the refused operations. The AWS CLI calls it
  before it copies an object over 8 MB from one key to another, unless told
  `--copy-props metadata-directive`.
- `Cache-Control`, `Content-Disposition`, `Content-Language` and `Expires`
  sent with a write are accepted and not stored.
- `x-amz-acl` takes `public-read`, and `private`, `bucket-owner-read` and
  `bucket-owner-full-control` as `restricted`, with the rules above. An ACL in
  Cloud Storage's form (`x-goog-acl`, `x-goog-grant-*`) is refused.
- A list page holds at most 200 keys and says when it is truncated.
- `DeleteObjects` takes 1000 keys. On Cloudflare it deletes the first 50, the
  number that fits one invocation, and answers `SlowDown` for each other key,
  which a client may send again.
- `If-Match`, `If-Range` and `x-amz-copy-source-if-match` hold only for a
  strong tag. A tag marked weak (`W/"..."`) matches in `If-None-Match` alone.
- A held key answers `503 SlowDown`, which SDKs retry.
- Request XML is read by a small parser with no DTD, no entity beyond the
  five predefined ones, and a bound on size and depth.

Operations outside this table (bucket policies, lifecycle, object lock,
customer-supplied encryption, tagging, compose) answer the protocol's
own "not implemented" error.

### 4. Authentication

**GCS.** Serve issues a service-account-shaped key file per credential:
`client_email`, a private key Serve generated, and `token_uri` pointing
at Serve. Serve keeps the public key and never stores the private one.
The application loads the file through `GOOGLE_APPLICATION_CREDENTIALS`,
and Serve can then verify all three forms the Google client libraries
produce:

- a JWT assertion exchanged at `token_uri` for a Serve-issued access
  token, which is what the Go client v1.69 sends (Spike results);
- a self-signed JWT sent as the Bearer token, which other library
  versions send and which costs the same verifier;
- a V4 signed URL (`GOOG4-RSA-SHA256`).

The access token carries the credential id and what its OAuth scope
allows. Serve reloads the credential on every request, so a revoked
credential stops working at once, cached tokens included.

An upload that must be read before it can be stored (`uploadType=multipart`
and the metadata that starts a resumable one) is read only after the
credential, the bucket and the role are checked. The keys of an S3
`DeleteObjects`, the parts of a `CompleteMultipartUpload` and the metadata of
a copy wait for the same checks. The token request is
read before its caller is known, so it holds at most 64 KiB.

A body can take long to arrive, so a write reads what allowed it again just
before its row is written: the credential and its role, the bucket and its
default access, and for an overwrite that named an ACL the object's access.
This holds for a plain upload, the commit of a resumable or multipart upload, a
copy and a metadata change, over both protocols:

- With the credential revoked or lowered to `viewer`, the write is refused. No
  row is written, its bytes are given up as those of any failed write are, and
  an upload session ends. A revoked credential gets the answer of a bucket that
  does not exist.
- When the bucket stopped being `public` and the write named no ACL, the answer
  is the retryable one, and a retry stores a `restricted` object.

An S3 `DeleteObjects` reads the credential again once its body has arrived,
before it deletes the first key.

A chunk or a part whose body was already being read when the credential was
revoked may still be stored. It is only staged: the upload cannot be committed
or continued with that credential, so nothing becomes visible, and the sweep
removes the bytes with the expired session.

The read and the row are two statements, so a change made between them applies
to the next write.

A bearer token is also capped by its OAuth scope, as Google caps it.
`devstorage.read_only` and `cloud-platform.read-only` narrow the
credential's role to `viewer` for that token, so a read-only token from
an `editor` key cannot write or delete. `read_write`,
`full_control` and `cloud-platform` keep the credential's role. The
narrowed role applies to every request the token makes, a resumable
upload session's chunks and cancel included. An assertion at
`token_uri` must carry a `scope` claim naming one of these, as Google
requires, or it gets `invalid_scope`. A self-signed bearer whose
`scope` names none of these gets 401; one bound to an audience and
carrying no `scope` claim keeps the credential's role, as Google gives
it. An access token minted before scopes were recorded keeps the role
until it expires, an hour at most. ACL calls are the one place the cap
is looser than Google's, which asks for `full_control` or
`cloud-platform`: here an ACL read needs any storage scope and an ACL
change any writing one. A V4 signed URL carries no scope; its signature fixes the method
and path.

**S3.** Access key pairs for SigV4, header and query forms, issued by
`POST .../compat/credentials` with `protocol: "s3"`. SigV4 is a
shared-secret scheme, so the secret is stored encrypted, not hashed: 256
random bits under AES-256-GCM, in `compat_access_keys`, with the access key
id, project, bucket and role as associated data, so a row edited to name
another bucket or role no longer opens. The key ring is `COMPAT_SECRET_KEYS`,
shaped like `DELIVERY_TOKEN_KEYS`: one active key and at most one other. To
rotate, add the new key as active, wait until the scheduled cleanup has
sealed every secret again under it (50 per run; it logs how many), then
remove the old one. A secret that no longer opens is logged and passed over,
so it never holds up the others.

A request is verified like this:

- Against the configured host and region, never the received ones. `host` and
  every `x-amz-*` header present must be signed.
- One form of authentication per request, each parameter given once. SigV2
  and SigV4a are refused.
- A header-signed request is good for 15 minutes either side of its date. A
  presigned one starts at most 15 minutes after the server's clock and ends
  after its `X-Amz-Expires`, 1 second to 7 days.
- The path is decoded once and escaped S3's way, whatever the client's own
  escaping.
- The body matches what was signed: its hash, or every chunk and trailer
  signature of an `aws-chunked` one. `UNSIGNED-PAYLOAD` and
  `STREAMING-UNSIGNED-PAYLOAD-TRAILER`, which current SDKs send over TLS, are
  accepted and rely on the checksum. `x-amz-decoded-content-length` must match,
  a chunk header is bounded, and nothing is visible before the last check.
- On a presigned URL an `x-amz-*` header it does not sign, `x-amz-acl` above
  all, is refused.
- An unknown key, a revoked key and a wrong signature get the same
  `SignatureDoesNotMatch`, after the same work.

A single `PutObject` may be 5 GiB on Node; on Cloudflare the edge refuses a
request body over 100 MB.

**Both** credentials become a service principal: principal
`service:<credentialId>` with a role, decided by the existing `POLICY`
table through `core/auth/access.ts`, the only caller of the authorizer.
The role is at most `editor`, so a leaked key file can never delete a
project. This departs from ADR-016 decision 11 in three ways, because a
Google or AWS client library cannot obtain an OIDC client-credentials
token:

1. **The credential.** It is one the client library already speaks
   (an RSA key file or a SigV4 pair), not a token from the deployment's
   OIDC issuer.
2. **The scope.** A credential holds a role on one project and one
   bucket, not on the workspaces listed in `SERVICE_CLIENTS`. This is
   new authorization code in `access.ts`: an `authorizeService` that
   checks the project and bucket, then shares the final policy decision
   with `authorizeProject`.
3. **The lifecycle.** Credentials are issued, listed and revoked
   through the REST API under `/api/v1/projects/{id}/compat/` by a
   project `admin`, not set in configuration. The new
   `project.manage_compat` action goes through ADR-016's procedure for
   a policy action (`POLICY`, the Cerbos example,
   `docs/external-directory/policy.json`, and the README table). Rotation is issue a new credential,
   deploy it, then revoke the old one. An operator can also revoke the
   keys of a whole workspace in the database, with `npm run keys:revoke`,
   for example when an external directory has deactivated it.

**Signed URLs and rewritten hosts.** A V4 signature covers the `host`
header and the path. With the endpoint option of §5, the Go client signs
the **endpoint's hostname without its port** and the path
`/{bucket}/{key}`, and always writes an `https` URL (storage
`storage.go:843-854`). CMS may then rewrite the host to `publicBase` and
prefix `publicBase`'s path (`toPublicUrl`). The GCS front end therefore
verifies against the configured compat API hostname and the received
path with a configured prefix removed, never against the host it
received. With Serve as the endpoint the signed host is already Serve,
so CMS must turn `replaceUploadURL` off: its `publicBase` becomes the
read-only host of §6, and a rewritten URL would send the `PUT` there.

When a path prefix is configured, the front end reads a signed request's
path twice: as received, then with the prefix removed. It writes the
object named by the reading whose signature verifies. The signature
covers the path, so at most one reading verifies, and a bucket named
like the prefix's first segment keeps working. The XML write applies
`Content-MD5` (`400 BadDigest` on a mismatch, before the object becomes
visible), `x-goog-content-length-range`, `x-goog-if-generation-match`
and `x-goog-meta-*` from the request, for a bearer and a signed URL
alike. A URL that signs any other `x-goog-*` header is refused with
`501` rather than verified and ignored. Query keys are ordered by their
UTF-8 bytes, as the Go signer orders them, and a signed URL with more
than 64 query parameters is refused before any credential lookup. A URL
of an unknown or revoked credential gets the answer of a wrong signature,
`SignatureDoesNotMatch`, after the same work. Both
runtimes resolve `.` and `..` path segments before Serve reads the path,
so such keys verify only when their slashes are sent as `%2F`. A
virtual-hosted-style URL answers `501`; the Go client signs path style
by default.

### 5. How an application connects

CMS creates its client with `storage.NewClient(ctx)` and no options. It
passes `option.WithEndpoint(conf)` instead, with the Serve-issued key
file in `GOOGLE_APPLICATION_CREDENTIALS`. That is the only change to
CMS's storage client; archive completion needs CMS changes of its own
(§7).

Spike 1 tested both ways CMS could reach Serve:

| | Code change | Authentication | Signed URLs |
|-|-------------|----------------|-------------|
| **A** (rejected) | None. `STORAGE_EMULATOR_HOST` | None: the client sends no `Authorization` header, with or without a key file | Fail: "unable to detect default GoogleAccessID" |
| **B** (chosen) | One option: `option.WithEndpoint(conf)` | The Serve-issued key file (§4), end to end | Signed locally with that key, verified by Serve |

A would need a proxy to add the credential and still a CMS code change
for signed URLs, so it has no advantage left.

The endpoint is a host of its own (`COMPAT_GCS_HOST`). The XML read path
`/{bucket}/{key}` has no distinctive prefix, so the API host is
recognised before Serve's site hosts in the app and in both runtime
gates, by one host classifier. The server refuses to start when the API host is
the host of `SITE_HOST_SUFFIX` or a parent of it, because it would answer
for the site hosts.

For S3 applications, the SDK's `endpoint` and path-style options are
enough, with the endpoint, region, access key id and secret that the
credential route answers. The SDKs' default part sizes are below the Worker's
100 MB request body limit; a threshold or part size raised above it does not
work on Cloudflare. A larger object needs parts of at least a 900th of its
size (§3).

### 6. Public delivery host

A read-only host serves `/{key}` for a bucket
(`https://{bucket}.objects.<domain>/{key}`, with a path-style form for
deployments without a wildcard certificate). It resolves keys through
§2 and hands off to `/files` delivery, so ETags, `Range`, caching
(ADR-013 A2) and ADR-014 access modes apply to its anonymous visitors.
Two things differ, because a key is a name and not a capability. Every
refusal answers the missing key's `404` with no challenge and does the
same store reads as a missing key (a wrong password also updates the
object's failed-attempt counter), and only a delivery token or a password
counts as proof, never an OIDC bearer. A key inside a mounted folder is
checked as the archive itself is, with the archive's filename as the path
a delivery token has to cover, and before the entry table is read. An
entry of a restricted or password asset is thus exactly as closed as the
archive, and a refusal does not tell whether the name exists. A read
through the GCS API is different: its service principal is authorized for `read_asset` first, and delivery then skips
the visitor checks, so the application reads its own `restricted` and
password assets. This is a third proof of access beside ADR-014's
delivery token and OIDC bearer, scoped to one bucket. An application
whose public URL is `publicBase + key` moves by changing `publicBase`.

URLs already stored with a host the application does not own
(`https://storage.googleapis.com/...`) cannot be redirected. Rewriting
them is the application's own data migration, and this layer does not
attempt it.

### 7. Migration

**Copy originals, not folders.** The import is driven by the
application's own records, not by a bucket listing. For CMS, each asset
document (`uuid`, `fileName`) becomes one step:

1. create the Serve asset and its `compat_bindings` row
   (`binding = 'folder'`);
2. stream the original from GCS into Serve, in the runtime itself, with
   the source's MD5 checked on arrival;
3. let finalisation build the container index (ADR-018 §6).

Steps are keyed by `uuid` and can be rerun. Extracted entries are not
copied: they are already readable from the original through ADR-018.

Cloudflare's bucket migration tools (Super Slurper, Sippy) are not used.
They copy keys one to one into an R2 bucket and create no ledger rows,
so the result is invisible to Serve. They filter by a single prefix, so
they would also copy every extracted entry.

**Upstreams belong to the operator.** `COMPAT_UPSTREAMS` holds named
profiles: endpoint, region, bucket, key pair, and the one project that may use
the profile. It is a secret setting, so no credential of another store enters
the database. A project admin only names a profile on a bucket, or clears it.
Another project's profile is refused exactly as one that does not exist. A
malformed or partial setting refuses to start and the message shows no value.
Unset, the whole feature is off.

An admin can therefore not make Serve send requests to a host of their choice.
The client signs with SigV4, which Google Cloud Storage accepts too with an
interoperability key. It reaches one fixed host over `https` (plain `http` only
on loopback) and follows no redirect. A key that a URL would resolve to
something else, such as one with a `..` segment, never leaves Serve. The answer
has 15 seconds to begin and may pause for 30. Give the key pair read and list
rights only: without the right to list, S3 answers `403` for an object that is
missing, and Serve cannot tell that from an outage.

**Upstream fallback.** A key that names nothing in Serve is asked of the
bucket's upstream. An object found there looks the same through the GCS API,
the S3 API and, for a public bucket, the objects host: metadata, `HEAD`,
ranges, conditions and copy source. A caller needs the rights it would need for
an object in Serve. The object's identity is stable: its generation comes from
its time and ETag, and changes once it is imported.

- Of the upstream's headers only the size, type, encoding, time, ETag, hashes
  and custom metadata are used. Hashes are reported when the upstream declares
  both, and never computed from a partial view.
- An upstream that refuses, redirects, times out or answers nonsense gives
  `503`, never `404`, and its own words go neither to the caller nor to a log.
  So does a bucket whose profile the operator removed.
- The objects host asks the upstream only for a bucket whose
  `defaultObjectAccess` is `public`, and delivers the object with the
  disposition, sandbox and `nosniff` rules of `/files`. It asks for every miss
  in such a bucket, so neither the answer nor the upstream request tells a
  private or a deleted object from a missing one. The number of database reads
  does depend on what Serve holds in a mounted folder, so response times might
  tell. An object that Serve holds as restricted never falls back.
- **Point a public bucket only at a store that is public as a whole.** Serve
  does not read the upstream's own access rules. Every object there becomes
  readable by its key, also one that was private in the old store.
- Every miss in such a bucket costs one `HEAD` at the upstream, paid by its
  operator, and nothing remembers a miss. Put a rate limit in front of the
  objects host when that matters.
- The content of an archive (`.zip` or `.7z`, in that case) that Serve holds
  comes from that archive, whether it was the first file in its folder or not.
  Its content is what lies under its name without the extension, and the key of
  just that name. Any other file hides only itself, and so does an archive that
  is not directly in a mounted folder, where no rule says which keys are its
  content. There is one exception: while the archive is the very copy that was
  imported, the upstream still answers for files Serve cannot read out of it,
  such as those of a 7z (§8). They are as open as the archive.
- **Listings show only what Serve has.** Merging another store's listing would
  make a page's cost and order depend on that store. An application that finds
  its objects by listing should switch after the import.
- An ACL or metadata change on an object that is only upstream answers `503`
  and queues its import, so that a retry finds an object to change. Once that
  import has failed or was skipped the answer is `409`, as it is for a file
  extracted from an archive, which is never imported by itself.

A conditional delete of a file extracted from an archive answers 501.
For a local file, Serve checks the generation under the key lease. As on
a read, the check may assign a generation to a version. One batch removes
the whole asset and records its tombstones only while the checked version
is live. If that version changed, the delete answers 412 and leaves the
object, its bytes and its tombstones unchanged.
For an upstream object, Serve checks without queuing an import and records
the tombstone only while the upstream is unchanged and the key remains
unbound and unclaimed. This write cannot be atomic with changes at the
upstream itself.

**Deletes hold.** A delete in a bucket with an upstream leaves a tombstone, so
the upstream's copy does not come back. It is written before the binding goes
and under the same lease, so a delete that answers `503` has hidden nothing,
unless an import bound the key at that very moment, and also in the same batch
as every other way to delete the asset, the REST API and expiry among them. A
process that dies in between leaves the key hidden, not revived. Deleting an
archive also hides the files the old service had extracted beside it. The
tombstone of a key also hides the entry of a mounted archive with that name,
from reads and listings of the bucket, whether the archive was written before
or after the delete, and so under every later version of the archive. The
archive's own bytes, and its other addresses in Serve, still hold the entry.
What the delete of an archive hides beside it is only the upstream's: a later
archive of the same name shows its entries. When a client deleted every key of
the folder one by one, as CMS does, the entries were deleted under their own
keys, so the same archive written there again shows none of them. A new folder
does, and so does each file written under its own key. A tombstone is never cleared while
the bucket exists: the upstream is asked only about a key that names nothing,
so a later write shows, and deleting that write hides the key again. Tombstones
are recorded, and hide entries, only while an upstream is set. One that is
cleared and set again therefore shows what was deleted in between, and an
archive's deleted entries show again while it is cleared.

**Imports.** An upstream hit on an original queues its import, and so does
`POST /api/v1/projects/{id}/compat/buckets/{bucket}/imports` with up to 1,000
keys, which is how an application's own records drive the whole move. `GET` on
the same path reports the counts and the last failures. The scheduled pass
copies up to 15 objects each time, in the runtime itself and not a container,
and starts no other once it has read 256 MiB. Buckets take turns, so one long
queue does not hold up another project's. The rate is therefore at most 2,160
objects a day for a whole Cloudflare deployment, whose pass runs every ten
minutes. Reads do not wait for it, since the upstream answers meanwhile, but a
move of 100,000 objects takes about seven weeks there.

- The bytes are written as any object is, with the bucket's default access.
  Their length is checked, and their MD5 and CRC32C where the upstream declares
  them. The step records the strongest one used. An S3 ETag counts as an MD5
  only for an object written in one part and not encrypted under a customer's
  or a KMS key. For anything else the length is the only check.
- A key that is the content of an archive Serve holds (see above) is skipped,
  as `archive`, also when the archive was written after the key was queued.
  When that archive was imported itself, the key is copied and is restricted
  unless the archive is public. That is settled once, when the key is bound: a
  later change to the archive's access does not change the copy, and neither
  does an archive written after it. A read queues no such key, so an operator
  queues those that must outlast the upstream.
- The binding and the end of the step are one conditional write. It does
  nothing if the key was written or deleted meanwhile, if the bucket's upstream
  changed, or if another pass took the step over. An import therefore never
  replaces a newer object and never revives a deleted one. A write to a key
  whose import is under way may answer the retryable `503` of a held key.
- A step that fails is tried 8 times, from 1 minute to about an hour apart. One
  whose pass died, or whose outcome is unknown because the database did not
  answer, is left alone for 10 minutes. After the 8th it fails even if what an
  earlier try wrote cannot be removed; queuing the key again removes it then. A
  copy that is still running after 30 minutes counts as a failed try. If its
  object was bound the step is done. If not, it is taken over and what it had
  written is removed. Queuing a key again retries a failed or skipped step and
  is otherwise harmless.
- The largest object is 1 GiB on both runtimes. On Cloudflare the bound is the
  processor time of one scheduled run (30 seconds): the two hashes run at about
  260 MiB per second of it. On Node the default store also holds every object
  in memory, up to its own cap. A larger object ends as `too_large`, stays
  readable from the upstream, and has to be copied by its application.

An upstream object labelled `Content-Encoding: gzip` whose bytes are not gzip is
read through as it is, but its import fails as `invalid` every time, as an
upload of such bytes does. The operator corrects the label at the upstream and
queues the key again, or writes the object to Serve without the label.

Once nothing is queued, running or failed, the admin clears the bucket's
upstream. The counts cover the keys that were queued. A key that nobody read or
listed is not known to Serve, so the application's records have to be complete.

**Archive jobs.** Once Serve serves entries, CMS's own decompression
job must not run, and CMS still needs `archiveExtractionStatus` to
reach `done`. CMS learns it only from `POST /api/notify`
(`m2m.go`), which expects:

- a Pub/Sub push envelope whose `message.data` is base64 of
  `{"type":"assetDecompressed","assetId":"<CMS asset id>","status":"done"|"failed"}`;
- a Bearer JWT checked against the one issuer, audience and JWKS
  configured in `REEARTH_CMS_AUTHM2M_*`.

On `done`, CMS lists the asset folder through the storage API and saves
the file tree, so the entry table must exist before Serve notifies. A
Serve webhook cannot satisfy this endpoint unchanged: its body is plain
JSON with an HMAC header, Serve cannot mint a Google-signed token, and
the CMS asset id is not part of the object key. Serve sends the notify
once the entry table is built, and the remaining choice is how CMS
accepts it: a small CMS change that accepts a shared-secret variant of
the endpoint, or CMS pointing its M2M issuer at a JWKS Serve publishes,
which replaces Google as the only issuer. Serve does the second, below. CMS creates its asset id only
after the upload returns (`interactor/asset.go`, upload at line 425,
`NewID` at 469), so Serve needs it from a CMS change as well: metadata
patched onto the object after the asset is created. Leaving `REEARTH_CMS_TASK_GCPPROJECT`
unset is the only CMS setting that stops the Cloud Build job today, and
it also stops CMS's import and copy tasks, so a decompression-only
switch is a CMS change too.

**The completion notice.** Serve sends it as a generic feature that knows no
application. `COMPAT_ARCHIVE_NOTICE` names the URL, the audience, the project
and bucket, the `type` to send, the object metadata name that holds the
application's own id, and the field that id is sent under. It is off while
unset. For CMS that is `assetDecompressed`, `assetId`, and a metadata name of
its choice.

- The body is a Pub/Sub push envelope whose data is
  `{"type", "<id field>", "status": "done" | "failed"}`, with the archive's
  `bucketId` and `objectId` as attributes, named as in a Cloud Storage
  notification. The id is whatever the writer of the object set, so an
  application whose writers do not trust each other has to check that its
  record of that id names this object.
- The bearer is an RS256 token of 5 minutes, signed with `COMPAT_NOTICE_KEY`,
  up to 3 private keys of which the first signs. The public halves are served at
  `/.well-known/jwks.json` on the GCS API host, whose origin is the issuer. It
  carries `email` (`archive-notice@<that host>`) and `email_verified`, which a
  push consumer compares with the service account it expects. To rotate, add the
  new key second, deploy, wait for consumers' caches, then put it first.
- A version of a mounted archive that carries the id is owed one notice,
  whether the id came with the write or was patched on later. `done` means its
  entries can be read and listed. `failed` means they never will be: a 7z, an
  unreadable zip, or one over the limits of §2. A `.ZIP` is owed none: the case
  counts, as in §2, so it is an ordinary file.
- One notice is one message id. A send that fails, answers other than 2xx or
  redirects is repeated under that id with growing pauses, up to 14 times.
  Waiting for the version to be written uses none of them. A
  sender that dies after the send repeats it too, so a consumer may see one
  message twice and tells by its id. The answer's body is never read.
- It leaves with the scheduled pass, so it can take ten minutes on Cloudflare.
- An import sends none: its application already knows the object. An id
  patched on later does.

The two settings come together or not at all, and need `COMPAT_GCS_HOST`.

### 8. 7z and the limits of servable on arrival

CMS accepts `.7z`, and 7-Zip creates solid archives by default. Under
ADR-018 a solid 7z is L3. Reading its N-th entry before repacking means
decoding entries 1 to N-1 with an LZMA dictionary of 64 MB to 1.5 GB. The
Worker has 128 MB. In practice an L3 entry cannot be read by the Worker
before repacking, and even an L1 (non-solid) 7z entry has to be LZMA
decoded to be delivered.

The layer therefore states the ADR-018 gap for this case rather than
hiding it. The first item is what is built; the others are the plan:

- a mounted `.7z` has no entries yet: they are not listed and answer
  `404`, and a key with the same name can be written as an object;
- before repacking, an entry of a 7z is read by a container, not the
  Worker, and costs a sequential decode;
- the repacking job for 7z is, for these assets, size-proportional and
  required, the cell ADR-018 §6 wants empty;
- the migration runs repacking as part of the import, so that the gap
  is closed before the application switches, and the upstream fallback
  covers 7z entries until then.

ADR-018 Open Question 3 (are distributed 7z files solid) is measured on
CMS's own archives first.

## Alternatives Considered

### Rewrite each application against Serve's REST API

The most direct path, and the one this ADR exists to avoid. Every
application pays it again, and the rewrite has to land before any data
can move.

### S3 only, and ask GCS applications to switch drivers

Smaller to build. Rejected because CMS has no S3 driver; writing one is
the rewrite above under another name.

### Emulate GCS with a separate store (as fake-gcs-server does)

A store that keeps objects by key would accept any client, but its
objects would not be Serve assets: no versions, no access modes, no
in-place archive reads. Migration would end with a second migration.

### One key, one asset, for every key

Simple, and right for single files. For CMS it turns every extracted
entry into an asset with its own version, events and webhooks, and it
requires copying every entry. Folder mounts keep one asset per CMS
asset.

### Copy extracted entries during migration

Rejected: the originals contain them, and ADR-018 reads them in place.
Copying them multiplies object count and GCS egress for no gain.

## Consequences

### Positive

- An application moves by configuration (or, for CMS, a few lines),
  and its data becomes ordinary Serve assets.
- Migration copies one object per application asset. Archives are
  readable as soon as their original arrives.
- The upstream fallback lets the switch happen before the copy ends.
- `rclone`, `gsutil` and the AWS CLI work against Serve for operators,
  once that API is set up (§1).

### Negative

- Two protocol surfaces to keep compatible with client libraries that
  change, notably authentication and checksum defaults.
- Serve stores encrypted SigV4 secrets and RSA key pairs, a class of
  secret it did not hold before.
- The layer depends on ADR-018 for mount entries. Until the in-place
  read path exists for a format, its entries answer `404` unless an
  upstream covers them.
- Resumable uploads write their bytes twice (staged chunks, then the
  asset), the price of keeping the storage ports unchanged on both
  runtimes.
- Archive completion needs CMS-side changes (§7): its M2M issuer, audience,
  key set and email pointed at Serve, and its asset id patched onto the object.
- While a bucket has an upstream, reads of missing keys depend on another
  store's availability, and an upstream object has no entry in listings.
- 7z entries are not servable on arrival (§8).
- Stored absolute URLs on hosts the application does not own remain the
  application's problem.

## Spike Results

1. **Go GCS client against a stub** (2026-11-19, `cloud.google.com/go/storage`
   v1.69.0 and `google.golang.org/api` v0.303.0, the versions CMS pins).
   - With `option.WithEndpoint` and a Serve-shaped key file, every call
     CMS makes succeeds. The token is a jwt-bearer assertion (RS256,
     `aud` = `token_uri`) exchanged at `token_uri`; no self-signed JWT
     was sent. Reads take the XML path `GET /{bucket}/{key}` with
     `Range` and `Accept-Encoding: gzip`. Metadata, list, delete and
     ACL use the JSON API. Uploads under 16 MiB are one
     `uploadType=multipart` request; larger ones are resumable (§3).
   - `SignedURL` signs locally with the key file. The signature
     verifies with the stored public key over host = endpoint hostname
     without port, path `/{bucket}/{key}`, signed headers
     `content-encoding;content-type;host`.
   - With `STORAGE_EMULATOR_HOST`, no request carries authentication and
     `SignedURL` fails. This decides B in §5.
   - The Node client (`@google-cloud/storage` 7.22) drops authentication
     on a custom endpoint unless told otherwise, ignores the key file's
     `token_uri`, reads with JSON `alt=media`, and refuses uploads whose
     response lacks matching hashes.
2. **Root-folder stripping equivalence.** gcs-unzip v0.1.10 (CMS's
   flags, local mode with its path logic unchanged) and Serve's
   extractor ran on 21 generated zips. Entries live under
   `{archive name}/`. Serve's stripping differs on 9 cases (`__MACOSX/`,
   `.DS_Store`, `Thumbs.db`, Shift-JIS names, an empty sibling
   directory, `./` prefixes, an uppercase `.ZIP`, a `..` escape). The
   rule in §2 matches gcs-unzip on all 21. Real CMS archives were not
   available; comparing the rule with a real bucket listing remains
   before migration.
3. **Solidity of CMS 7z files.** Open. A header-only tool counts files
   per compression folder and was checked on library fixtures (solid
   and non-solid both detected). Running it needs a sample of CMS's 7z
   originals. §8 already treats every 7z as not servable on arrival, so
   no decision waits on it.
4. **CMS Pub/Sub push endpoint.** Read from the CMS source; see §7.

## Decisions

- **Mount rule syntax.** A fixed generic shape, `{ prefix, depth, strip }`
  (§2), not a pattern language. A second application with another
  layout adds a `strip` value or a field, not a parser.
- **S3 `ListObjectVersions`** and GCS `versions=true` answer "not
  implemented" until an application needs them.
- **Credential lifecycle.** Managed through the existing REST API under
  `/api/v1/projects/{id}/compat/`. Revocation is immediate (§4).
  Rotation is issue, deploy, revoke. SigV4 pairs follow the same routes,
  and each issue and revocation is logged with the ids of the credential
  and its project, not with who did it. The credential's row keeps who issued
  it. Who revoked it, or changed a bucket, is not recorded.
- **S3 front end** runs on the same object layer as the GCS one (§3, §4).
  A request it would not honour in full answers `NotImplemented`.
- **S3 secrets** are encrypted, not hashed, under an operator key ring kept
  outside the database, and bound to their key's bucket and role (§4).
- **Copies** move bytes and do not share a blob yet (§3), stay in one
  bucket, and are never more visible than their source by default.
- **Upstreams** are operator settings bound to one project, not database rows
  (§7). Listings do not merge them, and deletes are remembered against them.
- **Imports** run in the scheduled pass of the runtime, not a container, up to
  1 GiB each (§7).
- **Archive completion** is a push that Serve signs as its own issuer (§7),
  rather than a shared-secret variant of the consumer's endpoint. The
  application says which object is which by patching its id onto it (§3).

## Open Questions

- Spike 3, on a sample of CMS's 7z originals.
- The §2 rule against a real CMS bucket listing.
