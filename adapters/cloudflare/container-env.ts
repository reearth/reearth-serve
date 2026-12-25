import type { ArchiveExtractorParams, IntegrityVerifierParams } from "../../core/container/port";

export interface ObjectStoreCredentials {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

/**
 * Object store environment for the archive extractor (ADR-012 step 2). The
 * thumbnail container gets presigned URLs instead (ADR-009 §4).
 *
 * Lives outside container.ts so it can be unit-tested without the
 * `cloudflare:workers` runtime that `@cloudflare/containers` pulls in.
 */
export function objectStoreEnv(
  objectStore: ObjectStoreCredentials,
): Record<string, string> {
  return {
    OBJECT_STORE_ENDPOINT: objectStore.endpoint,
    OBJECT_STORE_ACCESS_KEY_ID: objectStore.accessKeyId,
    OBJECT_STORE_SECRET_ACCESS_KEY: objectStore.secretAccessKey,
    OBJECT_STORE_BUCKET: objectStore.bucket,
  };
}

/** The archive extractor's run parameters, addressed by job (ADR-005, amendment 2026-11-05). */
export function archiveExtractorEnv(params: ArchiveExtractorParams, options: { archiveIndex: boolean }): Record<string, string> {
  return {
    JOB_ID: params.jobId,
    ASSET_ID: params.assetId,
    ...(params.versionId && { VERSION_ID: params.versionId }),
    ARCHIVE_KEY: params.archiveKey,
    ARCHIVE_FILENAME: params.archiveFilename,
    ARCHIVE_FORMAT: params.archiveFormat,
    ...(options.archiveIndex && { ARCHIVE_INDEX: "true" }),
  };
}

/**
 * The archive-extractor image's verification mode (ADR-017 §2): `MODE=verify`
 * hashes `OBJECT_KEY` and reports to `JOB_ID`. See
 * container/archive-extractor/verify.go.
 */
export function integrityVerifierEnv(params: IntegrityVerifierParams): Record<string, string> {
  return {
    MODE: "verify",
    JOB_ID: params.jobId,
    ASSET_ID: params.assetId,
    OBJECT_KEY: params.objectKey,
  };
}

if (import.meta.vitest) {
  const { describe, expect, it } = import.meta.vitest;

  describe("archiveExtractorEnv", () => {
    const params: ArchiveExtractorParams = {
      jobId: "j1",
      assetId: "a1",
      archiveKey: "assets/a1/v/v1/data.zip",
      archiveFilename: "data.zip",
      archiveFormat: "zip",
    };

    it("addresses a version's run by its job and version", () => {
      expect(archiveExtractorEnv({ ...params, versionId: "v1" }, { archiveIndex: false })).toEqual({
        JOB_ID: "j1",
        ASSET_ID: "a1",
        VERSION_ID: "v1",
        ARCHIVE_KEY: "assets/a1/v/v1/data.zip",
        ARCHIVE_FILENAME: "data.zip",
        ARCHIVE_FORMAT: "zip",
      });
    });

    it("omits VERSION_ID for an asset's own job", () => {
      expect(archiveExtractorEnv(params, { archiveIndex: false })).not.toHaveProperty("VERSION_ID");
    });

    it("asks for an index only when the deployment reads archives in place", () => {
      expect(archiveExtractorEnv(params, { archiveIndex: true })).toMatchObject({ ARCHIVE_INDEX: "true" });
    });
  });

  describe("integrityVerifierEnv", () => {
    it("selects verify mode and names the object and the job to report to", () => {
      expect(integrityVerifierEnv({ jobId: "j9", assetId: "a1", objectKey: "assets/a1/big.zip" })).toEqual({
        MODE: "verify",
        JOB_ID: "j9",
        ASSET_ID: "a1",
        OBJECT_KEY: "assets/a1/big.zip",
      });
    });
  });

  describe("objectStoreEnv", () => {
    const credentials: ObjectStoreCredentials = {
      endpoint: "https://acct.r2.cloudflarestorage.com",
      accessKeyId: "key",
      secretAccessKey: "secret",
      bucket: "bucket",
    };

    it("emits the OBJECT_STORE_* names and nothing else", () => {
      expect(objectStoreEnv(credentials)).toEqual({
        OBJECT_STORE_ENDPOINT: credentials.endpoint,
        OBJECT_STORE_ACCESS_KEY_ID: credentials.accessKeyId,
        OBJECT_STORE_SECRET_ACCESS_KEY: credentials.secretAccessKey,
        OBJECT_STORE_BUCKET: credentials.bucket,
      });
    });
  });
}
