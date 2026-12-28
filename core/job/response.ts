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
  if (error === "asset no longer exists" || error === "version no longer exists") return error;
  if (error.startsWith("nothing left to run:")) return "Nothing left to run";
  if (error.startsWith("the stored object is missing")) return "Stored object is missing";
  if (type === "integrity-verification") return "Integrity verification failed";
  if (type === "integrity-backfill") return "Integrity backfill failed";
  const [diagnostic] = error.split("\n", 1);
  if (diagnostic.includes("no file could be extracted")) return "no file could be extracted";
  if (diagnostic.includes("archive is not supported")) return "Archive is not supported";
  const cap = /\((MAX_ARCHIVE_ENTRIES|MAX_EXTRACTED_BYTES|MAX_COMPRESSION_RATIO|MAX_DECODER_MEMORY_BYTES)\)/.exec(diagnostic);
  return cap ? `Archive exceeds ${cap[1]}` : "Archive extraction failed";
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
  return jobSchema.parse(Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null && value !== "")));
}
