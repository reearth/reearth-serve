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
  await f.compat.insertBucket({ name: "media" as BucketName, projectId: "p1", mount: null, createdAt: 0 });
  const { credential, keyFile } = await issueCredential({
    projectId: "p1", bucket: "media" as BucketName, role: "editor", label: null, createdBy: "u1", apiOrigin: API, now: Date.now(),
  });
  await f.compat.insertCredential(credential);
  return { f, keyFile };
}

type Setup = Awaited<ReturnType<typeof editorKey>>;

async function signed(keyFile: KeyFile, scope: string, aud?: string): Promise<string> {
  const jwt = new SignJWT({ scope })
    .setProtectedHeader({ alg: "RS256", kid: keyFile.private_key_id, typ: "JWT" })
    .setIssuer(keyFile.client_email)
    .setIssuedAt()
    .setExpirationTime("1h");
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
