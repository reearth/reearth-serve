import { describe, expect, test, vi } from "vitest";
import { MemoryCompatStore } from "../../adapters/memory/compat";
import { PROJECT_ID, siteFixture } from "../../adapters/memory/site-fixture";
import type { Role } from "../../shared/api";
import type { BucketName } from "./model";
import { parseUpstreams } from "./upstream";
import { upstreamsOf } from "./upstream-client";

const profile = (projectId: string) => ({
  endpoint: "https://store.example.test", region: "auto", bucket: "old", accessKeyId: "AK", secretAccessKey: "upstream-secret", projectId,
});
const upstreams = () => upstreamsOf(parseUpstreams(JSON.stringify({ mine: profile(PROJECT_ID), theirs: profile("p2") }))!, async () => new Response(), 1);

async function admin(role: Role = "admin", compat = new MemoryCompatStore()) {
  const f = await siteFixture({ role, deps: { compat, compatUpstreams: upstreams() } });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await f.app.request(`/api/v1/projects/${PROJECT_ID}/compat/buckets${path}`, {
      method, headers: { ...f.auth, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { compat, call };
}

describe("a bucket's upstream", () => {
  test("is named at creation or later and cleared with null, and each change is logged", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { call } = await admin();
    expect(await call("POST", "", { name: "media", upstream: "mine" })).toMatchObject({ status: 201, body: { bucket: { upstream: "mine" } } });
    expect(await call("PATCH", "/media", { upstream: null })).toMatchObject({ status: 200, body: { bucket: { upstream: null } } });
    expect(await call("PATCH", "/media", { upstream: "mine" })).toMatchObject({ status: 200, body: { bucket: { upstream: "mine", defaultObjectAccess: "restricted" } } });
    expect(await call("PATCH", "/media", {})).toMatchObject({ status: 400 });
    expect(await call("PATCH", "/media", { defaultObjectAccess: "public" })).toMatchObject({ status: 200 });
    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("compat_bucket_upstream"));
    expect(lines.map((line) => JSON.parse(line) as object)).toEqual([[null, "mine"], ["mine", null], [null, "mine"]].map(([from, to]) => (
      { event: "compat_bucket_upstream", bucket: "media", projectId: PROJECT_ID, from, to }
    )));
    const access = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("compat_bucket_default_access"));
    expect(access.map((line) => Object.keys(JSON.parse(line) as object))).toEqual([["event", "bucket", "projectId", "from", "to"], ["event", "bucket", "projectId", "from", "to"]]);
    log.mockRestore();
  });

  test("of another project is refused as one that does not exist, and nothing says more", async () => {
    const { call, compat } = await admin();
    await call("POST", "", { name: "media" });
    const [theirs, none] = [await call("PATCH", "/media", { upstream: "theirs" }), await call("PATCH", "/media", { upstream: "none" })];
    expect(theirs).toMatchObject({ status: 400, body: { code: "unknown_upstream" } });
    expect(theirs).toEqual(none);
    for (const upstream of ["theirs", "none"]) expect(await call("POST", "", { name: "second", upstream })).toEqual(theirs);
    expect(compat.buckets.size).toBe(1);
    expect(JSON.stringify(await call("GET", ""))).not.toMatch(/upstream-secret|store\.example/);
  });

  test("is an admin's to set", async () => {
    const { compat, call } = await admin();
    await call("POST", "", { name: "media" });
    expect((await (await admin("editor", compat)).call("PATCH", "/media", { upstream: "mine" })).status).toBe(403);
  });
});

describe("queuing imports", () => {
  test("queues each key once and reports", async () => {
    const { call, compat } = await admin();
    await call("POST", "", { name: "media", upstream: "mine" });
    expect(await call("POST", "/media/imports", { keys: ["a", "b", "a"] })).toMatchObject({ status: 202, body: { counts: { queued: 2, done: 0 }, failures: [] } });
    const { attempt } = (await compat.imports.claim(Date.now(), Date.now() + 1, "n"))!;
    await compat.imports.settle(attempt, { state: "failed", error: "missing" }, 5);
    expect(await call("GET", "/media/imports")).toMatchObject({
      status: 200, body: { counts: { queued: 1, failed: 1 }, failures: [{ key: "a", error: "missing", attempts: 1 }] },
    });
    expect(await call("POST", "/media/imports", { keys: ["a"] })).toMatchObject({ status: 202, body: { counts: { queued: 2, failed: 0 } } });
  });

  test("names the keys field when an object key is invalid", async () => {
    const { call } = await admin();
    await call("POST", "", { name: "media", upstream: "mine" });
    const detail = "Invalid object key";
    expect(await call("POST", "/media/imports", { keys: ["a", "a\nb"] })).toMatchObject({
      status: 400, body: { code: "invalid_request", detail, errors: [{ field: "keys", code: "invalid_value", detail }] },
    });
  });

  test("refuses what it cannot queue", async () => {
    const { call, compat } = await admin();
    await call("POST", "", { name: "media" });
    expect(await call("POST", "/media/imports", { keys: ["a"] })).toMatchObject({
      status: 409, body: { code: "bucket_without_upstream" },
    });
    await call("PATCH", "/media", { upstream: "mine" });
    for (const keys of [[], [""], ["a\nb"], Array.from({ length: 1001 }, (_, i) => `k${i}`), "a"]) {
      expect((await call("POST", "/media/imports", { keys })).status).toBe(400);
    }
    expect((await call("POST", "/none/imports", { keys: ["a"] })).status).toBe(404);
    await compat.insertBucket({ name: "foreign" as BucketName, projectId: "p2", mount: null, createdAt: 0, defaultObjectAccess: "public", upstream: "theirs" });
    expect((await call("POST", "/foreign/imports", { keys: ["a"] })).status).toBe(404);
    expect((await call("GET", "/foreign/imports")).status).toBe(404);
    expect(compat.imports.rows.size).toBe(0);
    const editor = await admin("editor", compat);
    expect((await editor.call("POST", "/media/imports", { keys: ["a"] })).status).toBe(403);
    expect((await editor.call("GET", "/media/imports")).status).toBe(403);
  });
});
