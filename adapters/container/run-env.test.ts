import { expect, test } from "vitest";
import { RunGrantCodec } from "../../core/container/grant";
import type { ArchiveExtractorParams } from "../../core/container/port";
import { RunEnvironments, uploadsFor } from "./run-env";

const NOW = 1_800_000_000_000;
const grants = new RunGrantCodec("shared-secret");
const environments = new RunEnvironments({ grants, callbackUrl: "http://serve:8788", archiveIndex: false, now: () => NOW });
const params: ArchiveExtractorParams = {
  jobId: "j1", assetId: "a1", archiveKey: "assets/a1/v/v1/data.zip", archiveFilename: "data.zip", archiveFormat: "zip",
};
const gateway = {
  OBJECT_STORE_ENDPOINT: "http://serve:8788/internal/object-store",
  OBJECT_STORE_ACCESS_KEY_ID: expect.stringMatching(/^rg1\./),
  OBJECT_STORE_SECRET_ACCESS_KEY: expect.any(String),
  OBJECT_STORE_BUCKET: "files",
  OBJECT_STORE_REGION: "auto",
  OBJECT_STORE_PATH_STYLE: "true",
  AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
  AWS_RESPONSE_CHECKSUM_VALIDATION: "when_required",
};

test("an extraction gets its parameters and its grant, and nothing else", async () => {
  const env = await environments.extraction({ ...params, versionId: "v1" }, { memoryMiB: 1024 });
  expect(env).toEqual({
    ...gateway,
    JOB_ID: "j1",
    ASSET_ID: "a1",
    VERSION_ID: "v1",
    ARCHIVE_KEY: "assets/a1/v/v1/data.zip",
    ARCHIVE_FILENAME: "data.zip",
    ARCHIVE_FORMAT: "zip",
    WORKER_API_URL: "http://serve:8788",
    INTERNAL_API_SECRET: expect.stringMatching(/^rg1\./),
    MAX_CONCURRENCY: "48",
    GOMEMLIMIT: "819MiB",
  });
  expect(await grants.verifyBearer(env.INTERNAL_API_SECRET, NOW)).toMatchObject({ kind: "extract", jobId: "j1", versionId: "v1" });
});

test("an asset's own extraction has no VERSION_ID", async () => {
  expect(await environments.extraction(params, { memoryMiB: 1024 })).not.toHaveProperty("VERSION_ID");
});

test("an extraction is asked for an index only when the deployment reads archives in place", async () => {
  const indexing = new RunEnvironments({ grants, callbackUrl: "http://serve:8788", archiveIndex: true });
  expect(await indexing.extraction(params, { memoryMiB: 1024 })).toMatchObject({ ARCHIVE_INDEX: "true" });
});

test("a thumbnail run gets its request and a grant for its own source, and nothing else", async () => {
  const request = { assetId: "a1", sourceKey: "assets/a1/photo.png", contentType: "image/png" };
  const env = await environments.thumbnail(request);
  expect(env).toEqual({ ...gateway, THUMBNAIL_REQUEST: JSON.stringify(request) });
  expect(await grants.claimedBy(env.OBJECT_STORE_ACCESS_KEY_ID)).toMatchObject({
    claimed: { kind: "thumbnail", assetId: "a1", sourceKey: "assets/a1/photo.png" },
    secretAccessKey: env.OBJECT_STORE_SECRET_ACCESS_KEY,
  });
});

test.each([[256, 12], [512, 25], [1024, 48], [8192, 48]])("%i MiB of memory allows %i uploads at a time", (memoryMiB, uploads) => {
  expect(uploadsFor(memoryMiB)).toBe(uploads);
});
