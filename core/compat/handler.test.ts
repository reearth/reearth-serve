import { withDetail } from "../errors.testing";
import { describe, expect, test, vi } from "vitest";
import { PROJECT_ID, siteFixture, USER } from "../../adapters/memory/site-fixture";
import { MemoryCompatStore } from "../../adapters/memory/compat";
import type { Role } from "../../shared/api";
import { parseBucketName, parseObjectKey, type BucketName, type CompatBucket } from "./model";
import type { Deps } from "../types";
import { parseS3Settings } from "./s3/settings";

class DeletesAfterRead extends MemoryCompatStore {
  armed = false;
  override async findBucket(name: BucketName): Promise<CompatBucket | null> {
    const found = await super.findBucket(name);
    if (this.armed && found) {
      this.armed = false;
      await this.deleteBucket(found.projectId, name, 1);
    }
    return found;
  }
}

async function compatApp(role: Role, compat = new MemoryCompatStore(), apis: Partial<Pick<Deps, "compatApiHost" | "compatS3">> = {}) {
  const f = await siteFixture({ role, deps: { compat, compatApiHost: "storage.example.test", ...apis } });
  const call = (method: string, path: string, body?: unknown) =>
    f.app.request(`/api/v1/projects/${PROJECT_ID}${path}`, {
      method,
      headers: { ...f.auth, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { ...f, compat, call };
}

describe("S3 access keys", () => {
  const compatS3 = parseS3Settings("s3.example.test", {
    region: "eu-test-1", secretKeys: JSON.stringify({ active: "a", keys: { a: btoa("x".repeat(32)) } }),
  })!;
  type Issued = { accessKeyId: string; secretAccessKey: string };

  test("one is issued with its secret once, then listed and revoked beside the key files, and logged without the secret", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { call, compat } = await compatApp("admin", new MemoryCompatStore(), { compatS3: { ...compatS3, deletesPerRequest: 1000 } });
    await call("POST", "/compat/buckets", { name: "media" });
    const res = await call("POST", "/compat/credentials", { bucket: "media", role: "viewer", protocol: "s3", label: "backup" });
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const issued = await res.json() as Issued;
    expect(issued).toEqual({
      accessKeyId: expect.any(String), secretAccessKey: expect.any(String),
      endpoint: expect.stringMatching(/:\/\/s3\.example\.test$/), region: "eu-test-1", bucket: "media",
    });
    expect((await call("POST", "/compat/credentials", { bucket: "media", role: "editor" })).status).toBe(201);

    const listed = await (await call("GET", "/compat/credentials")).text();
    expect(listed).not.toContain(issued.secretAccessKey);
    const { credentials } = JSON.parse(listed) as { credentials: { id: string; protocol: string; clientEmail: string | null }[] };
    expect(credentials.map((c) => c.protocol).sort()).toEqual(["gcs", "s3"]);
    expect(credentials.find((c) => c.protocol === "s3")).toMatchObject({ id: issued.accessKeyId, clientEmail: null, label: "backup", role: "viewer", revokedAt: null });

    expect((await call("DELETE", `/compat/credentials/${issued.accessKeyId}`)).status).toBe(204);
    expect((await compat.accessKeys.list(PROJECT_ID))[0].revokedAt).toEqual(expect.any(Number));
    expect((await call("DELETE", "/compat/credentials/SERVEAAAAAAAAAAAAAAA")).status).toBe(404);

    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.join("\n")).not.toContain(issued.secretAccessKey);
    const events = lines.filter((l) => l.includes("compat_credential_")).map((l) => JSON.parse(l) as { event: string; id: string; protocol: string });
    expect(events.map((e) => [e.event, e.protocol])).toEqual([
      ["compat_credential_issued", "s3"], ["compat_credential_issued", "gcs"], ["compat_credential_revoked", "s3"],
    ]);
    expect(events[0]).toMatchObject({ id: issued.accessKeyId, projectId: PROJECT_ID, bucket: "media", role: "viewer" });
    const [{ createdBy }] = await compat.accessKeys.list(PROJECT_ID);
    expect(createdBy).toBeTruthy();
    expect(lines.map((l) => (JSON.parse(l) as { event: string }).event)).toContain("compat_bucket_default_access");
    expect(lines.join("\n")).not.toContain(createdBy);
    log.mockRestore();
  });

  test("one is refused where the S3 API is off, for an unknown protocol and to an editor", async () => {
    const off = await compatApp("admin");
    await off.call("POST", "/compat/buckets", { name: "media" });
    const body = { bucket: "media", role: "viewer", protocol: "s3" };
    const unavailable = await off.call("POST", "/compat/credentials", body);
    expect(unavailable.status).toBe(501);
    expect(await unavailable.json()).toEqual(withDetail("The S3 API is not configured", unavailable.status, "storage_api_unavailable"));
    expect((await off.call("POST", "/compat/credentials", { ...body, protocol: "azure" })).status).toBe(400);

    const editor = await compatApp("editor", off.compat, { compatS3: { ...compatS3, deletesPerRequest: 1000 } });
    expect((await editor.call("POST", "/compat/credentials", body)).status).toBe(403);
    expect(await off.compat.accessKeys.list(PROJECT_ID)).toEqual([]);
  });
});

describe("compat management routes", () => {
  test("a credential needs a project in a workspace", async () => {
    const { call, projects } = await compatApp("admin");
    await projects.save({ id: PROJECT_ID, name: "P", ownerId: USER, createdAt: 0, updatedAt: 0 });
    const res = await call("POST", "/compat/credentials", { bucket: "media", role: "viewer" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(withDetail("Credentials need a project in a workspace", 400, "project_without_workspace"));
  });

  test("a credential accepts only viewer and editor roles", async () => {
    const { call } = await compatApp("admin");
    await call("POST", "/compat/buckets", { name: "media" });
    const res = await call("POST", "/compat/credentials", { bucket: "media", role: "admin", protocol: "s3" });
    expect(res.status).toBe(400);
    const detail = "role must be viewer or editor";
    expect(await res.json()).toMatchObject({ code: "invalid_request", detail, errors: [{ field: "role", code: "invalid_value", detail }] });
  });

  test("a Google key file needs the storage API", async () => {
    const { call } = await compatApp("admin", new MemoryCompatStore(), { compatApiHost: undefined });
    expect((await call("POST", "/compat/buckets", { name: "media" })).status).toBe(201);
    const res = await call("POST", "/compat/credentials", { bucket: "media", role: "viewer" });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual(withDetail("Storage compatibility API is not configured", res.status, "storage_api_unavailable"));
  });

  test("a bucket name must be free", async () => {
    const { call } = await compatApp("admin");
    await call("POST", "/compat/buckets", { name: "media" });
    const res = await call("POST", "/compat/buckets", { name: "media" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(withDetail("Bucket name is taken", 409, "name_taken"));
  });

  test("a bucket with a key cannot be deleted", async () => {
    const { call, compat } = await compatApp("admin");
    await call("POST", "/compat/buckets", { name: "media" });
    await compat.claim(parseBucketName("media")!, parseObjectKey("file")!, "object", 1, 0);
    const res = await call("DELETE", "/compat/buckets/media");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(withDetail("Bucket is not empty", 409, "bucket_not_empty"));
  });

  test.each(["storage", "upload", "download", "batch"])("a new bucket named %s, an API path prefix, is refused", async (name) => {
    const { call, compat } = await compatApp("admin");
    const res = await call("POST", "/compat/buckets", { name });
    expect(res.status).toBe(400);
    const detail = "Invalid bucket name";
    expect(await res.json()).toMatchObject({ code: "invalid_request", detail, errors: [{ field: "name", code: "invalid_value", detail }] });
    expect(compat.buckets.size).toBe(0);
  });

  test("a bucket deleted while its credential is issued answers 404 and leaves no credential for a recreated bucket", async () => {
    const compat = new DeletesAfterRead();
    const { call } = await compatApp("admin", compat);
    expect((await call("POST", "/compat/buckets", { name: "media" })).status).toBe(201);

    compat.armed = true;
    const issued = await call("POST", "/compat/credentials", { bucket: "media", role: "editor" });

    expect(issued.status).toBe(404);
    expect(compat.credentials.size).toBe(0);
    expect((await call("POST", "/compat/buckets", { name: "media" })).status).toBe(201);
    expect(await compat.listCredentials(PROJECT_ID)).toEqual([]);
  });

  test("deleting a project removes its buckets and credentials, so the name can be created again", async () => {
    const { call, compat, metadata } = await compatApp("owner");
    metadata.assets.clear();
    await call("POST", "/compat/buckets", { name: "media" });
    expect((await call("POST", "/compat/credentials", { bucket: "media", role: "editor" })).status).toBe(201);

    expect((await call("DELETE", "")).status).toBe(204);

    expect(compat.buckets.size).toBe(0);
    expect(compat.credentials.size).toBe(0);
    expect(await compat.insertBucket({ name: "media" as BucketName, projectId: "p2", mount: null, createdAt: 1, defaultObjectAccess: "restricted", upstream: null })).toBe(true);
  });

  test("an empty label is stored as no label", async () => {
    const { call } = await compatApp("admin");
    await call("POST", "/compat/buckets", { name: "media" });
    await call("POST", "/compat/credentials", { bucket: "media", role: "viewer", label: "" });
    const { credentials } = await (await call("GET", "/compat/credentials")).json() as { credentials: { label: unknown }[] };
    expect(credentials.map((c) => c.label)).toEqual([null]);
  });

  test("a mount prefix starting with '/' is refused", async () => {
    const { call } = await compatApp("admin");
    for (const prefix of ["/", "/assets/"]) {
      expect((await call("POST", "/compat/buckets", { name: "media", mount: { prefix, depth: 1, strip: "none" } })).status).toBe(400);
    }
    expect((await call("POST", "/compat/buckets", { name: "media", mount: { prefix: "assets/", depth: 1, strip: "none" } })).status).toBe(201);
  });

  test("a project's 21st bucket is refused with 409, also of two asked for at once", async () => {
    const { call } = await compatApp("admin");
    for (let i = 0; i < 19; i++) expect((await call("POST", "/compat/buckets", { name: `media-${i}` })).status).toBe(201);
    const last = await Promise.all(["media-a", "media-b"].map((name) => call("POST", "/compat/buckets", { name })));
    expect(last.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(await last.find((res) => res.status === 409)!.json()).toEqual(withDetail("Project has reached its limit of 20 buckets", 409, "limit_reached"));
  });

  test("a bucket defaults new objects to restricted unless it is created or changed to public, and shows its default", async () => {
    const { call } = await compatApp("admin");
    const created = await call("POST", "/compat/buckets", { name: "media" });
    expect((await created.json() as { bucket: unknown }).bucket).toMatchObject({ name: "media", defaultObjectAccess: "restricted" });
    const pub = await call("POST", "/compat/buckets", { name: "site", defaultObjectAccess: "public" });
    expect(pub.status).toBe(201);
    expect((await pub.json() as { bucket: unknown }).bucket).toMatchObject({ name: "site", defaultObjectAccess: "public" });

    const changed = await call("PATCH", "/compat/buckets/media", { defaultObjectAccess: "public" });
    expect(changed.status).toBe(200);
    expect((await changed.json() as { bucket: unknown }).bucket).toMatchObject({ name: "media", defaultObjectAccess: "public" });
    const { buckets } = await (await call("GET", "/compat/buckets")).json() as { buckets: unknown[] };
    expect(buckets).toEqual([
      expect.objectContaining({ name: "media", defaultObjectAccess: "public" }),
      expect.objectContaining({ name: "site", defaultObjectAccess: "public" }),
    ]);
    expect((await call("PATCH", "/compat/buckets/media", { defaultObjectAccess: "restricted" })).status).toBe(200);
  });

  test.each([["everyone"], ["password"], [null]])("a default of %j is refused", async (value) => {
    const { call, compat } = await compatApp("admin");
    expect((await call("POST", "/compat/buckets", { name: "media", defaultObjectAccess: value })).status).toBe(400);
    expect(compat.buckets.size).toBe(0);
    await call("POST", "/compat/buckets", { name: "media" });
    expect((await call("PATCH", "/compat/buckets/media", { defaultObjectAccess: value })).status).toBe(400);
  });

  test("only a project admin may change a bucket's default", async () => {
    const compat = new MemoryCompatStore();
    const admin = await compatApp("admin", compat);
    await admin.call("POST", "/compat/buckets", { name: "media" });
    const editor = await compatApp("editor", compat);
    expect((await editor.call("PATCH", "/compat/buckets/media", { defaultObjectAccess: "public" })).status).toBe(403);
    expect((await editor.call("POST", "/compat/buckets", { name: "site", defaultObjectAccess: "public" })).status).toBe(403);
    expect((await admin.call("GET", "/compat/buckets")).status).toBe(200);
    expect((await (await admin.call("GET", "/compat/buckets")).json() as { buckets: unknown[] }).buckets)
      .toEqual([expect.objectContaining({ name: "media", defaultObjectAccess: "restricted" })]);
  });

  test("changing the default of an unknown bucket is 404", async () => {
    const { call } = await compatApp("admin");
    expect((await call("PATCH", "/compat/buckets/missing", { defaultObjectAccess: "public" })).status).toBe(404);
  });
});
