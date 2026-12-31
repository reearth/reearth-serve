// Storage usage of anonymous (demo-mode) assets through the real routes, cron
// and SQLite stores (ADR-004).
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { deleteAsset } from "../../core/asset/usecase";
import type { PresignedUrlGenerator } from "../../core/asset/repository";
import type { SqlClient } from "../../core/sql/port";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

// The runtime keeps its database client private; these tests make it fail.
const database = vi.hoisted((): { client?: SqlClient } => ({}));
vi.mock("../../adapters/memory/sqlite-node", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../adapters/memory/sqlite-node")>();
  return {
    ...original,
    createSqliteClient: (...args: Parameters<typeof original.createSqliteClient>) =>
      (database.client = original.createSqliteClient(...args)),
  };
});

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let sessionId: string;

const presignedUrls: PresignedUrlGenerator = {
  generatePutUrl: async () => ({ url: "http://storage.invalid/put", headers: {} }),
  createMultipartUpload: async () => "mpu",
  generateUploadPartUrl: async () => "http://storage.invalid/part",
  completeMultipartUpload: async () => {},
  abortMultipartUpload: async () => {},
};

beforeEach(() => {
  runtime = buildNodeRuntime({ SIGNING_SECRET: "x".repeat(32), ANONYMOUS_UPLOAD_ENABLED: "true", BLOB_STORAGE_ENABLED: "true" });
  runtime.deps.presignedUrls = presignedUrls;
  app = createApp(runtime.deps);
  sessionId = "";
});

afterEach(() => {
  vi.useRealTimers();
});

async function call(method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}): Promise<Response> {
  const res = await app.fetch(new Request(`http://localhost${path}`, {
    method,
    body,
    headers: { ...headers, ...(sessionId && { "X-Session-Id": sessionId }) },
  }));
  sessionId ||= res.headers.get("X-Session-Id") ?? "";
  return res;
}

async function upload(path: string, filename: string, size: number): Promise<Response> {
  const res = await call("POST", path, new Uint8Array(size).fill(97), {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(size),
    "X-Filename": filename,
  });
  expect(res.status).toBe(201);
  return res;
}

async function uploadAsset(size: number): Promise<string> {
  const res = await upload("/api/v1/assets", "a.bin", size);
  return ((await res.json()) as { asset: { id: string } }).asset.id;
}

async function uploadVersion(assetId: string, size: number): Promise<string> {
  const res = await upload(`/api/v1/assets/${assetId}`, "v.bin", size);
  return ((await res.json()) as { version: { id: string } }).version.id;
}

async function presignedUpload(size: number): Promise<string> {
  const created = await call("POST", "/api/v1/assets/uploads", JSON.stringify({
    filename: "p.bin", size, sha256: createHash("sha256").update(new Uint8Array(size)).digest("hex"),
  }), {
    "Content-Type": "application/json",
  });
  expect(created.status).toBe(201);
  const { uploadId } = (await created.json()) as { uploadId: string };
  await runtime.deps.storage.put(
    `assets/${uploadId}/p.bin`,
    new Blob([new Uint8Array(size)]).stream(),
    "application/octet-stream",
    size,
  );
  const completed = await call("POST", `/api/v1/assets/uploads/${uploadId}/complete`);
  expect(completed.status).toBe(201);
  return uploadId;
}

async function anonymousUsage() {
  const usage = await runtime.deps.storageUsage.get("anonymous");
  return usage && { totalSize: usage.totalSize, assetCount: usage.assetCount };
}

async function expireEverything(): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + (runtime.deps.ttlSeconds + 60) * 1000 });
  await handleScheduled(runtime.deps);
}

/** An asset of 40 bytes with a 5-byte version that has expired, beside a live one of 100. */
async function expiredBesideLive(): Promise<{ expired: string; live: string }> {
  const live = await uploadAsset(100);
  const expired = await uploadAsset(40);
  await uploadVersion(expired, 5);
  await runtime.deps.metadata.update(expired, { expiresAt: Date.now() - 1 });
  return { expired, live };
}

async function bindSiteName(hostname: string, assetId: string): Promise<void> {
  await runtime.deps.siteHosts.insert({
    hostname, assetId, projectId: "p1", kind: "custom", verifiedAt: 1, disabledAt: null, previews: false,
    releasedAt: null, createdAt: 0, createdBy: null, verificationToken: null, certificateStatus: null,
  });
}

describe("anonymous storage usage", () => {
  test("an anonymous upload counts under the anonymous scope", async () => {
    await uploadAsset(10);
    expect(await anonymousUsage()).toEqual({ totalSize: 10, assetCount: 1 });
  });

  test("a version uploaded onto an anonymous asset counts under the anonymous scope", async () => {
    const id = await uploadAsset(10);
    await uploadVersion(id, 7);
    expect(await anonymousUsage()).toEqual({ totalSize: 17, assetCount: 1 });
  });

  test("a completed anonymous presigned upload counts under the anonymous scope", async () => {
    await presignedUpload(25);
    expect(await anonymousUsage()).toEqual({ totalSize: 25, assetCount: 1 });
  });

  test("deleting a version and then the asset brings the scope back to zero", async () => {
    const id = await uploadAsset(10);
    const versionId = await uploadVersion(id, 7);

    expect((await call("DELETE", `/api/v1/assets/${id}/versions/${versionId}`)).status).toBe(204);
    expect(await anonymousUsage()).toEqual({ totalSize: 10, assetCount: 1 });

    expect((await call("DELETE", `/api/v1/assets/${id}`)).status).toBe(204);
    expect(await anonymousUsage()).toEqual({ totalSize: 0, assetCount: 0 });
  });

  test("expiry cleanup takes expired anonymous assets and their versions off the scope", async () => {
    await uploadAsset(10);
    const versioned = await uploadAsset(20);
    await uploadVersion(versioned, 5);
    await presignedUpload(25);
    expect(await anonymousUsage()).toEqual({ totalSize: 60, assetCount: 3 });

    await expireEverything();

    expect(await runtime.deps.metadata.find(versioned)).toBeNull();
    expect(await anonymousUsage()).toEqual({ totalSize: 0, assetCount: 0 });
  });

  test("expiry cleanup takes an expired project asset off its project and workspace scopes", async () => {
    await runtime.deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
    await runtime.deps.writes.createAsset({
      asset: {
        id: "0123456789abcdef", filename: "a.bin", contentType: "application/octet-stream",
        size: 40, createdAt: 0, expiresAt: Date.now() + 1000, projectId: "p1",
      },
      usageScopes: ["project:p1", "workspace:ws1"],
    });
    expect(await runtime.deps.storageUsage.get("project:p1")).toMatchObject({ totalSize: 40, assetCount: 1 });

    await expireEverything();

    for (const scope of ["project:p1", "workspace:ws1"]) {
      expect(await runtime.deps.storageUsage.get(scope)).toMatchObject({ totalSize: 0, assetCount: 0 });
    }
  });

  test("expiry releases the asset's site names, gives up their certificates and leaves no storage cleanup behind", async () => {
    const { expired } = await expiredBesideLive();
    const hostname = "maps.example.com";
    await bindSiteName(hostname, expired);

    await handleScheduled(runtime.deps);

    expect(await runtime.deps.siteHosts.find(hostname)).toMatchObject({
      assetId: null, releasedAt: expect.any(Number), certificateStatus: "released",
    });
    expect(await runtime.deps.pendingCleanup.list(10)).toEqual([]);
  });

  test.each([
    ["extended", () => Date.now() + 10 * 86_400_000],
    ["made permanent", () => 0],
  ])("an asset %s while expiry works on an earlier one is kept whole", async (_change, newExpiry) => {
    // One more than expiry deletes in one write. It starts with the oldest.
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) {
      ids.push(await uploadAsset(40));
      await runtime.deps.metadata.update(ids[i], { expiresAt: Date.now() - 1000 + i });
    }
    const [earlier, kept] = [ids[0], ids[20]];
    for (const id of [earlier, kept]) await bindSiteName(`${id}.example.com`, id);
    const { storage, metadata, siteHosts } = runtime.deps;
    const list = storage.list.bind(storage);
    let changed = false;
    vi.spyOn(storage, "list").mockImplementation(async (prefix, options) => {
      if (!changed) {
        changed = true;
        await metadata.update(kept, { expiresAt: newExpiry() });
      }
      return list(prefix, options);
    });

    await handleScheduled(runtime.deps);

    const remains = async (id: string) => {
      const siteName = await siteHosts.find(`${id}.example.com`);
      return {
        row: (await metadata.find(id)) !== null,
        files: (await list(`assets/${id}/`)).keys.length,
        siteNameOf: siteName?.assetId,
        certificate: siteName?.certificateStatus,
      };
    };
    expect({ earlier: await remains(earlier), kept: await remains(kept), usage: await anonymousUsage() }).toEqual({
      earlier: { row: false, files: 0, siteNameOf: null, certificate: "released" },
      kept: { row: true, files: 1, siteNameOf: kept, certificate: null },
      usage: { totalSize: 40, assetCount: 1 },
    });
  });

  test("an expiry whose row delete fails on two ticks takes the asset off the scope once", async () => {
    const { expired, live } = await expiredBesideLive();
    await database.client!.execute(
      "CREATE TRIGGER fail_asset_delete BEFORE DELETE ON assets BEGIN SELECT RAISE(ABORT, 'row delete failed'); END",
    );
    for (let tick = 0; tick < 2; tick++) {
      await expect(handleScheduled(runtime.deps)).rejects.toThrow("row delete failed");
      expect(await anonymousUsage()).toEqual({ totalSize: 145, assetCount: 2 });
    }

    await database.client!.execute("DROP TRIGGER fail_asset_delete");
    await handleScheduled(runtime.deps);

    expect(await runtime.deps.metadata.find(expired)).toBeNull();
    expect(await runtime.deps.metadata.find(live)).not.toBeNull();
    expect(await anonymousUsage()).toEqual({ totalSize: 100, assetCount: 1 });
  });

  test.each(["while expiry empties storage", "right after expiry's first batch"])(
    "a user delete landing %s takes the asset off the scope once",
    async (moment) => {
      const { expired } = await expiredBesideLive();
      const asset = (await runtime.deps.metadata.find(expired))!;
      const { storage, writes } = runtime.deps;
      let raced = false;
      const userDelete = async () => {
        if (raced) return;
        raced = true;
        await deleteAsset(writes, storage, asset, { usageScopes: ["anonymous"] });
      };
      if (moment === "while expiry empties storage") {
        const list = storage.list.bind(storage);
        vi.spyOn(storage, "list").mockImplementation(async (...args) => {
          await userDelete();
          return list(...args);
        });
      } else {
        const batch = database.client!.batch.bind(database.client!);
        vi.spyOn(database.client!, "batch").mockImplementation(async (statements) => {
          const results = await batch(statements);
          await userDelete();
          return results;
        });
      }

      await handleScheduled(runtime.deps);

      expect(raced).toBe(true);
      expect(await runtime.deps.metadata.find(expired)).toBeNull();
      expect(await anonymousUsage()).toEqual({ totalSize: 100, assetCount: 1 });
    },
  );
});
