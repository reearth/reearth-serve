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
  saves its checkpoint and ends with an error that names the limit. The cleanup
  cron resumes it with a new limit.
- **At most three stops per job.** The checkpoint counts them, and a checkpoint
  without the count has 0. The run after the third stop goes on without retries
  once its limit is used up and records each failure at once. An archive with
  many bad entries therefore still completes with an error summary. Even if no
  file is stored, that is the fourth run, and the cron allows six.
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
  because each checkpoint holds the whole error list.
- **Counts cover the resume index only.** The next run extracts stored entries
  above that index again, so the saved and reported file count and size leave
  them out. A status update carries counts only if the checkpoint that holds
  them was saved. The cron reads a higher count as progress, and a resumed run
  can no longer raise it without new files.
- **No checkpoint without its manifest chunk.** If the chunk cannot be written,
  only the status update goes out, and the next run starts from the last good
  checkpoint.
- **Tar archives.** A failed entry settles only after the archive has been read
  past it. If the archive's own connection drops, the run ends and the next run
  extracts that entry again.

### Outages of the object store

An entry that fails all its attempts during an outage is recorded as failed. At
the limit the run stops, and the wait for the cron can outlast the outage. In a
simulation with 30,000 entries, 48 workers and 50 ms per request, these files were
lost:

| Outage | Unlimited retries | Stop at the limit |
|---|---|---|
| Uploads fail for 12 minutes | 5,472 | 4,992 |
| Uploads fail for 40 minutes | 18,247 | 10,033 |
| Whole store fails for 12 minutes | 5,616 | 0 |
| Whole store fails for 40 minutes | 18,720 | 0 |

If the whole store is down, the stop cannot be saved either. The run still ends
with an error, and the next one repeats the entries since the last good
checkpoint.

These limits remain:

- The three stops count for the whole job and are not reset by progress, so that
  the number of runs stays bounded. The run after them records failures without
  delay and can lose more files than unlimited retries would. One outage of
  uploads for 75 minutes cost 56,167 files against 34,272, of 60,000. Four
  outages of 12 minutes each cost 50,449 against 16,416, of 150,000. About 20,000
  entries that can never be extracted use up the stops as well, and entries after
  them then get no retries.
- If the whole store fails for more than about an hour, the cron can use up its
  retries. The job then ends as failed. A manual retry continues from the last
  checkpoint, unless the asset has an expiry that passed in the meantime: a
  failed job does not extend it.
- A job shows `failed` between a stop and the next run, up to about 10 minutes, and
  then `running` again.
- A slow entry near the start holds back the reported count, because the count
  covers only the entries before the first unfinished one.
