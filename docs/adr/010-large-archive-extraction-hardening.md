# ADR-010: Large Archive Extraction Hardening (200 GB-class ZIPs)

- **Status:** Accepted
- **Date:** 2026-06-11
- **Deciders:** @rot1024

## Amendment 2026-12-25: What later decisions changed

- The 24-hour ceiling on one container run is unchanged. It no longer matches the stuck threshold: Cloudflare sets `EXTRACTION_STUCK_THRESHOLD_SECONDS` to 1800, which the 2-minute status updates allow. The Node runtime keeps 24 hours.
- The CLI uploads a file over 100 MiB in parts, not over 1 GiB.
- An entry stored without recompression has its CRC-32 checked again ([ADR-011](./011-recompression-free-extraction.md)). An entry that is decompressed first does not.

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

### ZIP entries: one ranged GET for an entry's data, local decompression

The Central Directory gives each entry's compressed size and where its local
header starts. `ZipExtractor.ExtractEntry` reads that header (30 bytes) to find
where the data starts, then fetches the whole compressed span with a single
ranged GET and decompresses locally (store/deflate). Neither
listing nor an empty entry reads a local header. Exotic methods or a malformed local header fall back to
`zip.File.Open`; a failed read is an error, and the entry is tried again. This trades the per-entry CRC32
check for the manifest MD5 the worker already computes. Throughput went from
<1 MiB/s to ~50 MiB/s of extracted output on `standard-2`.

### Per-entry retries + partial-failure reporting

`extractAndUpload` retries each entry up to 3 times with backoff. Entries that
still fail are attached to the final `completed` status update as an error
summary (`N of M entries failed to extract; first: …`) so partial failures are
visible on the job instead of only in the R2 log. A client also gets their
number as `failedFiles`, which the extractor sends with the completion. A job
that completed before that was recorded has only the `error`. The asset has no such field: it is `ready`, with the number of files
that were stored.

When a run reaches the end of the archive and every file failed, the API
reports `No file could be extracted` for that run. The stored error includes
the first failure. The extractor resets the checkpoint. If retries remain,
the cron starts another run from the beginning. Even permanent entry failures
can lead to retries because the extractor does not classify entry errors
(follow-up 2026-12-24). An empty archive or one with only folders still completes.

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
- A `completed` job may carry an `error` and `failedFiles` for entries that
  failed; clients should surface them.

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
| Memory for the dictionaries of the decoders open at one time | `MAX_DECODER_MEMORY_BYTES` | 1.5 GiB |

The Go runtime is told to stay near 5 GiB (`GOMEMLIMIT` in the image), so that
garbage does not fill the 12 GiB of the instance. With the largest dictionary,
about 2.6 GiB are in use at once. Extracting such archives, with the index and
the repacked copy, peaked at 5.0 to 5.5 GiB with the limit, and at up to 7.8 GiB
without it. The limit is a soft one. Raise it along with
`MAX_DECODER_MEMORY_BYTES`.

The byte cap for an archive of size `s` is
`min(MAX_EXTRACTED_BYTES, max(1 GiB, MAX_COMPRESSION_RATIO * s))`. The 1 GiB
floor lets a small archive of compressible data extract. A zstd decoder counts
two windows. The other tables of an LZMA decoder are not counted: at most 6 MiB
for each of the at most eight coders of a 7z folder. The extractor targets
500,000 entries.

The largest ratio measured in production is higashiizu-cho's: 159.2 GB from
12.9 GiB. That is 12.3x with the units as recorded, and 11.5x if GB is decimal.
It is the only archive above with an exact extracted size, and that run lost 3
entries, so the true ratio is slightly higher. The 4 TiB cap leaves the largest
archive less room than the ratio cap does. hamamatsu-shi (250.8 GiB, extracted
size not recorded) comes to about 3 TiB at 12.3x and would be refused above
16.3x.

The defaults belong to the container image. The Cloudflare launcher passes a
fixed list of variables to the container and does not forward these four, so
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
entries (MAX_ARCHIVE_ENTRIES)`. The API returns `Archive exceeds MAX_ARCHIVE_ENTRIES`.
For the fixed limits on 7z header size, coders per folder and file name length,
the API returns `Archive exceeds a limit for 7z`. The status update also
carries `permanent: true`, because another run would stop at the same cap. The
cleanup cron does not run such a job again. A manual retry
(`POST /api/v1/jobs/:id/retry`) still does, with a full set of retries, for use
after a cap is raised. The failure class is unchanged (ADR-018 §6): a refused
zip stays `ready` and is served in place, unless its central directory is too
large to read in place (over 128 MiB). That zip is `failed`, and so is a refused
archive of another format, unless `SERVE_ALL_ARCHIVES_ON_ARRIVAL` is on and it
can be read in place.

When a job runs out of cron retries for another reason, its stored error becomes
`Max retries (5) exceeded; last reported error: ` followed by the last message
it reported. A later run may have ended without reporting an error, so the
message can describe an earlier run. The API returns only `Max retries (5) exceeded`.

Extracting a tar or tar.gz reads the archive's headers again, so each pass
admits every entry against a new budget. An archive that changed after it was
listed is refused at the entry that passes a cap. Files already written before
that entry stay. The refusal ends the run at once. It is not recorded as a
failed entry, and it does not count as a stop at the retry limit described in
the next follow-up.

Listed sizes also bind the extraction of zip entries. An entry that is decoded
before upload fails when it holds more data than its declared size, including
data in an entry declared as 0 bytes. A transmuxed entry must decode to its
declared size modulo 2^32, because writers without zip64 store the size of an
entry over 4 GiB that way. Its CRC-32 must match too. What transmuxed entries
decode to beyond their declared sizes comes out of one allowance for the whole
run, which starts at the archive's byte cap. Once it is used up, such entries
fail with an error that names the variable. An entry that fails one of these
checks leaves no object. It is retried like any other failed entry, within the
run's retry limit (next follow-up). If its attempts run out, it is recorded in
the job's error, and the job still completes with its other entries. If the
limit denies it a retry and stops the run, it is left for the next run.

The manifest lists a wrapped entry at its declared size, not its real one.

An archive listed before this change keeps its entry list if a checkpoint says
that the listing was finished. If it is a zip, only the entry size checks above
apply to it. If it is a tar or tar.gz, the caps apply too, because extraction
reads its headers again. An archive without such a checkpoint is listed again,
and every cap applies.

A checkpoint keeps the 100 entry errors with the lowest indexes and a total
count. The count covers failed entries up to the resume index only. The list can
hold later ones, which a resumed run drops because it extracts those entries
again. A checkpoint from an older version has no count, so the total is taken
from its list by the same rule.

The path and the message of each error are cut to 1 KiB. The cut removes the
middle, because a message names the path first and the reason last, and leaves a
mark with the number of bytes removed. The size of a checkpoint therefore depends on neither
the number of failures nor the length of the paths. The stored job error includes the
total and the first failed entry in archive order. The API returns only the counts.

The log that is stored next to the archive keeps its first and last 1 MiB, with
a line between them that gives the number of bytes dropped. Lines about single
entries cut long paths and messages in the same way. The container's standard
error still receives every line.

When the upload of a compressed entry fails, the extractor stops compressing it
and waits for the last read of the entry to end before it moves on.

A version without the error count, after a rollback, sees only the kept errors. If
a newer version then finishes the job, the reported total can be too low.

Not bounded by these caps:

- `zip.NewReader` parses the whole central directory before the entry cap
  applies. Its memory grows with the directory's size, which only the archive
  size bounds.
- A zip entry is read up to three times per run, and a job can take several runs,
  so the work for one archive can be several times the byte cap. The retry limit
  bounds the retries of entries that never succeed, not the bytes they read. Each
  run also has its own allowance for bytes beyond the declared sizes.
- The entry cap and the byte cap apply to each run on its own. When an archive
  changes between two runs of a job, the later run gets the full caps again, and
  files that an earlier run wrote stay.
- Bytes that a failed attempt decoded beyond an entry's declared size are not
  given back to the run's allowance. An archive that relies on wrapped sizes and
  meets repeated storage failures can use up the allowance. Entries that then run
  out of attempts are lost. An entry that is denied a retry starts the next run
  with a new allowance.
- Refusing a zip for its entry count still costs the ranged reads of its whole
  central directory.
- The caps are per archive. The total across a user's archives is a quota
  matter (ADR-004).

## Follow-up (2026-12-24): retry limit and checkpointed failures

The per-entry retries above had no limit for the run as a whole. Progress was
saved only after an entry was stored, so a run in which every entry failed
saved none and started again from the first entry after a restart.

- **One retry limit per run.** All workers share 10,000 retries. A zip entry
  still gets up to 3 attempts. A tar entry gets one attempt per run, as before,
  because its archive is read in a single pass. A delay also ends when the run is
  stopped.
- **A stored entry gives its retries back.** Only entries that never succeed use
  up the limit, so it does not have to grow with the archive. Ordinary dropped
  connections do not exhaust it.
- **At the limit the run stops.** Workers take no new entries and in-flight ones
  finish. An entry that was denied a retry is left for the next run. The run
  saves its checkpoint. The API returns `Stopped for now after repeated errors`.
  If the job has retries left, the cleanup cron resumes it with a new limit.
- **At most three stops per job.** The checkpoint counts them, and a checkpoint
  without the count has 0. The run after the third stop goes on without retries
  once its limit is used up and records each failure at once. An archive with
  many bad entries can still complete with an error summary. For a new job
  with no progress, the first three stops use three of its five retries.
  If the fourth run stores nothing, the API reports `No file could be extracted`.
  The cron starts a fifth run and, if that also stores nothing, a sixth.
  If all six runs store nothing, the cron closes the job and the API reports
  `Max retries (5) exceeded`.
- **Why 10,000.** Retries wait 2 or 4 seconds, so 10,000 of them add at most about
  14 minutes across 48 workers, and four runs at most about 56 minutes. This
  covers only these delays. The storage client also makes up to 3 attempts per
  request, waits up to 20 seconds between them, and gives up on a connection
  that stalls for 2 minutes.
- **Errors are not classified.** A truncated entry and a dropped connection
  look the same to the extractor, so the limit counts retries of any kind.
- **Failures are checkpointed.** Once the status interval (2 minutes) has
  passed, a failed or skipped entry triggers the same checkpoint, status update
  and asset check as a stored one, in the parallel and the sequential path. A
  resumed run continues after it. Failures never trigger a checkpoint by count,
  because each checkpoint writes the kept errors again.
- **Counts cover the resume index only.** The next run extracts stored entries
  above that index again, and retries the failed ones. The saved file count, size
  and error count therefore leave them out, and so does the reported progress. A status update carries counts only if the checkpoint that holds
  them was saved. The cron reads a higher count as progress, and a resumed run
  can no longer raise it without new files.
- **No checkpoint without its manifest chunk.** If the chunk cannot be written,
  only the status update goes out, and the next run starts from the last good
  checkpoint.
- **Tar archives.** A failed entry settles only after the archive has been read
  past it. If the archive's own connection drops, the run ends and the next run
  extracts that entry again.

### Outages of the object store

When the store refuses an upload although its data could be read in full and its
key is short enough for any store, the entry is not recorded as failed at once. It is
held back until another upload succeeds. After 20 refused uploads with none
stored in between, the run saves its checkpoint and stops, as it does at
the retry limit. It also stops when entries are still
held back at its end, as in a small archive. In both cases the API returns
`Stopped for now because the storage refused files`. If retries remain,
the next run resumes from the checkpoint and retries the files held back.
Such a stop counts as one of the three. After those, entries are recorded as
failed at once, so an archive whose uploads are refused for good still ends with
its count.

An entry that fails for another reason in the meantime is held back too, or the
checkpoint of a tar would move past the refused ones. At 1,000 entries all of
them are recorded as failed, and the count of refusals starts over.

The wait for the cron can outlast the outage. In a simulation with 30,000 entries, 48 workers and 50 ms per request, these files were
lost:

| Outage | Unlimited retries and no stop | With the stops |
|---|---|---|
| Uploads fail for 12 minutes | 5,473 | 0 |
| Uploads fail for 40 minutes | 18,248 | 4,608 |
| Whole store fails for 12 minutes | 5,616 | 0 |
| Whole store fails for 40 minutes | 18,720 | 0 |

If the whole store is down, or refuses every write, the stop cannot be saved
either. The run still ends with an error, and the next one repeats the entries
since the last good checkpoint.

These limits remain:

- Fewer than 20 refused uploads in a row are still lost when another upload
  succeeds after them. An archive with about 50 or more bad
  entries for each refused one reaches 1,000 before 20. It then stops only if
  its last uploads are refused.
- The three stops count for the whole job and are not reset by progress, so that
  the number of runs stays bounded. They cover an outage of uploads of about 30
  minutes. The run after them records failures without delay and can lose more
  files than unlimited retries would: one outage of uploads for 75 minutes cost
  about 57,000 files against 34,000, of 60,000. Several outages in one job use up the
  stops too, and so do about 20,000 entries that can never be extracted. Entries
  after them then get no retries.
- The count of lost files can be too high after a stop. A run may store some
  files past its checkpoint before it stops. If the store refuses them when a
  later run stores them again, they can count as lost, although they are there and in
  the manifest.
- If the store refuses every write for more than about 50 minutes, the cron can use
  up its retries. So it can if uploads fail that long from the first files on,
  before the reported count grows. The job then ends as failed, although some files
  may be stored. A manual retry continues from the last
  checkpoint, unless the asset has an expiry that passed in the meantime: a
  failed job does not extend it.
- A job shows `failed` after a stop. If retries remain, the cron starts it again
  from the checkpoint, usually within 10 minutes. An asset that cannot be served before its extraction
  shows `failed` for that time too. If the
  last files are refused for good, the job completes with their count only after
  the three stops, about 30 minutes later. In a zip, one such file anywhere is
  enough if the other uploads end within its retries, about 6 seconds.
- A slow entry near the start holds back the reported count, because the count
  covers only the entries before the first unfinished one.

## Follow-up (2026-12-25): a limit on restarts

Progress gives a job its five retries back, so that deployments and crashes do not end
a long extraction. A job whose runs always report progress and never complete was
therefore started over without end, and kept a container busy.

The cron now also counts the restarts of a job, and progress does not reset that count.
After 100 it closes the job as failed, with the error `Stopped after 100 restarts`. A
retry by hand, or a new extraction, starts from 0. By hand, one job can be started over
three times an hour, by `POST /api/v1/jobs/:id/retry` and `POST /api/v1/assets/:id/extract`
together. The hour begins with the first start. After three both answer `429` with
`Retry-After`. The first extraction of an
asset is not counted. The same limit holds for a job that checks or records a hash. 100
is far more than a long extraction needs: apart from its own three stops, only
deployments, crashes and capacity stop a run. The count is kept in the job row, with no migration.

The count is saved before the message is sent, so that no run starts without being
counted. If the server stops between the two, the job waits until it counts as stuck,
and is then sent again.

What the limit does not do:

- It counts restarts, not time. A container may live for 24 hours each time, so 100
  restarts can still take about 100 days.
- On Cloudflare, a run that reports nothing for 30 minutes is sent again and counted,
  although it may still work, and again after each further 30 minutes. It takes 100
  such silences, more than two days, to reach the limit in this way. If that run then
  completes, the job and the asset complete.
- Jobs from before the count start at 0. A release that does not know the count drops
  it when it writes the job, so after a rollback the count starts at 0 again.
