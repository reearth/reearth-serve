import { createHash } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import { buildNodeRuntime } from "../node/deps";
import worker from "./index";

const { deps } = buildNodeRuntime({ BASE_URL: "https://api.example.test", SIGNING_SECRET: "x".repeat(32) });
const SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const ISSUER = "https://issuer.example.test/";

deps.presignedUrls = { generatePutUrl: async (key: string) => ({ url: `https://store.example/${key}`, headers: {} }) } as unknown as typeof deps.presignedUrls;

vi.mock("../../adapters/cloudflare/cloudflare-deps", async (original) => ({
  ...(await original<object>()),
  buildDeps: () => ({ ...deps, afterAnswer: undefined, auth: { issuer: ISSUER, jwks: (async () => SECRET) as unknown as JWTVerifyGetKey } }),
}));
vi.mock("../../adapters/cloudflare/container", () => ({
  ArchiveExtractorContainer: class {}, ThumbnailContainer: class {}, CloudflareContainerLauncher: class {},
}));
// Loads wasm codecs that only the Workers bundler resolves.
vi.mock("../../core/thumbnail/handler", () => ({ handleThumbnailQueue: async () => {} }));
vi.mock("virtual:react-router/server-build", () => ({}));

afterEach(() => vi.restoreAllMocks());

test("a Worker answers a completion before the session is gone, and stays until it is", async () => {
  const left: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => void left.push(work), passThroughOnException() {} } as unknown as ExecutionContext;
  const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject("u1").setExpirationTime("1h").sign(SECRET);
  const call = (path: string, body?: string) => worker.fetch(
    new Request(`https://api.example.test/api/v1/assets${path}`, { method: "POST", body, headers: { Authorization: `Bearer ${token}`, "X-Project-Id": "p", ...(body && { "Content-Type": "application/json" }) } }) as unknown as Parameters<typeof worker.fetch>[0],
    { BASE_URL: "https://api.example.test" } as unknown as Env, ctx);
  await deps.projects.save({ id: "p", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u1" });

  let asset = "";
  for (const kind of ["asset", "version"]) {
    const started = await call(kind === "version" ? `/${asset}/uploads` : "/uploads", JSON.stringify({ filename: "f.txt", size: 5, contentType: "text/plain", sha256: createHash("sha256").update("hello").digest("hex") }));
    const { uploadId } = await started.json() as { uploadId: string };
    await deps.storage.put(kind === "version" ? `assets/${asset}/v/${uploadId}/f.txt` : `assets/${uploadId}/f.txt`, new Blob(["hello"]).stream(), "text/plain", 5);
    left.length = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const remove = deps.uploadSessions.delete.bind(deps.uploadSessions);
    const removal = vi.spyOn(deps.uploadSessions, "delete").mockImplementation(async (id) => {
      await held;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await remove(id);
    });

    expect((await call(`/uploads/${uploadId}/complete`)).status).toBe(201);
    expect(await deps.uploadSessions.find(uploadId)).not.toBeNull();
    release();
    await Promise.all(left);
    expect(await deps.uploadSessions.find(uploadId)).toBeNull();
    removal.mockRestore();
    asset = uploadId;
  }
});
