// A delete answers when its rows are gone, and the files go after the answer.
// Runs through the real routes and the SQLite stores.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SignJWT, type JWTVerifyGetKey } from "jose";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { AWS } from "../aws/platform";
import { GOOGLE_CLOUD } from "../gcp/platform";
import { buildNodeRuntime, type NodeRuntime } from "./deps";
import { PLAIN_NODE } from "./platform";

const SECRET = new TextEncoder().encode("a-test-secret-that-is-long-enough-32");
const ISSUER = "https://issuer.example.test/";

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let headers: Record<string, string>;
let id: string;
let second: string;
/** The work that a request left for after its answer. */
let left: Promise<void>[];

const call = (method: string, path: string, body?: string, more = {}) =>
  app.fetch(new Request(`http://localhost${path}`, { method, body, headers: { ...headers, ...more } }));
const upload = async (path: string) => {
  const res = await call("POST", path, "hello", { "Content-Type": "text/plain", "Content-Length": "5", "X-Filename": "f.txt" });
  expect(res.status).toBe(201);
  return await res.json() as { asset: { id: string }; version?: { id: string } };
};
const stored = async () => (await runtime.deps.storage.list(`assets/${id}/`)).keys;
const queued = async () => (await runtime.deps.pendingCleanup.list(10)).map(({ prefix }) => prefix);

/** The addresses that gave the asset, its versions and its files before the delete. */
const addresses = () => [
  `/api/v1/assets/${id}`, `/api/v1/assets/${id}/files`, `/api/v1/assets/${id}/versions`, `/api/v1/assets/${id}/versions/${second}`,
  `/files/${id}`, `/files/${id}/f.txt`, `/files/${second}`, `/files/${id}/_thumbs/xs.webp`,
];
const statuses = async () => Promise.all(addresses().map(async (path) => {
  const res = await call("GET", path);
  await res.arrayBuffer();
  return res.status;
}));

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  runtime = buildNodeRuntime({ BASE_URL: "https://localhost", SIGNING_SECRET: "x".repeat(32) });
  runtime.deps.auth = { issuer: ISSUER, jwks: (async () => SECRET) as unknown as JWTVerifyGetKey };
  const { afterAnswer } = runtime.deps;
  left = [];
  runtime.deps.afterAnswer = (work) => { left.push(work); afterAnswer?.(work); };
  app = createApp(runtime.deps);
  const token = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setIssuer(ISSUER).setSubject("u1").setExpirationTime("1h").sign(SECRET);
  headers = { Authorization: `Bearer ${token}` };
  await runtime.deps.projects.save({ id: "p", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u1" });
  headers["X-Project-Id"] = "p";
  id = (await upload("/api/v1/assets")).asset.id;
  second = (await upload(`/api/v1/assets/${id}`)).version!.id;
  await runtime.deps.storage.put(`assets/${id}/v/${second}/_thumbs/xs.webp`, new Blob(["webp"]).stream(), "image/webp", 4);
});
afterEach(() => vi.restoreAllMocks());

test("nothing of the asset can be read from the answer on, while the store still holds its files", async () => {
  expect(await statuses()).toEqual(Array(8).fill(200));
  const list = runtime.deps.storage.list.bind(runtime.deps.storage);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const listed = vi.spyOn(runtime.deps.storage, "list").mockImplementation(async (...args) => { await held; return list(...args); });

  expect((await call("DELETE", `/api/v1/assets/${id}`)).status).toBe(204);
  expect(listed).toHaveBeenCalledTimes(1);
  expect(await statuses()).toEqual(Array(8).fill(404));
  expect((await call("DELETE", `/api/v1/assets/${id}`)).status).toBe(404);
  expect(await queued()).toEqual([`assets/${id}/`]);
  expect((await list(`assets/${id}/`)).keys).not.toEqual([]);

  release();
  expect(left).toHaveLength(1);
  await Promise.all(left);
  expect([await stored(), await queued()]).toEqual([[], []]);
});

test("files that the store does not delete after the answer stay queued, and the next cleanup deletes them", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const failing = vi.spyOn(runtime.deps.storage, "deleteMany").mockRejectedValue(new Error("the store is out"));
  expect((await call("DELETE", `/api/v1/assets/${id}`)).status).toBe(204);
  await expect(Promise.all(left)).resolves.toBeDefined();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("left to cron"), expect.any(Error));
  expect(await queued()).toEqual([`assets/${id}/`]);

  failing.mockRestore();
  await handleScheduled(runtime.deps);
  expect([await stored(), await queued()]).toEqual([[], []]);
});

test("a server that gets no processor time between requests deletes the files before the answer", async () => {
  const env = { BASE_URL: "https://localhost", SIGNING_SECRET: "x".repeat(32) };
  const worksOn = [PLAIN_NODE, AWS, GOOGLE_CLOUD].map((platform) => buildNodeRuntime(env, undefined, { ...platform, storeCredentials: null }).deps.afterAnswer !== undefined);
  expect(worksOn).toEqual([true, true, false]);
  runtime.deps.afterAnswer = undefined;
  expect((await call("DELETE", `/api/v1/assets/${id}`)).status).toBe(204);
  expect([await stored(), await queued()]).toEqual([[], []]);
});
