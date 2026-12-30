# ADR-018: Servable on Arrival — Derived Artifacts Never Gate Correctness

- **Status:** Accepted (2026-12-24, with [two limits](#limits-accepted-with-this-adr);
  in-place listing and serving are built for every accepted format, always on
  for zip and off by default for the others; the items under
  [Decisions](#decisions) are still open)
- **Date:** 2026-11-09
- **Deciders:** @rot1024
- **Related:** ADR-001 (archive extraction), ADR-009 (thumbnails),
  ADR-010 (large archive hardening), ADR-011 (gzip transmux),
  ADR-013 (static site hosting), ADR-015 (engine boundary, built-in
  derivations), ADR-017 (content-addressed blobs, upload finalisation)

## State of the code (2026-12-25)

| Part | State |
|---|---|
| List and serve a zip in place until its extraction finishes (§1, §3) | Built, always on |
| Container index of a zip, built at finalisation (§6) | Built, always on |
| Failure class on each job (§6) | Built, always on |
| Extraction of tar.bz2 | Built, always on. The format was accepted before, and its extraction always failed |
| Extraction of 7z, tar.xz and tar.zst | Built, off. `ACCEPT_MORE_ARCHIVE_FORMATS` |
| Every other format listed and served before its extraction finishes (§2) | Built, off. `SERVE_ALL_ARCHIVES_ON_ARRIVAL` |
| An entry that extraction missed, read from the original (§1, limit 2) | Built, off. `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` |
| Index, access points and repacking for formats other than zip (§2, §5) | Built. Runs when either of the two settings above is on |
| SHA-256 of an entry that is not extracted (§3), notification that an extraction finally failed, apart from the `failed` status that webhooks report (§6), overviews and other sidecars (§7) | Not built |

A setting is on only when its value is exactly `true`. [Settings](#settings)
says what each one costs and what it needs from the runtime.

## Context

Before this ADR, an archive upload was unusable until its extraction job
finished. `GET /api/v1/assets/:id/files` streamed `_manifest.jsonl`, and that
file exists only after Phase C of ADR-001; before then the listing was empty and
`/files/:id/<path>` had no object to serve. The asset was either `ready` or
it was not. For a 250 GiB PLATEAU zip that state lasted about an hour even
after ADR-011.

The job doing this work had two properties that do not belong together.
Its cost is proportional to the size of the input, and the asset could not be
used without its output. A failure was therefore an availability failure,
and the job needed the full apparatus that ADR-010 built around it:
checkpoints, stuck-job reconciliation, capacity backoff and partial-failure
reporting.

The formats Serve accepts are fixed by what the extractor can unpack in one
pass: zip, tar and tar.gz. Other containers (7z, tar.bz2, tar.xz, zstd)
are refused rather than served slowly.

The design notes behind this ADR argue that both problems have the same
cause: Serve treats an artifact it derives from the upload as a
precondition for serving the upload. This ADR records the principle that
removes the precondition and what follows from it for containers, indexes,
delivery and jobs.

## Decision

### 1. Principle

Serve makes three promises:

1. **Servable on arrival.** An upload can be listed and read as soon as
   the upload completes. For archives this holds for zip only; see the
   limits below.
2. **Faster with time.** Derived artifacts make reads cheaper as they
   appear.
3. **Content is not interpreted.** Serve understands containers and
   compression, not what the files inside mean.

The three depend on each other. Because Serve does not interpret content,
it can be closed as a domain-independent layer. Because it does not
interpret, the only derivations it makes are structural optimisations, and
a structural optimisation can always be skipped: the original can still be
read without it, only more slowly. That is what makes the first two
promises possible.

The invariant underneath is one sentence: **a derived artifact never takes
part in correctness.** Every response Serve gives must be producible from
the original bytes alone. A derived artifact may change how many requests
or how much CPU a response costs; it may not change whether the response
can be given. A feature that cannot work without a derived artifact breaks
this ADR, however useful the feature.

#### Limits accepted with this ADR

The promises and the invariant are the direction. Two limits apply to what
is accepted now:

1. **Only zip is served before extraction**, unless
   `SERVE_ALL_ARCHIVES_ON_ARRIVAL` is on. An archive in any other format
   waits for extraction to produce a file list. An entry answers `404` unless
   the extractor has already written it. The uploaded archive itself can still
   be downloaded. An entry of a zip that cannot be read in place, such
   as a damaged one, answers `404` until the extraction finishes. In a zip, an
   entry that is encrypted, or compressed with a method other than store and
   deflate, answers `501`.
2. **After extraction finishes, only extracted files are served**, unless
   `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` is on. A file
   that extraction missed answers "not found" (`404`), even though the zip
   still contains it. There is no fallback to the zip. An extraction can
   finish with some entries failed, and the job's error then gives their
   count. A finished extraction cannot be started again,
   so the way to get a missed file served is to upload the archive again.

The second limit is an exception to the invariant: once extraction has
finished, its output decides whether an entry can be served.

A legacy version can serve files from two extraction folders (ADR-005). Before reading a manifest,
Serve checks for one file in the version folder, regardless of the requested prefix. A file or a
continuation cursor means Serve cannot confirm the folder is empty, so the list returns `409`.
Otherwise Serve uses the older manifest if present. Extractions before the 2026-11-05 amendment
wrote into that older folder, where files from those runs or the first upload can still be served
without appearing in the manifest. This overlap ends when the version has been extracted again.

In-place entries take precedence over the manifest. After extraction, with `SERVE_MISSED_ENTRIES_FROM_ORIGINAL`
on, Serve checks the original before sending the manifest and appends missed entries. If the reader refuses a
zip or an archive without a recorded index, Serve uses the manifest when available. Before extraction reports
completion, a refused zip can list stored entries while `/files` still returns `404` for them.

A readable list returns `200` even with no matches. An unavailable list returns `409`. A refused indexed non-zip archive
also returns `409` despite a manifest because the index may recover. The code is `files_not_ready` for pending or running jobs,
including automatic and manual retries, and `files_not_readable` otherwise. Unrecovered storage errors before streaming return `500`.
If a read fails during streaming or the last line is cut short, Serve breaks the connection. Discard partial lists.

#### Settings

Both limits hold exactly as written while the settings are off, which is the
default. Each of the first two settings lifts one limit and leaves the other in
place. The third adds formats.

| Setting | What changes when it is `true` |
|---|---|
| `SERVE_ALL_ARCHIVES_ON_ARRIVAL` | Lifts limit 1. An archive of any accepted format is listed and served from its original until its extraction finishes, as soon as it can be read (§2). Until it can be, an entry that the extractor has already written is served. A failed extraction leaves it served that way |
| `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` | Lifts limit 2. After extraction, an entry with no extracted file is looked up in the original, and the listing adds the entries that the manifest lacks. Extracted files still answer first |
| `ACCEPT_MORE_ARCHIVE_FORMATS` | `.7z`, `.tar.xz`, `.txz`, `.tar.zst` and `.tzst` uploads are archives. When it is off they are single files, as before |

An entry read from the original passes the same access checks as an extracted
file, because the checks run before Serve decides where the bytes come from.

Costs of the first two settings:

- The extractor reads an archive that is not a zip once more, before it
  extracts it, to write the index. A tar or tar.gz that turns out to need
  repacking is read twice more.
- The index of a tar.gz holds a window of up to 32 KiB for each 4 MiB of its
  contents, before compression: at most about 0.8%.
- An archive that has to be repacked keeps a second copy of its contents,
  compressed as gzip, for as long as its original is kept.
- With limit 2 lifted, a path that does not exist costs a lookup in the
  original before it answers `404`.

An archive stored before a setting was turned on has no index. It is served
from the original only when it is small enough to scan (§2). Nothing builds
indexes for existing archives.

The Node runtime has an extractor only when `CONTAINER_LAUNCHER` is set. Without
one, nothing is indexed or repacked there. With the first setting on, it then lists and serves a small tar or tar.gz by
scanning it. An archive in a format that needs repacking has no file list
there and its entries answer `404`; the archive itself can be downloaded.

**A zip over an extraction limit stays available.** The extractor refuses an
archive that has too many entries or would expand too far (#100). Its
extraction does not finish, so a refused zip keeps being served in place. Two
cases are not covered: a zip whose central directory is over 128 MiB cannot
be read in place, and an archive in another format has no in-place path while
limit 1 holds. Those are marked `failed`, and the uploaded archive can still be
downloaded.

A zip in which very many entries are replaced by later ones of the same name
can take several reads of its central directory to list. When it could take
more than four, which one more read finds out, Serve does not list it in place.
Its entries are still served. With `SERVE_MISSED_ENTRIES_FROM_ORIGINAL` on,
listing such a zip after extraction returns `409 files_not_readable` even
for a prefix with no matches. The manifest alone can omit a served entry.
An ordinary zip is listed in one read, after the one or two that open it.

ADR-015 §3 already states the narrow form of this ("the original is always
servable"). This ADR extends it from the original file to the entries
inside an archive.

For a CMS built on Serve, the visible change is not a shorter wait but a
different kind of wait. Instead of "the listing appears when extraction
finishes", the listing of a zip appears when the upload finishes and becomes
faster when the jobs finish.

### 2. Archive containers: zip now, every format by design, speed in three levels

Serve does not avoid formats. The goal is that every accepted format can be
read entry by entry without extraction, and that formats differ only in how
fast. By default that covers zip alone (§1, limit 1). The rest of this section
applies to the other formats once a setting lifts that limit.

| Level | State | Formats | Derived artifacts needed |
|-------|-------|---------|--------------------------|
| L1 | Random access as is | zip, uncompressed tar | Container index only |
| L2 | Random access once an index is added | tar.gz | Container index + access-point table |
| L3 | Read after repacking | tar.bz2, tar.xz, tar.zst, 7z | Repacking |

**The Worker decodes only DEFLATE.** The platform has a decoder for it and none
for bzip2, LZMA or zstd. Shipping those to the Worker would add decoders that
run on untrusted input inside 128 MB of memory. So a format whose compression
would allow random access (bz2 blocks, split xz, seekable zstd, a non-solid 7z)
is repacked all the same. It is readable when the repacking ends, not at the
moment the upload ends.

A tar or tar.gz moves to L3 in four cases: a tar with a sparse file that has
holes, a tar.gz with a DEFLATE block that decodes to more than 32 MiB, a tar.gz
that needs more than 8,388,608 access points or 4 GiB of saved windows, and a tar.gz that costs far more to
decode than it holds, such as one made of tiny gzip members or empty DEFLATE
blocks. The last one is decided for every stretch of the file: its compressed
bytes, plus 2 KiB for each access point, may be at most 4 MiB more than twice
what it decodes to. For the same reason an access point follows as soon as the
data since the last one is 1 MiB more than it decodes to.

**tar.gz is L2.** The deciding quantity is the decompressor's window.
DEFLATE's dictionary is 32 KiB, so an access point costs 32 KiB of saved
window. For 1 GB of uncompressed data with an access point every 4 MB, the
windows total about 8 MB. LZMA windows are 64 MB to 1.5 GB, three to four
orders of magnitude larger, which is why the same trick does not carry
over. Random access into gzip through saved windows is established
practice (zran.c, indexed_gzip, ratarmount, rapidgzip).

tar itself is a sequence of 512-byte header blocks, so one pass yields a
`name → uncompressed offset` table. Only the outer gzip is hard. A tar.gz
therefore needs two indexes: the tar entry table and the gzip access-point
table.

An access point is a DEFLATE block boundary, and it can fall inside a byte. To
start there, the Worker gives the platform's decoder a stored block that holds
the saved window, then empty blocks that bring the bit position to that of the
access point, then the original bytes. The gzip bytes are never rewritten.

**Before the index exists** the Worker reads a tar or tar.gz in one bounded
pass: at most 100,000 entries, and 128 MiB of tar, or 16 MiB of gzip that
decodes to at most 64 MiB. That gzip may at no point have taken up more than
twice what it has decoded to, plus 2 MiB. An archive past these limits is not
listed until its index is written. The scan refuses the whole archive when a header could be read
in more than one way (for example a sparse file or a malformed extended header),
so that it never names an entry differently from the extractor. The index then
decides.

Until then, every read of one tar.gz entry decodes the file from its start. A tar has no such cost.

A read that decodes holds back its last chunk until the length and the CRC-32 of
the entry match, as for a zip entry. A range is not checked, because it does not
cover the whole entry. `If-Range` works as it does for an extracted file.

**The index is written first.** The extraction job writes it before it extracts
the first file, so a large archive becomes readable after one pass. The
archive gets no index, and stays under limit 1, when an entry name is not valid
UTF-8, when the original changes while it is read, when bytes follow the last
gzip member, when its names or access points are more than an index may hold, or
when its pack would be larger than one upload allows (about 97 GiB).

**L3 becomes L1 by repacking.** A solid 7z stores each folder as one LZMA2
stream; reaching the N-th file of a folder means decompressing files
1..N−1, and the window is too large for zran-style access points. The
extraction job writes its files back to back into one repacked object (§5),
with an index over it. All three levels therefore fall
under "faster with time". The one thing a solid archive does well, reading
front to back once, is exactly the pass that repacking and index building
need.

**What 7z extraction refuses.** An archive that uses encryption, BCJ2, PPMd,
a filter for a processor other than x86, or Deflate64, that is split into volumes, or that is
self-extracting, fails its extraction and says why. An archive whose decoders
would need more than `MAX_DECODER_MEMORY_BYTES` (1.5 GiB by default) for their
dictionaries is refused before that memory is allocated.

**What tar.zst and tar.bz2 extraction refuses.** The zstd decoder keeps room
for two windows, so a tar.zst may have a window of at most half of
`MAX_DECODER_MEMORY_BYTES`. A tar.zst or tar.bz2 with bytes after its last
frame or stream, zero padding included, is reported as damaged.

### 3. zip is read in place

zip compresses each entry independently, and the central directory gives
each entry's offset and compressed size. A zip can therefore be read
remotely without extraction, and Serve does so until its extraction finishes
(§1, limit 2). In Go, `zip.NewReader(io.ReaderAt, size)` over a `ReaderAt`
that issues HTTP `Range` requests is enough; ADR-001 already uses this
adapter to read the central directory.

For signed uploads with a completion tag on the row, Serve checks cached directories for 24 hours
from the start of the upload. An upload that an older release completed without recording the
tag is not checked. Shared blobs need no check. Without a tag, Serve reuses
the directory.

Before reusing a directory for a list or an entry lookup that reads no bytes, Serve compares its
tag with the original’s current tag from `HEAD`. A mismatch triggers one reload at the recorded
size. If the `HEAD` request fails or the reloaded directory still has a different tag, the request returns
`500`. A refusal other than a missing object normally stays cached for one minute.

After a replacement, site rules in memory and entries read from a repacked archive can still come
from the earlier upload until that instance lists the archive or the 24-hour window ends.
Serve starts a separate cache entry when the window ends. Site rules saved on the row at upload
are outside this check.

In steady state, with the central directory cached, an entry costs one
request. Strictly it is two, because the local file header's extra field
may differ in length from the central directory's copy. Reading
`[localHeaderOffset, localHeaderOffset + 30 + nameLen + 64 KiB + compressedSize)`
covers the worst case in one request.

A deflate entry read this way can be delivered without decoding. The
transmux of ADR-011 (gzip header + the entry's raw DEFLATE stream + a
trailer built from the central directory's CRC-32 and size) works at
request time as well as at extraction time: the Worker writes a 10-byte
header, streams the entry's compressed bytes, and appends an 8-byte
trailer. The response follows the existing rules for gzip-stored objects
(`core/file/handler.ts`): passed through when the client accepts gzip and
sent no `Range`, decoded otherwise.

A zip read this way holds every file of its version. A path it lacks is a
404, and its own `_headers` and `_redirects` apply; nothing stored for an
earlier upload of the asset is consulted. The rules of a zip are parsed at
upload finalisation. Those of any other archive are read from it in place, and
each running server keeps the parsed rules of the archives it served last,
because a tar.gz without an index is decoded from its start to reach them.

Three pitfalls:

- **Zip64.** Archives over 65,535 entries or 4 GB use the Zip64 end of
  central directory record. The EOCD comment can be up to 65,535 bytes,
  so the tail read is about 128 KB. For small zips, reading the last 1 MB
  fetches the central directory in the same round trip.
- **Filename encoding.** Without the UTF-8 flag, a name may be CP437 or
  Shift_JIS and the bytes do not say which. `archive/zip` sets `NonUTF8`
  and converts nothing.
- **Eager parsing.** `zip.NewReader` parses the whole central directory
  into `[]*zip.File`. At 50,000 entries that is 50,000 allocations per
  request; at that scale a streaming parser is required.
- **Data descriptors.** 72.8% of the entries in PLATEAU zips carry a data
  descriptor, so the local header's sizes are zero. Sizes and CRCs come
  from the central directory only (Measurement 2).

Filename encoding is not a corner case for the target corpus: no entry in
the 1,635 PLATEAU zips sets the UTF-8 flag, and non-ASCII names occur in
citygml zips. The encoding is decided once per archive (UTF-8 when every
name decodes strictly, then the Info-ZIP Unicode Path extra field, then
one legacy charset for the whole archive) so that names never flip
between entries.

**Entry hashes.** An entry read in place has only the CRC-32 that the
central directory records. The manifest MD5 that `file sync` compares
today (ADR-001) is computed during extraction, so an archive that is not
extracted has none. The listing can report `crc32:<hex>`, which a client
computes locally as cheaply as MD5, but CRC-32 detects accidental change
and is not a content address. A per-entry SHA-256 needs a full decode,
which makes it a size-proportional optimisation job (§6): the listing
would show it once it exists and never wait for it. That job is not built.
Extraction records a SHA-256 for each file it stores, in every format
(ADR-017).

### 4. Two indexes, two owners

| | Container index | Content index |
|---|---|---|
| Maps | Entry name → physical byte range | Attribute value → logical offset |
| Requires knowing | The container format | The content's schema (a parser is domain knowledge) |
| Cost | zip: tail read only; others: one pass | Proportional to input size |
| Owner | Serve | The service above Serve |

Both indexes can be built in the same pass, but if Serve builds the
content index, Serve has to understand CityGML, and the boundary of
ADR-015 §2 condition 4 is gone. The single pass is kept by the shape of
Serve's API instead: Serve provides the container index and an endpoint
that streams an entry's decompressed bytes in order, and the service above
builds its content index from that stream when Serve's webhook calls it.
Serve's scope stays at the container.

**If mokuji is used, the layers are separated by tokenizer vocabulary.**
Tokenizing `udx/bldg/53394525_bldg_6697_2_op.gml` yields terms such as
`udx`, `bldg`, `gml` and the mesh code, and
`prefix:udx/bldg/ ∩ mesh:53394525` is an intersection of posting lists.
Knowing that `bldg` means "building" is domain knowledge.

- Serve's tokenizer: path segments, extensions, substrings. It does not
  interpret naming conventions.
- The upper service's tokenizer: maps `bldg` to a feature type and
  `53394525` to a second-level mesh.

Both use the same index format; the vocabulary decides the layer.

A side effect: a posting list is already an ordered ID sequence, so a
listing is a query with one term, and pagination needs no format of its
own. A sorted index also fixes the reason central-directory reads break
down at high entry counts — the central directory is a run of
variable-length records that cannot be read partially, while a name-sorted
index turns a prefix listing into a binary search plus a contiguous range.

For prefix listing alone, a sorted flat array is smaller, faster and
simpler than mokuji. mokuji wins only for infix matches (`*_bldg_*`) and
multi-term intersections. Adopting mokuji for the container index is
therefore a decision to run one index format across layers, made for
operational reasons rather than performance, and is left open (see Open
Questions).

### 5. Delivery without decoding

A response body Serve sends with `Content-Encoding: gzip` is always a
single gzip member. A concatenation of members is valid gzip by RFC 1952,
but clients do not read it: Chromium, Firefox and WebKit decode the
first member and drop the rest without an error, curl and wget do the
same, and `DecompressionStream("gzip")` in workerd and Node throws on
the second member (Measurement 1). BGZF, which is a run of members, is
therefore not a delivery format.

A repacked object is instead one gzip member whose DEFLATE stream is
written with a full flush at every access point (every 1 MiB of input by
default). A full flush ends the block on a byte boundary and resets the
dictionary, so the compressed bytes between two access points decode on
their own with no saved window. The access-point table records, per
segment, its compressed offset, its uncompressed length and its CRC-32.
For a byte range the Worker:

1. issues one `Range` read to R2 covering the segments that hold the
   range,
2. writes a 10-byte gzip header,
3. streams the segments unchanged,
4. appends an empty final block (`03 00`) and an 8-byte trailer whose
   CRC-32 is the `crc32_combine` of the segments' recorded CRCs,
5. sets `Content-Encoding: gzip`.

This is the transmux of §3 applied to a range of segments instead of a
zip entry. The client decodes. Workers bill CPU time and not I/O wait, and
combining CRCs costs microseconds, so this path costs about the same CPU
as passing an uncompressed object through. The choice between "range read
and decode" and "store expanded and pass through" disappears.

The repacker also starts a segment at every entry that is at least one
interval long, so such an entry is a run of whole segments and its
response carries no bytes of its neighbours. It goes out as gzip, without
decoding. Smaller entries share
segments; reading one decodes at most one interval in the Worker and
returns the slice, which costs a few milliseconds of CPU and streams. The
rules for gzip-stored objects in `core/file/handler.ts` still apply: the
single member is passed through when the client accepts gzip and sent no
`Range`, and decoded and sliced in the Worker otherwise.

The interval is a size trade-off. A full flush resets the dictionary, and
CityGML compresses about 20 times, so short segments lose most of their
context. On PLATEAU bldg files a flush every 64 KiB costs 33% to 61% in
size against one unbroken stream, every 256 KiB costs 9% to 16%, and
every 1 MiB costs 2% to 4% (Measurement 1). BGZF's 64 KiB members lose the
same. Free egress makes the over-read of a wide interval cheap, so 1 MiB
is the default.

**gzip is the single encoding.** zstd reached Safari in 26.3
(2026-02-11) and became Baseline Newly Available that day; Chrome 123 and
Firefox 126 shipped it in 2024. Baseline Widely Available is expected on
2028-08-11, so clients without zstd remain for now. Support rates are not
the deciding issue. Supporting clients without zstd means either storing
two encodings, which gives back half the storage saving, or transcoding
at request time, which ends "no decoding". zstd compresses 20–30% better,
but one encoding that every client accepts unchanged is worth more here.
Serve moves to seekable zstd once `Accept-Encoding: zstd` is Widely
Available.

**Request count matters more than CPU.** R2 Class B reads cost
$0.36/million, egress is free, and a range read is one Class B operation
whatever its size.

- Designs that issue many small ranges pay in operations. Laying documents
  out so that posting lists are contiguous is correct for the bill as well
  as for latency.
- Free egress makes over-reading cheap, which favours wider access-point
  intervals.
- Worker memory is fixed at 128 MB. Any path that decodes must stream
  (`DecompressionStream`); the pass-through path is unaffected.

These figures are Cloudflare's. On another runtime (ADR-012) the same
structure holds but the balance between operations, egress and CPU has to
be rechecked.

**The exception is a second path.** An API that returns a few attributes
from inside a file cannot pass bytes through; it has to decode and parse
the XML, and it pays CPU for it. Serve's request paths are therefore
"return bytes" (cheap) and "interpret content and return it" (expensive).
The second belongs to the service above Serve, which is the same line as
§4 and as the Serve / untiled split in ROADMAP.md.

### 6. Jobs: on the existing machinery, classified on two axes

The job machinery that thumbnails and extraction already use stays, for
its retries. Derivations are put on it rather than taken off it.

| | Required | Optimisation |
|---|---|---|
| **Size-independent** | Thumbnails | Container index |
| **Size-proportional** | Extraction of the other formats, while limit 1 holds | Extraction of an archive that can be read in place, repacking, access-point tables, content indexes |

An empty bottom-left cell is the measure of a healthy design. Without this
ADR, all archive extraction sits in that cell. This ADR moves zip extraction
to the bottom-right. Extraction of the other formats follows it when
`SERVE_ALL_ARCHIVES_ON_ARRIVAL` is on, once the archive can be read in place.

Indexing and repacking are a step of the extraction job, not jobs of their
own. A failure in that step does not stop the extraction, and the archive then
has no index.

**Failure handling is a separate attribute.** The columns say whether a
feature is missing until the job finishes. They do not say what a failure
means, and one job fits neither column: the whole-object hash
verification that ADR-017 §2 runs after a presigned multipart upload. It
is size-proportional, and it does not gate reads, because a `pending`
version is servable, so it does not fill the bottom-left cell. Its failure
deletes the version, which is neither a missing feature nor a slower read.
Serve stores the failure class on the job. The API returns `failureClass` only when the job has failed.

| Failure class | Jobs | A failure means | Handling |
|---------------|------|-----------------|----------|
| Missing feature | Thumbnails, extraction of an archive that cannot be read in place | A feature is absent | Retry; notify on final failure |
| Slower reads | Extraction of an archive that can be read in place, container index, repacking, access-point tables, entry hashes | Reads cost more | Retry; do not notify |
| Rejected version | Hash verification (ADR-017 §2) | The version is deleted and never becomes active | Retry transient read errors only; a mismatch is final; notify the uploader |

Alerting on every failure with the same weight buries the ones that
matter. One attribute on the job, its failure class, is enough. Webhooks
(ADR-007) report every change of status, `failed` included. Nothing notifies by
failure class yet, or only when a failure is final.

**Indexing in the upload stream is rejected.** Reading the bytes as they
pass through the upload was considered and rejected because:

- zip keeps its central directory at the end, so nothing needs a full
  read. Done asynchronously the job takes a few hundred milliseconds, and
  the premise that async indexing is expensive does not hold.
- Multipart parts arrive in parallel and out of order, so a sequential
  parser loses its input order.
- It does not work with direct uploads to presigned URLs.
- In a zip with data descriptors (sizes written after the data), the end
  of an entry is not evident from the stream. The central directory gives
  it with certainty.
- An indexing failure would become an upload failure.
- Existing objects need a backfill path anyway, so there would be two
  implementations.

**The container index is built in upload finalisation.** Reading a
central directory depends on the entry count, not the input size; a 10 GB
zip has the same central directory as a 10 MB zip with the same entries.
The worst case can be bounded, so the work fits in finalisation, next to
the size and the SHA-256 that ADR-017 computes there.

As a safety valve, when the central directory exceeds a threshold (for
example 100,000 entries or 20 MB), finalisation skips the index, records
that it skipped, and continues. The index is built by another path if it
is needed. The long tail cannot stall an upload.

This works only because the index takes no part in correctness. If the
listing API required the index, a skipped or failed index would be an
availability problem and the state management of ADR-010 would come back.

### 7. Sidecar or conversion

One criterion decides: **if the original already has an internal structure
that allows random access, add a sidecar; if not, convert.**

| Format | Decision | What is needed |
|--------|----------|----------------|
| zip | The index is inside the original | The central directory (optionally a container index) |
| Tiled GeoTIFF | Sidecar | External `.ovr` overviews; no COG conversion |
| Stripped GeoTIFF | Conversion | Strips cannot be read partially across the width |
| CityGML | Sidecar | An external attribute index |
| GeoJSON | Conversion | Not partially readable by structure; JSONL + mokuji makes it so |
| 7z | Conversion | Repacking |

The table is a criterion, not a list of work this ADR commits to. Serve builds
the zip and 7z rows. The others are for the feature that first needs them.

This is more precise than "derived artifacts are cloud-optimised by
default", and it leaves the original untouched wherever it can, in line
with ADR-015 §1 (the original is the source of truth).

**GeoTIFF.** A COG is tiled, has overviews, and has its IFDs at the
front. A sidecar can add only the overviews. Whether an original is tiled
is readable from its TIFF tags, so like the solid-7z check it is measured
first (Measurement 4: GeoTIFFs from COG pipelines are tiled, older
science rasters such as Hansen GFC and WorldPop are one-row strips, and
PLATEAU orthos are mostly small tiled files). Overview generation makes
smaller images, as thumbnail generation
does; a thumbnail is the top level of the pyramid and an `.ovr` is every
level, so the two may share an implementation.

**mokuji + JSONL.** An inverted index plus a row store plus offsets is the
structure of Lucene's inverted index and stored fields. Against Parquet:

- Parquet is columnar; "this column for every row" is fast. Suited to
  aggregation and analysis.
- mokuji + JSONL is "every field of a few rows" fast. Suited to search and
  lookup.

Catalogue search, geocoding and CityGML attribute retrieval are all
lookups. The index and the JSONL are kept as two files, not one: a
standalone JSONL can be read by DuckDB's `read_json_auto`, `jq` or
`ripgrep` with no mokuji at all, which lowers the cost of adoption.
Compressing the JSONL is the same block-compression problem as above; if
mokuji can describe the compressed block boundaries of an external file,
CityGML and JSONL use one mechanism.

### 8. The container index is metadata of the original

ADR-015 §2 condition 3 admits only one generation of derivation. An index
over a repacked object would be a derivation of a derivation and
would break that rule in form.

The container index is therefore classified as **metadata of the
original**, not as a derived artifact. The central directory is part of
the zip; a reformatted copy of it is metadata in the same sense as the
size or the checksum. Under this classification the conflict disappears,
and building the index in finalisation (§6) is justified the same way as
computing the checksum there. The index is keyed by the blob's SHA-256
(ADR-017 §3), so every version in a workspace that points at the same
blob shares one index. This holds for zip.

The index of a blob is stored beside it, as `{blob key}.container.v1`, or
`.container-stripped.v1` where the paths leave out a single root folder. That
depends on the filename of the row, so a blob has at most two indexes. Every
upload writes the index again, with the same bytes: skipping it would show in
the calls of the upload that the workspace held the file. It is deleted
together with the blob, and a failed upload does not give it up, because
other rows may read it.

An original at its own key has its index next to it
(`assets/{id}[/v/{vid}]/_archive/container.v1`). So does a presigned upload
that is moved to a blob afterwards: its index stays, because it describes the
same bytes. The key is recorded in the asset or version row's system metadata.
Readers take it from the row and never derive it, and a row whose index is
missing reads from the central directory.

Only the extractor can write the index of any other format, and it works for
one row. That index (`container.v2`) and the repacked object (`pack.v1`) are
therefore the exception: they are stored under the root of the row whose
extraction wrote them, next to its extracted files, and are deleted with that
row. Two rows that share a blob each have their own.

## Alternatives Considered

### Support only the formats that are fast

Accept zip and refuse the rest, or accept only L1. Rejected: it pushes
repacking onto every uploader, and it is unnecessary once every format is
readable and the levels grade only speed. While limit 1 holds, the other
accepted formats are still taken, and are served after extraction.

### Keep extraction as a precondition

Keep today's model and make extraction faster. Rejected: ADR-011 already
removed recompression and the wait is still about an hour at PLATEAU
scale. The cost is not the speed of the job but the fact that the asset
waits for it. Formats other than zip keep this model while limit 1 holds.

### Indexing in the upload stream

Rejected; see §6.

### zstd as the stored encoding

Rejected for now; see §5. Revisited when `Accept-Encoding: zstd` is
Baseline Widely Available.

### Serve builds the content index in the same pass

Rejected; see §4. It puts schema knowledge into Serve.

### Treat the container index as a derived artifact

Rejected; see §8. It conflicts with the one-generation rule for
repacked objects and would keep the index out of finalisation.

## Consequences

### Positive

- A zip can be listed and read as soon as its upload completes. "Ready"
  stops being a gate for zips.
- Zip extraction leaves the required × size-proportional cell. When it
  fails, a zip that can be read in place stays available and its reads are
  slower, so the recovery machinery of ADR-010 stops guarding availability
  for such zips.
- With the settings on, every accepted format is read in place, and 7z,
  tar.xz and tar.zst become slow formats instead of opaque files.
- A zip needs no storage beyond the original to be served, and its deflate
  entries are delivered without decoding.
- Alerts are limited to failures that remove a feature.

### Negative

- By default a tar or tar.gz still depends on its extraction, and a failed
  extraction leaves it unlisted and its missing entries unreadable (§1,
  limit 1).
- By default a file that zip extraction missed can be read before the
  extraction finishes and answers `404` afterwards (§1, limit 2).
- Serve gains format-specific read paths in the Worker (zip central
  directory, tar headers and entry tables, gzip access points, full-flush
  segments) where before it served only whole objects.
- A repacked archive is stored twice, once as uploaded and once repacked, and
  its extracted files are a third copy.
- Every gzip body Serve emits, and every object it passes through as
  gzip, must be a single member. An object stored as concatenated members
  must be decoded in the Worker with a decoder that continues past the
  first member, because `DecompressionStream` does not (Measurement 1).
- Reads of an archive that has no index yet cost more requests and more
  CPU than reads of extracted objects. The cost falls as jobs complete,
  but it is a real cost during that window. An L3 archive cannot be read until
  it is repacked.
- The listing API and static site hosting (ADR-013) must work from the
  original when no index exists: the central directory for a zip, and a
  bounded sequential scan for a tar or tar.gz.
- ADR-015 §4 describes extraction as the way an archive becomes servable.
  That is no longer true for zip, and for the other formats it depends on
  limit 1. ADR-001 and ADR-011 say so.
- An archive that is not extracted has no per-entry MD5 (§3). `file sync`
  compares the CRC-32 and size of a zip entry read in place. Without a
  comparable hash it downloads the entry.
- The gzip-only decision leaves the 20–30% zstd compression gain unused
  until 2028 at the earliest.

## Open Questions

### Measurements, in this order

1. **Does a browser `fetch` read a multi-member gzip to the end?** zlib
   handles it, but some HTTP stacks have historically stopped after the
   first member. If this fails, §5 fails, so it is measured before
   anything else.
2. **The distribution of zip entry counts (p99).** This decides whether a
   container index is needed at all. If p99 is around 5,000, reading the
   central directory per request is enough.
3. **Whether distributed 7z files are solid.** Read the unpack-stream
   count per folder from the header. One file per folder needs no
   repacking.
4. **The ratio of tiled to stripped GeoTIFFs.** This decides whether
   sidecars are enough.
5. **The distribution of LZ77 back-reference distances.** Whether access
   point windows can be trimmed. Research-oriented and not urgent.

### Measurement results (2026-11-19)

All runs were local or read-only `Range` requests to public URLs. The
scripts are kept with the implementation PRs so the numbers can be rerun.

**1. A multi-member gzip is not read to the end.** The body was
20,154,551 bytes of CityGML-like text, served with
`Content-Encoding: gzip` as BGZF (64 KiB members), as 1 MiB members, as
two tiny members, and as a BGZF range cut, both directly and through a
local workerd Worker with `encodeBody: "manual"`.

| Client | Result |
|---|---|
| Chromium 156, Firefox 144, WebKit 26 | First member only, no error (BGZF arrives as 65,280 bytes) |
| curl 8.7.1, wget | First member only |
| `DecompressionStream("gzip")`, workerd and Node | Throws on the second member |
| Python requests, Go net/http, Node fetch (undici) | All members |

§5 was rewritten from BGZF to full-flush segments in one member. That
layout returned the exact bytes in Chromium, Firefox, WebKit, curl,
workerd and Node
`DecompressionStream`, for the whole object, a 30-segment cut and a single
segment, with the trailer CRC built by `crc32_combine`. A local workerd
Worker that assembled the member itself, from one `Range` read of the raw
segments and a segment table, gave all three browsers the exact bytes
too.

The size cost of the flushes, against one unbroken deflate stream at
level 6, on four PLATEAU bldg `.gml` files of 26 to 43 MB:

| Interval | Size cost |
|---|---|
| 64 KiB | 33% to 61% |
| 256 KiB | 9% to 16% |
| 1 MiB | 2% to 4% |

On synthetic CityGML-like text the 64 KiB cost was only 1.0%, because that
text compresses 8 times where real bldg files compress 17 to 26 times.

**2. The p99 zip needs a container index.** Sample: every zip resource of
the 367 `plateau*` datasets on geospatial.jp CKAN, 1,635 of 1,642 parsed
(7 returned HTTP 500), 3.45 TB.

| | p50 | p90 | p99 | max |
|---|---|---|---|---|
| Entries | 1,515 | 20,903 | 73,234 | 283,475 |
| Central directory | 170 KB | 2.68 MB | 13.2 MB | 41.9 MB |
| Zip size | 269 MB | 1.94 GB | 41.8 GB | 269 GB |

109 zips use Zip64. 72.8% of entries carry a data descriptor. Only store
and deflate occur. No entry sets the UTF-8 flag. A general corpus of 417
zips (Natural Earth, TIGER/Line, PyPI wheels, Maven jars) has a p99 of
1,427 entries and a 146 KB central directory.

**3. Distributed 7z files are solid.** 106 of the 114 PLATEAU `.7z`
resources (668 GB, all LZMA2) have a folder holding more than one file,
and 33 hold every file in one folder. The 8 non-solid files are orthos
with one file per folder. One citygml folder holds 165,936 files and
4.3 GB uncompressed. 22 of 24 sampled GitHub release `.7z` files are
solid. Repacking is the common case for 7z, not the exception.

**4. Tiled GeoTIFFs come from COG pipelines.** 240 of 304 sampled files
are tiled, but about 210 of those come from sources that publish COGs
(Copernicus DEM, ESA WorldCover, Sentinel-2, OpenAerialMap). Hansen GFC
and WorldPop are all stripped, mostly one row per strip. Of 35 random
PLATEAU ortho zips, 30 hold tiled TIFFs (mostly 128x128, uncompressed)
and 5 hold stripped ones. Sidecars cover most PLATEAU orthos; legacy
science rasters need conversion.

**5. Most back-references are short.** Over 7 PLATEAU bldg `.gml`
entries (26 to 58 MB each), 34.9% of matches reach beyond 4 KiB, 30.4%
beyond 8 KiB, 8.3% beyond 16 KiB and 3.3% beyond 24 KiB.

### Decisions

Each item carries a proposed answer, for the deciders to accept or
change.

- Whether the container index uses mokuji or a sorted flat array (§4).
  *Proposed:* a sorted flat array sorted by the UTF-8 bytes of the path,
  whose records are the in-memory table layout byte for byte. One sort
  serves exact lookup, prefix listing, delimiter listing and continuation
  tokens, and one builder writes both the cache and the file. mokuji stays
  open for content indexes above Serve.
- The finalisation thresholds for skipping the container index (§6).
  *Proposed:* build it up to 100,000 entries or 20 MiB of central
  directory, which covers PLATEAU's p99. Skip it, and record the skip,
  when the central directory fits the 1 MiB tail read (the p50 zip),
  because the index cannot beat that read.
- The shape of the decompressed-stream endpoint and the webhook that
  hands it to the service above Serve (§4). *Proposed:* no new endpoint.
  `GET /files/:id/<path>` without `Accept-Encoding: gzip` already streams
  an entry's decoded bytes in order. The webhook waits for ADR-007.
- Which hash an in-place entry reports in the listing (`crc32:` from the
  central directory, or a SHA-256 filled in later by an optimisation
  job), and the matching change to `file sync` (§3). *Proposed:*
  `crc32:` now, and `file sync` computes CRC-32 locally for such entries.
  A SHA-256 job is a later optimisation.
- Whether zip extraction continues at all once zip entries are served in
  place, or is kept only where it measurably reduces request cost.
  *Proposed:* keep it during the rollout, with extracted objects read
  first so archives that are already extracted respond exactly as today.
  Decide after measuring that a warm in-place read costs the same single
  request as an extracted one.

## Notes: research directions

Building a search index that works through gzip overlaps with existing
work. zran plus an inverted index is what zindex already does, and a
single-pass build is the natural engineering choice. Two parts look new:
minimising access-point windows by analysing back-reference distances
(the distribution for geometry-heavy XML appears unmeasured), and making
the index an immutable file format designed for HTTP `Range` and
distributed separately from the data. Existing tools pair a local index
with a local file; distributing only the index would make existing public
data searchable without touching the originals. Measuring the windows
comes first, because the more it saves, the more practical the
distributable index becomes.
