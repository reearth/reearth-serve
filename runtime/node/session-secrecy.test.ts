// The ID of an anonymous session is in the header of the answer that starts it
// and in no answer about what the session owns (ADR-002).
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { createApp } from "../../core/app";
import { buildNodeRuntime } from "./deps";

const BODY = "owned by the session that sent it";
const SHA256 = createHash("sha256").update(BODY).digest("hex");
const FILE = { "Content-Type": "text/plain", "Content-Length": String(BODY.length), "X-Filename": "f.txt", "X-Content-SHA256": SHA256 };
const DECLARED = { filename: "f.txt", contentType: "text/plain", size: BODY.length, contentEncoding: "identity", sha256: SHA256 };

type Document = {
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
  components: Record<string, Record<string, unknown>>;
};

/** The operations of the document whose success answer holds an asset or a version. */
function assetOperations({ paths, components }: Document): string[] {
  const holdsAsset = (node: unknown, seen = new Set<string>()): boolean =>
    [...JSON.stringify(node).matchAll(/"#\/components\/(\w+)\/([^"]+)"/g)].some(([ref, kind, name]) => {
      if (kind === "schemas" && (name === "Asset" || name === "AssetVersion")) return true;
      return !seen.has(ref) && holdsAsset(components[kind][name], seen.add(ref));
    });
  return Object.entries(paths).flatMap(([path, operations]) => Object.entries(operations)
    .filter(([, { responses }]) => Object.entries(responses).some(([status, response]) => status.startsWith("2") && holdsAsset(response)))
    .map(([method]) => `${method.toUpperCase()} ${path}`));
}

test("no answer with an asset or a version holds the ID of its session", async () => {
  const { deps } = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", BLOB_STORAGE_ENABLED: "true" });
  deps.presignedUrls = {
    generatePutUrl: async (key) => ({ url: `https://store.example/${key}`, headers: {} }),
    createMultipartUpload: async () => "mp-1",
    generateUploadPartUrl: async (key) => `https://store.example/${key}`,
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {},
  };
  const app = createApp(deps);
  const started = await app.request("/api/v1/assets", { method: "POST", body: BODY, headers: FILE });
  const session = started.headers.get("X-Session-Id")!;
  expect(session).toMatch(/^[0-9a-f]{16}$/);
  const startedText = await started.text();
  expect(startedText).not.toContain(session);
  const { asset } = JSON.parse(startedText) as { asset: { id: string } };
  expect(await deps.metadata.find(asset.id)).toMatchObject({ sessionId: session, blobKey: expect.stringContaining(session) });

  const asked = new Set<string>();
  /** Asks as the session and returns the body, which must not name the session, and neither may a header. */
  const ask = async <T>(operation: string, ids: Record<string, string> = {}, body?: object | string): Promise<T> => {
    asked.add(operation);
    const [method, path] = operation.split(" ");
    const res = await app.request(path.replace(/\{(\w+)\}/g, (_, name: string) => ids[name]), {
      method,
      body: typeof body === "object" ? JSON.stringify(body) : body,
      headers: { "X-Session-Id": session, ...(typeof body === "string" ? FILE : body && { "Content-Type": "application/json" }) },
    });
    const text = await res.text();
    expect(res.ok, `${operation}: ${res.status} ${text}`).toBe(true);
    expect(JSON.stringify([...res.headers]) + text, operation).not.toContain(session);
    return JSON.parse(text) as T;
  };
  const viaStore = async (create: string, ids?: Record<string, string>) => {
    const { uploadId, url } = await ask<{ uploadId: string; url: string }>(create, ids, DECLARED);
    await deps.storage.put(new URL(url).pathname.slice(1), new Blob([BODY]).stream(), "text/plain", BODY.length);
    for (const _ of ["complete", "repeat"]) await ask("POST /api/v1/assets/uploads/{id}/complete", { id: uploadId });
  };

  const { id } = asset;
  await ask("POST /api/v1/assets", {}, BODY);
  const { version } = await ask<{ version: { id: string } }>("POST /api/v1/assets/{id}", { id }, BODY);
  await viaStore("POST /api/v1/assets/uploads");
  await viaStore("POST /api/v1/assets/{id}/uploads", { id });
  await ask("PATCH /api/v1/assets/{id}", { id }, { description: "d" });
  await ask("PUT /api/v1/assets/{id}/active-version", { id }, { versionId: version.id });
  await ask("PATCH /api/v1/assets/{id}/versions/{versionId}", { id, versionId: version.id }, { userMeta: { a: 1 } });
  await ask("GET /api/v1/assets/{id}/versions/{versionId}", { id, versionId: version.id });
  await ask("GET /api/v1/assets/{id}/versions", { id });
  await ask("GET /api/v1/assets/{id}", { id });
  expect((await ask<{ assets: unknown[] }>("GET /api/v1/assets")).assets).toHaveLength(3);

  const operations = assetOperations(await (await app.request("/api/v1/doc")).json());
  expect(operations).toContain("GET /api/v1/assets");
  expect(operations.filter((operation) => !asked.has(operation))).toEqual([]);
});
