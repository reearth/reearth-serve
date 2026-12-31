// What allowed a write is read again after its bytes arrived, just before its row is written.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fixture } from "../../adapters/memory/fixture";
import { s3Fixture } from "../../adapters/memory/s3-fixture";
import { storeCredentials } from "../../adapters/memory/service-fixture";
import { MemoryProjectStore } from "../../adapters/memory/site-fixture";
import { buildNodeRuntime } from "../../runtime/node/deps";
import type { ServicePrincipal } from "../auth/types";
import { createHasher } from "./hash";
import { hashesOnceRead } from "./verified";
import { setAssetAccess } from "../asset/usecase/set-access";
import { BLOB_GRACE_MS } from "../blob/model";
import { sweepBlobs } from "../blob/usecase";
import { drainPendingCleanups, SubrequestBudget } from "../cleanup/usecase";
import type { Deps } from "../types";
import { objectLayer } from "./layer";
import type { BucketName, CredentialId, ObjectKey, PutMeta } from "./model";
import { multipartUploads } from "./multipart";
import { resumableUploads } from "./upload";

const BUCKET = "media" as BucketName;
const KEY = "a.txt" as ObjectKey;
const ID = "cred-a" as CredentialId;
const FORBIDDEN = { ok: false, error: { code: "forbidden" } };
const REVOKED = { ok: false, error: { code: "no_such_bucket" } };
const meta = (m: Partial<PutMeta> = {}): PutMeta => ({ contentType: "text/plain", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null, ...m });
const stream = (text: string) => new Blob([text]).stream();
const row = { name: BUCKET, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted" as const, upstream: null };

async function memoryDeps(): Promise<Deps> {
  const projects = new MemoryProjectStore();
  await projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  const f = await fixture({ projects });
  const queued = new Set<string>();
  f.deps.pendingCleanup = {
    add: async (prefix) => { queued.add(prefix); },
    list: async (limit) => [...queued].slice(0, limit).map((prefix) => ({ prefix, createdAt: 0 })),
    remove: async (prefixes) => { for (const prefix of prefixes) queued.delete(prefix); },
  };
  return f.deps as Deps;
}

async function sqlDeps(): Promise<Deps> {
  const { deps } = buildNodeRuntime({ SIGNING_SECRET: "x".repeat(32) });
  deps.recordAs = () => deps;
  await deps.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  return deps;
}

const principal = (id: string): ServicePrincipal =>
  ({ kind: "service", id: id as CredentialId, grant: { projectId: "p1", bucket: BUCKET, role: "editor" }, revokedAt: null });
const as = (deps: Deps, id: string) => objectLayer(deps, principal(id));

/** The memory stores keep no ledger of blobs, and drop the bytes of a failed write at once. */
async function setup(mk: () => Promise<Deps>) {
  const deps = await mk();
  const swept = mk === sqlDeps;
  await deps.compat.insertBucket(row);
  await storeCredentials(deps.compat, [ID]);
  const service = principal(ID);
  const layer = objectLayer(deps, service);
  const put = (text: string, m: Partial<PutMeta> = {}) => layer.put(BUCKET, KEY, meta(m), { stream: stream(text), size: text.length });
  const listed = async () => [...(await deps.storage.list("assets/")).keys, ...(await deps.storage.list("compat-staging/")).keys];
  const seeded = await listed();
  /** What is stored once the scheduled cleanups have run. */
  const files = async () => {
    await drainPendingCleanups(deps.storage, deps.pendingCleanup, new SubrequestBudget(500));
    if (swept) await sweepBlobs(deps, new SubrequestBudget(500), Date.now() + BLOB_GRACE_MS + 60_000);
    return (await listed()).filter((k) => !seeded.includes(k)).sort();
  };
  /** Runs `change` once, when the object's own bytes are stored and its row is not. */
  const onceStored = (change: () => Promise<unknown>) => {
    const original = deps.storage.put.bind(deps.storage);
    let done = false;
    vi.spyOn(deps.storage, "put").mockImplementation(async (...args) => {
      const out = await original(...args);
      if (!done && args[0].startsWith("assets/")) { done = true; await change(); }
      return out;
    });
    return () => done;
  };
  return {
    deps, layer, put, files, onceStored,
    revoke: () => deps.compat.revokeCredential("p1", ID, Date.now()),
    /** No route lowers a role; the stored row is what counts. */
    lower: async () => {
      const find = deps.compat.findCredential.bind(deps.compat);
      vi.spyOn(deps.compat, "findCredential").mockImplementation(async (id) => {
        const found = await find(id);
        return found && { ...found, role: "viewer" };
      });
    },
    uploads: resumableUploads(deps, service, layer),
    multi: multipartUploads(deps, service, layer),
  };
}

async function setRestricted(deps: Deps) {
  const bound = await deps.compat.findBinding(BUCKET, KEY) as { assetId: string };
  const asset = await deps.metadata.find(bound.assetId);
  const set = await setAssetAccess(deps.metadata, asset!, { access: "restricted" }, { signingSecret: undefined });
  if (!set.ok) throw new Error(set.detail);
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Each begins an upload of `text` to `KEY`, and returns its last request, which may be sent again. */
const WRITES: Record<string, (s: Setup, text: string) => Promise<() => Promise<unknown>>> = {
  "a plain upload": async (s, text) => () => s.put(text),
  "a resumable upload": async (s, text) => {
    const begun = await s.uploads.begin(BUCKET, KEY, meta());
    if (!begun.ok) throw new Error(begun.error.code);
    return () => s.uploads.append(begun.value, BUCKET, { start: 0, size: text.length, total: text.length }, stream(text), { crc32c: null, md5: null });
  },
  "a multipart upload": async (s, text) => {
    const made = await s.multi.create(BUCKET, KEY, meta());
    if (!made.ok) throw new Error(made.error.code);
    const up = { bucket: BUCKET, key: KEY, uploadId: made.value as string };
    const hasher = createHasher();
    hasher.update(new TextEncoder().encode(text));
    const part = await s.multi.putPart(up, 1, { stream: stream(text), size: text.length, hashes: hashesOnceRead(hasher), checksum: () => null });
    if (!part.ok) throw new Error(part.error.code);
    return () => s.multi.complete(up, {
      parts: [{ partNumber: 1, md5: createHash("md5").update(text).digest("hex"), checksum: null }],
      size: null, checksum: null, condition: async () => ({ ok: true, value: null }),
    });
  },
};

const CASES = Object.keys(WRITES).flatMap((write) => ([["memory", memoryDeps], ["sql", sqlDeps]] as const).map(([name, mk]) => [write, name, mk] as const));

afterEach(() => { vi.restoreAllMocks(); });

describe.each(CASES)("%s (%s)", (write, _, mk) => {
  test.each([["revoked", REVOKED], ["lowered to viewer", FORBIDDEN]] as const)("of a new object is refused when its credential was %s meanwhile, and leaves nothing", async (change, refusal) => {
    const s = await setup(mk);
    const changed = s.onceStored(change === "revoked" ? s.revoke : s.lower);
    const send = await WRITES[write](s, "secret");
    expect(await send()).toEqual(refusal);
    expect(changed()).toBe(true);
    expect(await s.deps.compat.findBinding(BUCKET, KEY)).toBeNull();
    expect(await s.files()).toEqual([]);
  });

  test("over an object is refused when its credential was revoked meanwhile, and the object stays", async () => {
    const s = await setup(mk);
    const first = await s.put("first");
    const before = await s.files();
    const changed = s.onceStored(s.revoke);
    const send = await WRITES[write](s, "second");
    expect(await send()).toEqual(REVOKED);
    expect(changed()).toBe(true);
    vi.restoreAllMocks();
    expect(await s.files()).toEqual(before);
    expect(await as(s.deps, "other").head(BUCKET, KEY)).toEqual(first);
  });

  test("of a new object is not public when its bucket stopped being public meanwhile, and a new try is restricted", async () => {
    const s = await setup(mk);
    await s.deps.compat.updateBucket("p1", BUCKET, { defaultObjectAccess: "public" });
    s.onceStored(() => s.deps.compat.updateBucket("p1", BUCKET, { defaultObjectAccess: "restricted" }));
    const send = await WRITES[write](s, "secret");
    expect(await send()).toEqual({ ok: false, error: { code: "busy" } });
    expect((await s.files()).filter((k) => k.startsWith("assets/"))).toEqual([]);
    expect(await send()).toMatchObject({ ok: true });
    expect(await s.layer.grant(BUCKET, KEY)).toMatchObject({ ok: true, value: { public: false } });
  });
});

describe.each([["memory", memoryDeps], ["sql", sqlDeps]] as const)("other changes (%s)", (_, mk) => {
  test("an overwrite that asked for the object's access is refused once that access is another", async () => {
    const s = await setup(mk);
    await s.put("first", { access: "public" });
    s.onceStored(() => setRestricted(s.deps));
    expect(await s.put("secret", { access: "public" })).toMatchObject({ ok: false });
    const head = await s.layer.head(BUCKET, KEY);
    expect(head).toMatchObject({ ok: true, value: { size: 5 } });
  });

  test("a metadata change whose credential was revoked while its body arrived changes nothing", async () => {
    const s = await setup(mk);
    await s.put("first");
    const edited = await s.layer.editMetadata(BUCKET, KEY, async () => {
      await s.revoke();
      return { ok: true, value: { edit: () => ({ ok: true, value: { mode: "merge", values: { k: "v" } } }) } };
    });
    expect(edited).toEqual(REVOKED);
    expect(await as(s.deps, "other").head(BUCKET, KEY)).toMatchObject({ ok: true, value: { userMeta: {} } });
  });
});

test("an S3 upload is refused when its access key was revoked while its bytes arrived", async () => {
  const f = await s3Fixture();
  const seeded = (await f.storage.list("assets/")).keys;
  const put = f.storage.put.bind(f.storage);
  vi.spyOn(f.storage, "put").mockImplementation(async (...args) => {
    const out = await put(...args);
    await f.revoke(f.key);
    return out;
  });
  const res = await f.send("PUT", "/media/a.txt", { body: "secret" });
  expect(res.status).toBe(404);
  expect(await f.compat.findBinding(BUCKET, KEY)).toBeNull();
  expect((await f.storage.list("assets/")).keys).toEqual(seeded);
});

test("an S3 batch delete is refused when its access key was revoked while its body arrived, and deletes nothing", async () => {
  const f = await s3Fixture();
  const other = await f.keyFor();
  for (const name of ["a.txt", "b.txt"]) expect((await f.send("PUT", `/media/${name}`, { body: "x" })).status).toBe(200);
  const body = "<Delete><Object><Key>a.txt</Key></Object><Object><Key>b.txt</Key></Object></Delete>";
  const res = await f.send("POST", "/media?delete", {
    body,
    change: (request) => new Request(request, {
      body: new ReadableStream({
        async pull(controller) {
          await f.revoke(f.key);
          controller.enqueue(new TextEncoder().encode(body));
          controller.close();
        },
      }, { highWaterMark: 0 }),
      duplex: "half",
    } as RequestInit),
  });
  expect(res.status).toBe(404);
  for (const name of ["a.txt", "b.txt"]) expect((await f.send("HEAD", `/media/${name}`, {}, other)).status).toBe(200);
});
