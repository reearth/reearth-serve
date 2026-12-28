import { afterEach, expect, test, vi } from "vitest";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import { buildNodeRuntime } from "../node/deps";
import worker from "./index";

const { deps } = buildNodeRuntime({ BASE_URL: "https://api.example.test", SIGNING_SECRET: "x".repeat(32) });
const SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const ISSUER = "https://issuer.example.test/";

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

test("a Worker answers a delete before the files are gone, and stays until they are", async () => {
  const left: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => void left.push(work), passThroughOnException() {} } as unknown as ExecutionContext;
  const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject("u1").setExpirationTime("1h").sign(SECRET);
  const call = (method: string, path: string, body?: string, headers = {}) => worker.fetch(
    new Request(`https://api.example.test/api/v1/assets${path}`, { method, body, headers: { Authorization: `Bearer ${token}`, "X-Project-Id": "p", ...headers } }) as unknown as Parameters<typeof worker.fetch>[0],
    { BASE_URL: "https://api.example.test" } as unknown as Env, ctx);
  await deps.projects.save({ id: "p", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u1" });
  const uploaded = await call("POST", "", "hello", { "Content-Type": "text/plain", "Content-Length": "5", "X-Filename": "f.txt" });
  const { asset } = await uploaded.json() as { asset: { id: string } };
  left.length = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const list = deps.storage.list.bind(deps.storage);
  vi.spyOn(deps.storage, "list").mockImplementation(async (...args) => { await held; return list(...args); });

  expect((await call("DELETE", `/${asset.id}`)).status).toBe(204);
  expect((await list(`assets/${asset.id}/`)).keys).toHaveLength(1);
  release();
  await Promise.all(left);
  expect((await list(`assets/${asset.id}/`)).keys).toEqual([]);
});
