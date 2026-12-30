import { jobSchema, type JobResponse } from "../../shared/api";
import type { Job, JobType } from "./model";
import { MAX_RESTARTS, MAX_RETRIES, willRetry } from "./retry-budget";

const limits = [`Max retries (${MAX_RETRIES}) exceeded`, `Stopped after ${MAX_RESTARTS} restarts`];

const damaged = "Archive is damaged or invalid";
const sevenZipLimit = "Archive exceeds a limit for 7z";
const archiveReasons: [RegExp, string][] = [
  [/^failed to read 7z header: archive is not supported: 7z encryption$/, "Archive is encrypted"],
  [/^failed to read 7z header: 7z archive is cut short, or is one volume of several$/, "Archive is incomplete or split across volumes"],
  [/^failed to read 7z header: archive exceeds extraction limits: (7z header of \d+ bytes|a 7z folder has \d+ coders), more than \d+$/, sevenZipLimit],
  [/^failed to read 7z header: archive exceeds extraction limits: a file name is longer than \d+ characters$/, sevenZipLimit],
  [/^failed to read 7z header: (not a 7z archive|(?:start |decoded )?header checksum mismatch|invalid 7z header: )/, damaged],
  [/^failed to read zip central directory: zip: not a valid zip file$/, damaged],
  [/^failed to create gzip reader: gzip: invalid header$/, damaged],
  [/^failed to read tar header at index \d+: (archive\/tar: invalid tar header|xz: |flate: corrupt input before offset )/, damaged],
  [/^failed to read tar header at index \d+: bzip2 data invalid: (bad magic value|invalid compression level$|(?:block|file) checksum mismatch)/, damaged],
  [/^failed to read tar header at index \d+: (gzip: invalid (?:header|checksum)|invalid input: magic number mismatch|CRC check failed|frame size (?:exceeded|does not match size on stream))$/, damaged],
  [/^failed to read (7z header|tar header at index \d+): archive is not supported: /, "Archive is not supported"],
];

// A stopped run can quote an entry name after its own reason.
function archiveReason(line: string): string {
  if (line.startsWith("phase B (extract): retry limit reached: ")) return "Stopped for now after repeated errors";
  if (line.startsWith("phase B (extract): the storage refuses uploads: ")) return "Stopped for now because the storage refused files";
  if (line.startsWith("phase C (finalize): no file could be extracted; ")) return "No file could be extracted";

  const cause = /^(?:phase A \(list entries\): (?:failed to list entries: )?|phase B \(extract\): )(.+)$/.exec(line)?.[1];
  if (!cause) return "Archive extraction failed";
  for (const [pattern, reason] of archiveReasons) if (pattern.test(cause)) return reason;

  const limit = /^(?:failed to read (?:7z header|tar header at index \d+): )?archive exceeds extraction limits: (.+)$/.exec(cause)?.[1];
  if (!limit) return "Archive extraction failed";
  if (/^more than \d+ (entries|coders in one 7z) \(MAX_ARCHIVE_ENTRIES\)$/.test(limit)) return "Archive exceeds MAX_ARCHIVE_ENTRIES";
  if (/^the archive needs more than \d+ bytes of decoder memory \(MAX_DECODER_MEMORY_BYTES\)$/.test(limit)) return "Archive exceeds MAX_DECODER_MEMORY_BYTES";
  if (/^entry \d+ declares more than \d+ bytes \(MAX_EXTRACTED_BYTES\)$/.test(limit)) return "Archive exceeds MAX_EXTRACTED_BYTES";
  const cap = /^(?:entries expand to more than \d+ bytes, the cap for a \d+-byte archive|(?:tar stream decompresses to|7z filters read) more than \d+ bytes) \((MAX_EXTRACTED_BYTES|MAX_COMPRESSION_RATIO)\)$/.exec(limit);
  return cap ? `Archive exceeds ${cap[1]}` : "Archive extraction failed";
}

function reason({ status, type, error: storedError }: Job): string | undefined {
  const error = typeof storedError === "string" ? storedError : undefined;
  if (status === "completed" && type === "archive-extraction") return /^\d{1,19} of \d{1,19} entries failed to extract/.exec(error ?? "")?.[0];
  if (status !== "failed") return;
  if (type !== "archive-extraction" && type !== "integrity-verification" && type !== "integrity-backfill") return "Job failed";
  if (!error) return;
  for (const limit of limits) if (error.startsWith(limit)) return limit;
  if (error === "nothing left to run: the asset or version is gone, or already settled") return "Nothing left to run";
  if (type === "archive-extraction") {
    if (error === "upload rejected: SHA-256 mismatch") return "SHA-256 mismatch";
    return archiveReason(error.split(/[\r\n\u2028\u2029]/, 1)[0]);
  }
  if (error === "asset no longer exists") return "Asset no longer exists";
  if (error === "version no longer exists") return "Version no longer exists";
  if (type === "integrity-backfill") {
    return error === "the stored object is missing; no hash recorded" ? "Stored object is missing" : "Integrity backfill failed";
  }
  return /^SHA-256 mismatch: declared [a-fA-F0-9]{64}, stored bytes hash to [a-fA-F0-9]{64}$/.test(error)
    ? "SHA-256 mismatch" : "Integrity verification failed";
}

/** `restarted`: the types of jobs that this server starts again by itself. */
export function toJobResponse(job: Job, restarted: ReadonlySet<JobType>): JobResponse {
  const ended = job.status === "failed" || job.status === "completed";
  const run = job.lastRun;
  const fields = {
    ...job,
    failureClass: job.status === "failed" ? job.failureClass : undefined,
    willRetry: job.status === "failed" ? willRetry(job, restarted) : undefined,
    error: reason(job),
    completedAt: ended ? job.completedAt : undefined,
    lastRun: run && {
      startedAt: run.startedAt * 1000,
      ...(ended && run.endedAt != null && { endedAt: run.endedAt }),
    },
  };
  // Other releases can write new enum values. Select fields by name without decoding those values again.
  const visible = Object.entries(fields).filter(([key, value]) =>
    Object.hasOwn(jobSchema.shape, key) && value != null && value !== "");
  return Object.fromEntries(visible) as JobResponse;
}
