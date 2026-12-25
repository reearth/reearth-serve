import { expect, test, vi } from "vitest";
import { RunGrantCodec } from "../../core/container/grant";
import { CloudflareContainerLauncher } from "./container";

// The real base class imports `cloudflare:workers`, which only exists inside workerd.
vi.mock("@cloudflare/containers", () => ({ Container: class {} }));

const day = 24 * 60 * 60 * 1000;
const SECRET = "shared-secret-of-32-characters-or-more";
const codec = new RunGrantCodec(SECRET);

function launcher(internalApiSecret = SECRET) {
  const startExtraction = vi.fn(async (_env: Record<string, string>) => "started");
  const namespace = { idFromName: (name: string) => name, get: () => ({ startExtraction }) };
  const containers = new CloudflareContainerLauncher({
    archiveExtractor: namespace as unknown as DurableObjectNamespace,
    thumbnailGenerator: null,
    baseUrl: "https://serve.example.test",
    objectStore: { endpoint: "https://store.example.test", accessKeyId: "key", secretAccessKey: "secret", bucket: "bucket" },
    internalApiSecret,
  });
  return { containers, startExtraction };
}

test("an extraction gets a grant for its own job instead of the shared secret", async () => {
  const { containers, startExtraction } = launcher();
  const archiveKey = "assets/a1/v/v1/data.zip";
  await containers.launchArchiveExtractor({ jobId: "j1", assetId: "a1", versionId: "v1", archiveKey, archiveFilename: "data.zip", archiveFormat: "zip" });

  const [env] = startExtraction.mock.calls[0];
  expect(Object.values(env)).not.toContain(SECRET);
  expect(await codec.verifyBearer(env.INTERNAL_API_SECRET, Date.now() + day)).toMatchObject({
    kind: "extract", jobId: "j1", assetId: "a1", versionId: "v1", sourceKey: archiveKey,
  });
  expect(await codec.verifyBearer(env.INTERNAL_API_SECRET, Date.now() + 1.1 * day)).toBeNull();
});

test("a hash verification gets a grant of its own kind", async () => {
  const { containers, startExtraction } = launcher();
  await containers.verifyIntegrity({ jobId: "j2", assetId: "a1", objectKey: "blobs/ab/cd" });

  const [env] = startExtraction.mock.calls[0];
  expect(Object.values(env)).not.toContain(SECRET);
  expect(await codec.verifyBearer(env.INTERNAL_API_SECRET, Date.now() + day)).toMatchObject({
    kind: "verify", jobId: "j2", assetId: "a1", sourceKey: "blobs/ab/cd",
  });
});

test("a secret that a container could guess signs nothing", async () => {
  const { containers, startExtraction } = launcher("x".repeat(31));
  const extraction = { jobId: "j1", assetId: "a1", archiveKey: "assets/a1/data.zip", archiveFilename: "data.zip", archiveFormat: "zip" as const };
  await expect(containers.launchArchiveExtractor(extraction)).rejects.toThrow("INTERNAL_API_SECRET with at least 32");
  await expect(containers.verifyIntegrity({ jobId: "j2", assetId: "a1", objectKey: "blobs/ab/cd" })).rejects.toThrow("INTERNAL_API_SECRET with at least 32");
  expect(startExtraction).not.toHaveBeenCalled();
});
