import type { ArchiveFormat, FailureClass, Job } from "../../shared/api";
import { openArchive, type ArchiveDeps } from "../archive";
import { servedOnArrival, type ArchiveSettings } from "../asset/archive-settings";
import { archiveSource, assetLayouts } from "../asset/layout";
import type { AssetMetadata, AssetVersion } from "../asset/model";

const FAILURE_CLASS = new Map<Job["type"], Map<string, FailureClass>>([
  ["archive-extraction", new Map<string, FailureClass>([
    ["zip", "slower-reads"],
    ["tar", "missing-feature"],
    ["tar.gz", "missing-feature"],
    ["tar.bz2", "missing-feature"],
    ["tar.xz", "missing-feature"],
    ["tar.zst", "missing-feature"],
    ["7z", "missing-feature"],
  ])],
]);

/**
 * Classes that follow from the job's type alone (ADR-018 §6).
 *
 * - Verification decides whether the upload is kept (ADR-017 §2). Only read
 *   errors are retried; a mismatch deletes the upload. Out of retries, the
 *   upload stays `pending` and servable.
 * - The backfill records a hash nobody waits for (ADR-017 P4). Out of retries,
 *   the row stays without one.
 *
 * Neither job reports to a row's `status`: that belongs to extraction.
 */
const INTEGRITY_CLASS: Partial<Record<Job["type"], FailureClass>> = {
  "integrity-verification": "rejected-version",
  "integrity-backfill": "slower-reads",
};

/** True for a job whose progress and failure show on the row's `status`. */
export function reportsStatus(job: Pick<Job, "type">): boolean {
  return INTEGRITY_CLASS[job.type] === undefined;
}

export function failureClassOf(type: Job["type"], archiveFormat: ArchiveFormat | undefined): FailureClass {
  return INTEGRITY_CLASS[type] ?? FAILURE_CLASS.get(type)?.get(archiveFormat ?? "") ?? "missing-feature";
}

export function classify(job: Job, mirror: { archiveFormat?: ArchiveFormat } | null): FailureClass | undefined {
  if (mirror) job.failureClass ??= failureClassOf(job.type, mirror.archiveFormat);
  return job.failureClass;
}

type FailureDeps = ArchiveDeps & { archiveSettings: ArchiveSettings };

/** The rows a job reports to: a version's job reports to the version, any other to the asset. */
export interface JobRows {
  asset: AssetMetadata | null;
  version: AssetVersion | null;
}

/**
 * Fail a job and put what that means on its row. An archive of a format served
 * on arrival stays `ready` only while its entries can be read from the
 * original: the format alone does not say so, since anything can be named .zip.
 */
export async function failMirror(deps: FailureDeps, job: Job, rows: JobRows, reason: string): Promise<void> {
  const mirror = job.versionId ? rows.version : rows.asset;
  // Looked at afresh each time, so one bad read of the original does not settle it.
  if (mirror) job.failureClass = failureClassOf(job.type, mirror.archiveFormat);
  if (mirror && servedOnArrival(mirror.archiveFormat, deps.archiveSettings)) {
    job.failureClass = (await opensInPlace(deps, rows)) ? "slower-reads" : "missing-feature";
  }
  if (mirror) mirror.status = job.failureClass === "slower-reads" ? "ready" : "failed";
  console.log(`job ${job.id} (asset ${job.assetId}) failed, failure class ${job.failureClass ?? "unknown"}: ${reason}`);
}

/** Only an original that was read and refused counts against it: a store that is down says nothing about the archive. */
async function opensInPlace(deps: ArchiveDeps, { asset, version }: JobRows): Promise<boolean> {
  if (!asset) return true;
  const source = archiveSource(assetLayouts(asset, version)[0]);
  if (!source) return false;
  try {
    return (await openArchive(deps, source)).ok;
  } catch (e) {
    console.warn(`archive: ${source.key} could not be checked after its extraction failed:`, e);
    return true;
  }
}

if (import.meta.vitest) {
  const { describe, expect, test } = import.meta.vitest;

  describe("failureClassOf", () => {
    test("a zip extraction only slows reads, the tar family loses a feature", () => {
      expect(failureClassOf("archive-extraction", "zip")).toBe("slower-reads");
      for (const format of ["tar", "tar.gz", "tar.bz2", "tar.xz", "tar.zst", "7z"] as const) {
        expect(failureClassOf("archive-extraction", format)).toBe("missing-feature");
      }
    });

    test.each([undefined, "ZIP", "rar", "zip ", "constructor", "toString", "__proto__"])(
      "an unknown format %j is treated as a missing feature",
      (format) => {
        expect(failureClassOf("archive-extraction", format as ArchiveFormat | undefined)).toBe("missing-feature");
      },
    );
  });
}
