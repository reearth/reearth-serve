import { jobSchema, type Job, type JobResponse } from "../../shared/api";
import { MAX_RESTARTS, MAX_RETRIES } from "./retry-budget";

const limits = [`Max retries (${MAX_RETRIES}) exceeded`, `Stopped after ${MAX_RESTARTS} restarts`];

// Reports can contain paths, store diagnostics and a log tail. Only fixed
// reasons and the counts of older partial extractions belong in the API.
function reason({ status, type, error }: Job): string | undefined {
  if (!error) return;
  if (status === "completed") return /^\d{1,19} of \d{1,19} entries failed to extract/.exec(error)?.[0];
  if (status !== "failed") return;
  for (const limit of limits) if (error.startsWith(limit)) return limit;
  if (error.startsWith("SHA-256 mismatch:") || error === "upload rejected: SHA-256 mismatch") return "SHA-256 mismatch";
  if (error === "asset no longer exists") return "Asset no longer exists";
  if (error === "version no longer exists") return "Version no longer exists";
  if (error.startsWith("nothing left to run:")) return "Nothing left to run";
  if (error.startsWith("the stored object is missing")) return "Stored object is missing";
  if (type === "integrity-verification") return "Integrity verification failed";
  if (type === "integrity-backfill") return "Integrity backfill failed";
  const [diagnostic] = error.split("\n", 1);
  if (diagnostic.includes("no file could be extracted")) return "No file could be extracted";
  const cause = diagnostic.replace(/^phase A \(list entries\): (?:failed to list entries: )?|^phase B \(extract\): /, "");
  if (cause === "failed to read 7z header: archive is not supported: 7z encryption") return "Archive is encrypted";
  if (cause === "failed to read 7z header: 7z archive is cut short, or is one volume of several") return "Archive is incomplete or split across volumes";
  if (damagedArchive(cause)) return "Archive is damaged or invalid";
  if (diagnostic.includes("archive is not supported")) return "Archive is not supported";
  const cap = /\((MAX_ARCHIVE_ENTRIES|MAX_EXTRACTED_BYTES|MAX_COMPRESSION_RATIO|MAX_DECODER_MEMORY_BYTES)\)/.exec(diagnostic);
  return cap ? `Archive exceeds ${cap[1]}` : "Archive extraction failed";
}

function damagedArchive(cause: string): boolean {
  if (cause === "failed to read zip central directory: zip: not a valid zip file") return true;
  if (/^failed to read 7z header: (?:not a 7z archive|(?:start |decoded )?header checksum mismatch|invalid 7z header: )/.test(cause)) return true;
  if (cause === "failed to create gzip reader: gzip: invalid header") return true;
  const tar = /^failed to read tar header at index \d+: (.*)$/.exec(cause)?.[1];
  if (!tar) return false;
  return tar.startsWith("archive/tar: invalid tar header") || tar.startsWith("xz: ") ||
    tar.startsWith("bzip2 data invalid: bad magic value") || /^bzip2 data invalid: (block|file) checksum mismatch$/.test(tar) ||
    tar.startsWith("flate: corrupt input before offset ") || tar === "gzip: invalid checksum" ||
    tar === "invalid input: magic number mismatch" || tar === "CRC check failed";
}

export function toJobResponse(job: Job): JobResponse {
  const ended = job.status === "failed" || job.status === "completed";
  const run = job.lastRun;
  const fields = {
    ...job,
    failureClass: job.status === "failed" ? job.failureClass : undefined,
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
