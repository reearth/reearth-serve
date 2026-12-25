import { beforeAll, describe, expect, test } from "vitest";
import { SignJWT, importPKCS8 } from "jose";
import { fixture } from "../../../adapters/memory/fixture";
import { MemoryProjectStore } from "../../../adapters/memory/site-fixture";
import { issueCredential, type KeyFile } from "../credential";
import type { BucketName } from "../model";

const API_HOST = "storage.example.test";
const API = `https://${API_HOST}`;
const READ_ONLY = "https://www.googleapis.com/auth/devstorage.read_only";
const CLOUD_READ_ONLY = "https://www.googleapis.com/auth/cloud-platform.read-only";
const READ_WRITE = "https://www.googleapis.com/auth/devstorage.read_write";
const FULL_CONTROL = "https://www.googleapis.com/auth/devstorage.full_control";
const NO_STORAGE = "https://www.googleapis.com/auth/userinfo.email";

async function editorKey() {
  const projects = new MemoryProjectStore();
  await projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  const f = await fixture({ projects, compatApiHost: API_HOST, compatObjectsHost: "objects.example.test" });
  await f.compat.insertBucket({ name: "media" as BucketName, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  const { credential, keyFile } = await issueCredential({
    projectId: "p1", bucket: "media" as BucketName, role: "editor", label: null, createdBy: "u1", apiOrigin: API, now: Date.now(),
  });
  await f.compat.insertCredential(credential);
  return { f, keyFile };
}

type Setup = Awaited<ReturnType<typeof editorKey>>;

async function signed(keyFile: KeyFile, scope: string, aud?: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({ scope })
    .setProtectedHeader({ alg: "RS256", kid: keyFile.private_key_id, typ: "JWT" })
    .setIssuer(keyFile.client_email)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600);
  if (aud) jwt.setAudience(aud);
  return jwt.sign(await importPKCS8(keyFile.private_key, "RS256"));
}

function onApi({ f }: Setup, path: string, init: RequestInit = {}) {
  return f.app.request(`${API}${path}`, { ...init, headers: { Host: API_HOST, ...init.headers } });
}

async function exchange(s: Setup, scope: string) {
  return onApi(s, "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: await signed(s.keyFile, scope, s.keyFile.token_uri),
    }),
  });
}

async function exchanged(s: Setup, scope: string): Promise<string> {
  const res = await exchange(s, scope);
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

const bearers = {
  "an exchanged access token": (s: Setup, scope: string) => exchanged(s, scope),
  "a self-signed JWT": (s: Setup, scope: string) => signed(s.keyFile, scope),
};

function put(s: Setup, token: string, key: string) {
  return onApi(s, `/media/${key}`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain", "Content-Length": "4" }, body: "body",
  });
}

describe.each(Object.entries(bearers))("%s from an editor key", (_, bearerFor) => {
  let s: Setup;
  beforeAll(async () => {
    s = await editorKey();
  }, 60_000);

  test.each([READ_ONLY, CLOUD_READ_ONLY])("scoped %s cannot write", async (scope) => {
    expect((await put(s, await bearerFor(s, scope), "denied.txt")).status).toBe(403);
  });

  test.each([READ_WRITE, FULL_CONTROL, `${READ_ONLY} ${READ_WRITE}`])("scoped %s can write", async (scope) => {
    expect((await put(s, await bearerFor(s, scope), "allowed.txt")).status).toBe(200);
  });

  test("scoped read_only can read an object's ACL and not change it", async () => {
    expect((await put(s, await bearerFor(s, FULL_CONTROL), "acl.txt")).status).toBe(200);
    const acl = async (method: string, path: string, body?: Record<string, string>) => (await onApi(s, `/storage/v1/b/media/o/acl.txt/acl${path}`, {
      method, body: body && JSON.stringify(body), headers: { Authorization: `Bearer ${await bearerFor(s, READ_ONLY)}`, "Content-Type": "application/json" },
    })).status;
    const allUsers = { entity: "allUsers", role: "READER" };
    expect(await acl("PUT", "/allUsers", allUsers)).toBe(403);
    expect(await acl("POST", "", allUsers)).toBe(403);
    expect(await acl("DELETE", "/allUsers")).toBe(403);
    expect(await acl("GET", "")).toBe(200);
  });

  test("scoped read_only can still read", async () => {
    expect((await put(s, await bearerFor(s, FULL_CONTROL), "a.txt")).status).toBe(200);
    const res = await onApi(s, "/media/a.txt", { headers: { Authorization: `Bearer ${await bearerFor(s, READ_ONLY)}` } });
    expect(res.status).toBe(200);
  });
});

describe("a scope naming no storage scope", () => {
  let s: Setup;
  beforeAll(async () => {
    s = await editorKey();
  }, 60_000);

  test("is invalid_scope at the token endpoint", async () => {
    const res = await exchange(s, NO_STORAGE);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_scope" });
  });

  test("is unauthenticated as a self-signed bearer", async () => {
    const res = await onApi(s, "/media/a.txt", { headers: { Authorization: `Bearer ${await signed(s.keyFile, NO_STORAGE)}` } });
    expect(res.status).toBe(401);
  });
});

describe("a resumable upload begun with a write-scoped token", () => {
  let s: Setup;
  let write: string;
  let read: string;
  beforeAll(async () => {
    s = await editorKey();
    write = await exchanged(s, FULL_CONTROL);
    read = await exchanged(s, READ_ONLY);
  }, 60_000);

  const session = (id: string) => `/upload/storage/v1/b/media/o?uploadType=resumable&upload_id=${id}`;

  async function begun(name: string): Promise<string> {
    const res = await onApi(s, `/upload/storage/v1/b/media/o?uploadType=resumable&name=${name}`, {
      method: "POST", headers: { Authorization: `Bearer ${write}`, "Content-Type": "application/json" }, body: "{}",
    });
    expect(res.status).toBe(200);
    return new URL(res.headers.get("Location")!).searchParams.get("upload_id")!;
  }

  function chunk(token: string, id: string, range: string, body: string) {
    return onApi(s, session(id), {
      method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Range": range, "Content-Length": String(body.length) }, body,
    });
  }

  test("takes no chunk from a read-only token, and the writer's bytes are what get stored", async () => {
    const id = await begun("chunks.txt");
    expect((await chunk(read, id, "bytes 0-262143/*", "E".repeat(262144))).status).toBe(403);
    expect((await chunk(read, id, "bytes 0-3/4", "EVIL")).status).toBe(403);
    expect((await chunk(write, id, "bytes 0-3/4", "good")).status).toBe(200);
    const res = await onApi(s, "/media/chunks.txt", { headers: { Authorization: `Bearer ${read}` } });
    expect(await res.text()).toBe("good");
  });

  test("cannot be cancelled by a read-only token", async () => {
    const id = await begun("cancel.txt");
    expect((await onApi(s, session(id), { method: "DELETE", headers: { Authorization: `Bearer ${read}` } })).status).toBe(403);
    expect((await chunk(write, id, "bytes 0-3/4", "good")).status).toBe(200);
  });

  test("still reports its progress to a read-only token", async () => {
    const id = await begun("status.txt");
    expect((await chunk(write, id, "bytes 0-262143/*", "x".repeat(262144))).status).toBe(308);
    const res = await chunk(read, id, "bytes */*", "");
    expect(res.status).toBe(308);
    expect(res.headers.get("Range")).toBe("bytes=0-262143");
  });
});
