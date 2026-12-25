import { z } from "zod";
import { readCapped } from "../compat/gcs/multipart";

const MAX_BYTES = 64 * 1024;
const MAX_ERROR_LENGTH = 4096;

const count = z.int().nonnegative();
const reportSchema = z.object({
  status: z.enum(["running", "completed", "failed"]),
  totalFiles: count.optional(),
  fileCount: count.optional(),
  /** Files that a completed extraction could not store. */
  failedFiles: count.optional(),
  extractedSize: count.optional(),
  error: z.string().transform((text) => text.slice(0, MAX_ERROR_LENGTH)).optional(),
  /** The archive itself is refused, so the cron must not run it again. */
  permanent: z.boolean().optional(),
  sha256: z.string().optional(),
  /** The index of the archive, judged against its row by `recordIndexedArchive`. */
  container: z.unknown().optional(),
});

/** What a container says about its job. It reads untrusted files, so its word is not trusted either. */
export type StatusReport = z.infer<typeof reportSchema>;

/** Null when the body is too large or not a report. */
export async function readStatusReport(body: ReadableStream<Uint8Array> | null): Promise<StatusReport | null> {
  const bytes = await readCapped(body, MAX_BYTES);
  if (!bytes) return null;
  try {
    return reportSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes))).data ?? null;
  } catch {
    return null;
  }
}
