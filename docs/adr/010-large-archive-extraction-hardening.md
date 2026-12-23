# ADR-010: Large Archive Extraction Hardening (200 GB-class ZIPs)

- **Status:** Accepted
- **Date:** 2026-06-11
- **Deciders:** @rot1024

## Context

End-to-end testing with PLATEAU CityGML archives (0.1 GiB → 250.8 GiB
hamamatsu-shi) against production exposed a chain of defects that each capped
the maximum practical archive size. The pipeline of ADR-001/ADR-008 was sound
for archives that finish within minutes, but everything beyond ~5 minutes of
wall-clock work hit a different failure.

Observed failures, in the order they were found:

1. **Presigned uploads always 404ed at complete** (demo mode). The session
   middleware mints a fresh session ID for any X-Session-Id it didn't issue,
   but the CLI never adopted the server-issued ID, so create and complete ran
   under two different sessions and the ownership check failed.
2. **Extraction silently died at 5 minutes.** The extractor container receives
   no inbound requests after start, so `@cloudflare/containers`' activity
   timeout (`sleepAfter = "5m"`) stopped a healthy container mid-extraction.
   Jobs sat in `running` forever; no log ever reached R2.
3. **Extraction throughput was <1 MiB/s.** `zip.File.Open` reads through the
   `io.ReaderAt`, and flate consumes it in ~4 KiB chunks — with `R2ReaderAt`
   every chunk became one HTTPS Range request. A 100 MB zip took ~25 minutes;
   a 200 GB zip would effectively never finish.
4. **One-hour expiries killed every long-running flow**: presigned URLs and
   the KV upload session (`min(ASSET_TTL, 1h)`), the anonymous session itself
   (1 h KV TTL), and the demo asset TTL (cleanup could delete an asset whose
   extraction was still running; the container aborts at its next existence
   check).
5. **Multi-GB entries failed with `unexpected EOF` and were silently
   skipped.** An entry's ranged GET stays open for as long as the
   decompress+reupload pipeline runs; R2 occasionally drops those long-lived
   connections. Failed entries were recorded once in the R2 log and the job
   still reported a clean `completed`.
6. **Gzip-stored files were served as binary garbage** to clients whose
   `Accept-Encoding` didn't surface in the Worker: the pass-through branch set
   `Content-Encoding: gzip` but left `encodeBody` at `"automatic"`, so the
   runtime treated the body as plain data and the edge stripped the header.

## Decision

### Container lifetime: renew while the process is alive

`ArchiveExtractorContainer.onActivityExpired` now probes the Go process's
`/health` endpoint instead of stopping unconditionally. Alive → renew the
activity timeout; gone (the process exits by itself when extraction completes
or fails) → stop. A 24 h hard ceiling (matching the cleanup cron's stuck-job
threshold) prevents a wedged process from being renewed forever.

Alternatives considered: a very long `sleepAfter` (keeps idle containers
billed for hours), or routing container→Worker status updates through the DO
to count as activity (checkpoint gaps between huge entries can still exceed
any fixed window).

### ZIP entries: one ranged GET per entry, local decompression

The Central Directory already provides each entry's data offset and compressed
size, so `ZipExtractor.ExtractEntry` fetches the whole compressed span with a
single ranged GET and decompresses locally (store/deflate). Exotic methods or
missing offsets fall back to `zip.File.Open`. This trades the per-entry CRC32
check for the manifest MD5 the worker already computes. Throughput went from
<1 MiB/s to ~50 MiB/s of extracted output on `standard-2`.

### Per-entry retries + partial-failure reporting

`extractAndUpload` retries each entry up to 3 times with backoff. Entries that
still fail are attached to the final `completed` status update as an error
summary (`N of M entries failed; first: …`) so partial failures are visible on
the job instead of only in the R2 log.

### Expiry windows scale with intent

- **Upload sessions / presigned URLs**: expiry scales with declared size
  (size ÷ 2 MiB/s, clamped to 1–24 h). R2 allows up to 7 days.
- **Anonymous sessions**: own 7-day TTL, decoupled from `ASSET_TTL_SECONDS` —
  sessions are identity, not content.
- **Demo assets under extraction**: each container status update pushes
  `expiresAt` forward (`max(current, now + TTL)`); completion restarts the
  window so the extracted asset is usable for a full TTL.
- **Cleanup cron**: skips assets whose extraction job is `pending`/`running`;
  a genuinely hung job is failed by the stuck-job path first, after which
  cleanup proceeds.

### Serving pre-compressed bodies

The gzip pass-through response sets `encodeBody: "manual"` so the runtime
passes the already-gzipped body through (and transcodes for clients that don't
accept gzip).

### CLI

- Adopts the server-issued `X-Session-Id` from every API response (required
  for any multi-request flow in demo mode).
- Files >1 GiB upload via multipart streamed from disk (`fs.read` per part)
  instead of `readFileSync`, which capped at Node's ~2 GiB buffer limit and
  held the whole file in memory.

## Results (production, serve.reearth.land)

| Archive | Zip size | Extracted | Outcome |
|---|---|---|---|
| koga-shi 2024 | 0.10 GiB | 570 files / ~1 GB | completed |
| fukushima-shi 2025 | 1.0 GiB | — | completed (pre-perf-fix image, slow) |
| tokushima-shi 2023 | 5.8 GiB | — | completed (pre-perf-fix image, slow) |
| higashiizu-cho 2023 | 12.9 GiB | 379 files / 159.2 GB | completed in ~57 min (3 DEM entries lost to EOF — motivated the retry fix) |
| izunokuni-shi 2023 | 20.5 GiB | 595 files | completed |
| hamamatsu-shi 2023 | **250.8 GiB** | — | end-to-end test of this ADR's changes |

## Consequences

- Long extractions keep their container alive indefinitely while making
  progress; the 24 h ceiling plus the stuck-job cron bound the worst case.
- Per-entry CRC32 verification is no longer performed on the fast path;
  integrity relies on the manifest MD5 and R2 upload checksums.
- Anonymous sessions persist 7 days, so demo-mode users keep access to their
  assets/jobs across long uploads (and across CLI invocations).
- A `completed` job may carry an `error` field describing partially failed
  entries; clients should surface it.

## Follow-up (2026-06-12): capacity-overflow handling

Concurrency testing planning exposed how jobs behave when all extractor
container slots (`max_instances = 20`, account ceiling ~25 at `standard-4`)
are busy:

- `CloudflareContainerLauncher` ignored `startExtraction`'s return value, so
  a capacity-exhausted start looked like success and the message was acked.
- The queue consumer retried launch failures immediately; `max_retries = 3`
  was exhausted within seconds and the message dead-lettered.
- `listRetriable` picked up `pending` jobs unconditionally, so the cron
  re-enqueued a capacity-waiting job every tick, burning one of its 5
  job-retries each pass (~50 minutes to permanent failure).

Fixes: the launcher now throws on a non-`started` result; the queue consumer
retries with exponential backoff (60s → 20min cap, `max_retries = 20`,
covering ~5h of full-capacity wait) and touches the job's `updated_at` on
each failed attempt; `listRetriable` gates `pending` behind the same stuck
threshold as `running`, so the cron only takes over after the queue stops
touching the job (DLQ). Layering: queue handles capacity waits without
spending job retries; the cron's `MAX_RETRIES` budget only meters actual
container deaths.

## Follow-up (2026-12-24): extraction caps

One archive must not expand into unbounded storage writes, CPU or object
count. The extractor admits each entry against these limits while it lists the
archive, before it extracts any file:

| Limit | Container variable | Default |
|---|---|---|
| Entries, directories included | `MAX_ARCHIVE_ENTRIES` | 1,000,000 |
| Bytes the entries may write | `MAX_EXTRACTED_BYTES` | 4 TiB |
| Bytes written per archive byte | `MAX_COMPRESSION_RATIO` | 100 |

The byte cap for an archive of size `s` is
`min(MAX_EXTRACTED_BYTES, max(1 GiB, MAX_COMPRESSION_RATIO * s))`. The 1 GiB
floor lets a small archive of compressible data extract. The extractor targets
500,000 entries.

The largest ratio measured in production is higashiizu-cho's: 159.2 GB from
12.9 GiB. That is 12.3x with the units as recorded, and 11.5x if GB is decimal.
It is the only archive above with an exact extracted size, and that run lost 3
entries, so the true ratio is slightly higher. The 4 TiB cap leaves the largest
archive less room than the ratio cap does. hamamatsu-shi (250.8 GiB, extracted
size not recorded) comes to about 3 TiB at 12.3x and would be refused above
16.3x.

The defaults belong to the container image. The Cloudflare launcher passes a
fixed list of variables to the container and does not forward these three, so
setting them on the Worker has no effect. An invalid or non-positive value is
a configuration error.

What counts:

- An entry counts for the larger of its uncompressed and compressed sizes,
  because a transmuxed entry is written at its compressed size (ADR-011). Two
  entries that point at the same data count twice.
- A directory, and a zip entry superseded by a later entry with the same path,
  counts toward the entry cap only. Listing it costs work, but nothing is
  written for it.
- A size that does not fit in a signed 64-bit integer is refused.
- A tar.gz stream is also capped as a whole, at the byte cap plus 4 KiB for
  each entry the entry cap allows. Tar headers and extended attributes are not
  part of any entry's size, so the sum of sizes does not bound them. This cap
  applies on every pass over the archive.

A zip's entry count is checked from its central directory, before any entry is
read. Every other violation aborts listing at the entry that causes it. No
entry list is kept, and the job reports `failed` with a message that names the
variable, for example `archive exceeds extraction limits: more than 1000000
entries (MAX_ARCHIVE_ENTRIES)`. A cron retry stops at the same cap. When the
retries run out, the job's error becomes `Max retries (5) exceeded; last
reported error: ` followed by that message. A later run may have ended without
reporting an error, so the message can describe an earlier run.

Extracting a tar or tar.gz reads the archive's headers again, so each pass
admits every entry against a new budget. An archive that changed after it was
listed is refused at the entry that passes a cap. Files already written before
that entry stay.

Listed sizes also bind the extraction of zip entries. An entry that is decoded
before upload fails when it holds more data than its declared size, including
data in an entry declared as 0 bytes. A transmuxed entry must decode to its
declared size modulo 2^32, because writers without zip64 store the size of an
entry over 4 GiB that way. Its CRC-32 must match too. What transmuxed entries
decode to beyond their declared sizes comes out of one allowance for the whole
run, which starts at the archive's byte cap. Once it is used up, such entries
fail with an error that names the variable. An entry that fails one of these
checks is retried, recorded in the job's error, and leaves no object. The job
still completes with its other entries.

The manifest lists a wrapped entry at its declared size, not its real one.

An archive listed before this change keeps its entry list. If it is a zip, only
the entry size checks above apply to it. If it is a tar or tar.gz, the caps
apply too, because extraction reads its headers again.

A checkpoint keeps the first 100 entry errors and a total count. The path and
the message of each error are cut to 1 KiB. The cut removes the middle, because
a message names the path first and the reason last, and leaves a mark with the
number of bytes removed. The size of a checkpoint therefore depends on neither
the number of failures nor the length of the paths. The job's error reports the
total and the first entry error, so it is bounded too.

The log that is stored next to the archive keeps its first and last 1 MiB, with
a line between them that gives the number of bytes dropped. Lines about single
entries cut long paths and messages in the same way. The container's standard
error still receives every line.

When the upload of a compressed entry fails, the extractor stops compressing it
and waits for the last read of the entry to end before it moves on.

Not bounded by these caps:

- `zip.NewReader` parses the whole central directory before the entry cap
  applies. Its memory grows with the directory's size, which only the archive
  size bounds.
- A failing entry is read up to three times, and a failed job is retried, so
  the work for one archive can be several times the byte cap. Each run also has
  its own allowance for bytes beyond the declared sizes.
- The entry cap and the byte cap apply to each run on its own. When an archive
  changes between two runs of a job, the later run gets the full caps again, and
  files that an earlier run wrote stay.
- Bytes that a failed attempt decoded beyond an entry's declared size are not
  given back to the run's allowance. An archive that relies on wrapped sizes and
  meets repeated storage failures can use up the allowance and lose entries.
- Refusing a zip for its entry count still costs the ranged reads of its whole
  central directory.
- The caps are per archive. The total across a user's archives is a quota
  matter (ADR-004).
