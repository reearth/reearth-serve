import { afterEach, describe, expect, test, vi } from "vitest";
import { fixture } from "../../adapters/memory/fixture";
import { storeCredentials } from "../../adapters/memory/service-fixture";
import { MemoryProjectStore } from "../../adapters/memory/site-fixture";
import { buildNodeRuntime } from "../../runtime/node/deps";
import { drainPendingCleanups, SubrequestBudget } from "../cleanup/usecase";
import { uploadVersion } from "../asset/usecase/upload-version";
import { HOLD_STALE_MS, objectLayer } from "./layer";
import { createHasher } from "./hash";
import { multipartUploads } from "./multipart";
import { resumableUploads, sweepUploads, UPLOAD_TTL_MS, type DeclaredHashes } from "./upload";
import { hashesOnceRead } from "./verified";
import type { BucketName, CredentialId, ObjectKey, PutMeta, UploadId } from "./model";
import type { Deps } from "../types";

const BUCKET = "media";
const NO_HASH: DeclaredHashes = { crc32c: null, md5: null };
const BUSY = { ok: false, error: { code: "busy" } };
const meta = (m: Partial<PutMeta> = {}): PutMeta => ({ contentType: "text/plain", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null, ...m });
const fill = (n: number, ch: string) => new TextEncoder().encode(ch.repeat(n));
const stream = (b: Uint8Array) => new Blob([new Uint8Array(b)]).stream();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { opened, open };
}

async function memoryDeps(): Promise<Deps> {
  const projects = new MemoryProjectStore();
  await projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" });
  const f = await fixture({ projects });
  await f.compat.insertBucket({ name: BUCKET as BucketName, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  await storeCredentials(f.compat, ["cred-a"]);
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
  await deps.compat.insertBucket({ name: BUCKET as BucketName, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted", upstream: null });
  await storeCredentials(deps.compat, ["cred-a"]);
  return deps;
}

const STORES = [["memory", memoryDeps], ["sql", sqlDeps]] as const;

function client(deps: Deps) {
  const clock = { now: 1_000_000 };
  const now = () => clock.now;
  const service = { kind: "service" as const, id: "cred-a" as CredentialId, grant: { projectId: "p1", bucket: BUCKET as BucketName, role: "editor" as const }, revokedAt: null };
  const layer = objectLayer(deps, service, now);
  return { layer, uploads: resumableUploads(deps, service, layer, now), multi: multipartUploads(deps, service, layer, now), clock };
}

type Client = ReturnType<typeof client>;

async function begin(c: Client, key: string): Promise<string> {
  const begun = await c.uploads.begin(BUCKET, key as ObjectKey, meta());
  if (!begun.ok) throw new Error(begun.error.code);
  return begun.value;
}

const put = (c: Client, key: string, ch: string, n = 3) => c.layer.put(BUCKET, key as ObjectKey, meta(), { stream: stream(fill(n, ch)), size: n });

async function live(c: Client, key: string) {
  const head = await c.layer.head(BUCKET, key as ObjectKey);
  if (!head.ok) throw new Error(head.error.code);
  return head.value;
}

const committed = (info: Awaited<ReturnType<typeof live>>) => ({ ok: true, value: { kind: "committed", info } });

async function content(deps: Deps, c: Client, key: string): Promise<string | null> {
  const { etag } = await live(c, key);
  const keys = (await deps.storage.list("assets/")).keys;
  const found = keys.find((k) => k.includes(`/v/${etag}/`)) ?? keys.find((k) => k.startsWith(`assets/${etag}/`) && !k.includes("/v/"));
  const got = found ? await deps.storage.get(found) : null;
  return got ? new TextDecoder().decode(await new Response(got.body).arrayBuffer()) : null;
}

const stored = async (deps: Deps, key: string) => (await deps.storage.get(key)) !== null;

async function written(deps: Deps, seeded: string[]): Promise<string[]> {
  return (await deps.storage.list("assets/")).keys.filter((k) => !seeded.includes(k));
}

const seededOf = async (deps: Deps) => (await deps.storage.list("assets/")).keys;

const queued = async (deps: Deps) => (await deps.pendingCleanup.list(100)).map((p) => p.prefix);

const drain = (deps: Deps) => drainPendingCleanups(deps.storage, deps.pendingCleanup, new SubrequestBudget(500));

function stallAfterPut(deps: Deps, match: (key: string) => boolean) {
  const release = gate();
  const reached = gate();
  const original = deps.storage.put.bind(deps.storage);
  let stalled = "";
  vi.spyOn(deps.storage, "put").mockImplementation((async (key: string, ...rest: unknown[]) => {
    const out = await (original as (...a: unknown[]) => Promise<unknown>)(key, ...rest);
    if (!stalled && match(key)) {
      stalled = key;
      reached.open();
      await release.opened;
    }
    return out;
  }) as never);
  return { reached: reached.opened, release: release.open, key: () => stalled };
}

const isVersion = (k: string) => k.startsWith("assets/") && k.includes("/v/");
const isAsset = (k: string) => k.startsWith("assets/") && !k.includes("/v/");
const folderOf = (key: string) => key.slice(0, key.lastIndexOf("/") + 1);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a publish whose write throws after it applied keeps its bytes", () => {
  test.each(STORES)("(%s) R5-11: new key, the retry answers the live object with its bytes", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    const id = await begin(c, "n.bin");
    const original = deps.writes.createAsset.bind(deps.writes);
    vi.spyOn(deps.writes, "createAsset").mockImplementationOnce(async (input) => {
      await original(input);
      throw new Error("response lost after commit");
    });
    await expect(c.uploads.append(id, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "n")), NO_HASH))
      .rejects.toThrow("response lost after commit");

    const info = await live(c, "n.bin");
    expect(await c.uploads.append(id, BUCKET, { start: null, size: 0, total: 10 }, null, NO_HASH)).toEqual(committed(info));
    expect(await content(deps, c, "n.bin")).toBe("nnnnnnnnnn");
  });

  test.each(STORES)("(%s) R5-11: overwrite, the retry answers the live version with its bytes", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    await put(c, "o.bin", "o");
    const id = await begin(c, "o.bin");
    const original = deps.writes.createVersion.bind(deps.writes);
    vi.spyOn(deps.writes, "createVersion").mockImplementationOnce(async (input) => {
      await original(input);
      throw new Error("response lost after commit");
    });
    await expect(c.uploads.append(id, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "w")), NO_HASH))
      .rejects.toThrow("response lost after commit");

    const info = await live(c, "o.bin");
    expect(await c.uploads.append(id, BUCKET, { start: null, size: 0, total: 10 }, null, NO_HASH)).toEqual(committed(info));
    expect(await content(deps, c, "o.bin")).toBe("wwwwwwwwww");
  });

  test.each(STORES)("(%s) R5-11: a write that failed before it applied deletes its bytes", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    const seeded = await seededOf(deps);
    const id = await begin(c, "n.bin");
    vi.spyOn(deps.writes, "createAsset").mockRejectedValueOnce(new Error("write refused"));
    await expect(c.uploads.append(id, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "n")), NO_HASH))
      .rejects.toThrow("write refused");

    expect(await written(deps, seeded)).toEqual([]);
  });

  test.each(STORES)("(%s) R5-11: a failed write whose re-read fails keeps its bytes", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    const seeded = await seededOf(deps);
    const id = await begin(c, "n.bin");
    vi.spyOn(deps.writes, "createAsset").mockRejectedValueOnce(new Error("write refused"));
    vi.spyOn(deps.metadata, "find").mockRejectedValueOnce(new Error("read failed"));
    await expect(c.uploads.append(id, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "n")), NO_HASH))
      .rejects.toThrow("write refused");

    expect(await written(deps, seeded)).toHaveLength(1);
  });
});

describe("a cancel after the commit", () => {
  test.each(STORES)("(%s) R5-9: answers the recorded result and leaves the session", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    await put(c, "o.bin", "o");
    const id = await begin(c, "o.bin");
    await c.uploads.append(id, BUCKET, { start: 0, size: 4, total: 4 }, stream(fill(4, "w")), NO_HASH);
    const answer = committed(await live(c, "o.bin"));

    expect(await c.uploads.cancel(id, BUCKET)).toEqual(answer);
    expect(await c.uploads.status(id, BUCKET)).toEqual(answer);
    expect(await c.uploads.cancel(id, BUCKET)).toEqual(answer);
    expect(await content(deps, c, "o.bin")).toBe("wwww");
  });
});

describe("the bytes of an owner that died after streaming are reclaimed", () => {
  test.each(STORES)("(%s) R5-10: new key, once another owner publishes", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    const id = await begin(c, "n.bin");
    const s = stallAfterPut(deps, isAsset);
    void c.uploads.append(id, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "d")), NO_HASH);
    await s.reached;
    vi.mocked(deps.storage.put).mockRestore();
    c.clock.now += HOLD_STALE_MS + 1;

    const info = (await c.uploads.append(id, BUCKET, { start: null, size: 0, total: 10 }, null, NO_HASH)) as ReturnType<typeof committed>;
    expect(info).toEqual(committed(await live(c, "n.bin")));
    expect(await queued(deps)).toContain(folderOf(s.key()));
    expect(await queued(deps)).not.toContain(`assets/${info.value.info.etag}/`);

    await drain(deps);
    expect(await stored(deps, s.key())).toBe(false);
    expect(await content(deps, c, "n.bin")).toBe("dddddddddd");
  });

  test.each(STORES)("(%s) R5-10: overwrite, once another owner publishes", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    await put(c, "o.bin", "o");
    const id = await begin(c, "o.bin");
    const s = stallAfterPut(deps, isVersion);
    void c.uploads.append(id, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "w")), NO_HASH);
    await s.reached;
    vi.mocked(deps.storage.put).mockRestore();
    c.clock.now += HOLD_STALE_MS + 1;

    expect(await c.uploads.append(id, BUCKET, { start: null, size: 0, total: 10 }, null, NO_HASH)).toEqual(committed(await live(c, "o.bin")));
    expect(await queued(deps)).toContain(folderOf(s.key()));

    await drain(deps);
    expect(await stored(deps, s.key())).toBe(false);
    expect(await content(deps, c, "o.bin")).toBe("wwwwwwwwww");
  });

  test.each(STORES)("(%s) once another owner's commit is refused for good", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    const begun = await c.uploads.begin(BUCKET, "n.bin" as ObjectKey, { ...meta(), ifGenerationMatch: 0 });
    if (!begun.ok) throw new Error(begun.error.code);
    const s = stallAfterPut(deps, isAsset);
    void c.uploads.append(begun.value, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "d")), NO_HASH);
    await s.reached;
    vi.mocked(deps.storage.put).mockRestore();
    c.clock.now += HOLD_STALE_MS + 1;
    await put(c, "n.bin", "o");

    expect(await c.uploads.append(begun.value, BUCKET, { start: null, size: 0, total: 10 }, null, NO_HASH))
      .toEqual({ ok: false, error: { code: "precondition_failed" } });
    expect(await queued(deps)).toContain(folderOf(s.key()));
    await drain(deps);
    expect(await stored(deps, s.key())).toBe(false);
    expect(await content(deps, c, "n.bin")).toBe("ooo");
  });

  test.each(STORES)("(%s) R5-10: once the session is cancelled", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    const seeded = await seededOf(deps);
    const id = await begin(c, "n.bin");
    const s = stallAfterPut(deps, isAsset);
    const owner = c.uploads.append(id, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "d")), NO_HASH);
    await s.reached;
    c.clock.now += HOLD_STALE_MS + 1;

    expect(await c.uploads.cancel(id, BUCKET)).toEqual({ ok: true, value: { kind: "cancelled" } });
    expect(await queued(deps)).toContain(folderOf(s.key()));
    s.release();
    expect(await owner).toEqual(BUSY);
    await drain(deps);
    expect(await written(deps, seeded)).toEqual([]);
  });

  test.each(STORES)("(%s) R5-10: once the session is swept", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    const id = await begin(c, "n.bin");
    const s = stallAfterPut(deps, isAsset);
    void c.uploads.append(id, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "d")), NO_HASH);
    await s.reached;
    c.clock.now += UPLOAD_TTL_MS + HOLD_STALE_MS + 1;

    expect((await sweepUploads(deps, c.clock.now)).sessions).toBe(1);
    expect(await deps.compat.findUpload(id as UploadId)).toBeNull();
    expect(await queued(deps)).toContain(folderOf(s.key()));
    await drain(deps);
    expect(await stored(deps, s.key())).toBe(false);
  });
});

describe("generations", () => {
  test.each(STORES)("(%s) R5-7: a REST version added while an overwrite streams does not outrank the published one", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    await put(c, "o.bin", "o");
    const { etag } = await live(c, "o.bin");
    await sleep(3);
    const id = await begin(c, "o.bin");
    const s = stallAfterPut(deps, isVersion);
    const owner = c.uploads.append(id, BUCKET, { start: 0, size: 10, total: 10 }, stream(fill(10, "w")), NO_HASH);
    await s.reached;
    await sleep(5);
    const rest = await uploadVersion(deps.metadata, deps.writes, deps.storage, etag, { name: "o.bin", type: "text/plain", body: stream(fill(4, "r")), size: 4 }, "http://x", { written: { applied: async () => false } });
    expect(rest).not.toBeNull();
    const during = await live(c, "o.bin");
    s.release();

    const ended = await owner;
    const end = await live(c, "o.bin");
    expect(ended).toEqual(committed(end));
    expect(await content(deps, c, "o.bin")).toBe("wwwwwwwwww");
    expect(end.generation).toBeGreaterThan(during.generation);
  });
});

describe("a chunk or part that ends after its upload is gone, and that the store does not delete then,", () => {
  test.each(STORES.flatMap(([name, mk]) => [[name, "chunk", mk], [name, "part", mk]] as const))("(%s) %s: is deleted by a later run", async (_, kind, mk) => {
    const deps = await mk();
    const c = client(deps);
    const body = fill(10, "k");
    const staging = stallAfterPut(deps, (key) => key.startsWith("compat-staging/"));
    let pending: Promise<unknown>;
    if (kind === "chunk") {
      const id = await begin(c, "k.bin");
      pending = c.uploads.append(id, BUCKET, { start: 0, size: 10, total: null }, stream(body), NO_HASH);
      await staging.reached;
      expect((await c.uploads.cancel(id, BUCKET)).ok).toBe(true);
    } else {
      const made = await c.multi.create(BUCKET, "k.bin" as ObjectKey, meta());
      if (!made.ok) throw new Error(made.error.code);
      const target = { bucket: BUCKET, key: "k.bin" as ObjectKey, uploadId: made.value as string };
      pending = c.multi.putPart(target, 1, { stream: stream(body), size: 10, hashes: hashesOnceRead(createHasher()), checksum: () => null });
      await staging.reached;
      expect((await c.multi.abort(target)).ok).toBe(true);
    }
    await drain(deps);
    // Written once more: the cancel emptied the prefix, and this stands for a write that ended after it.
    await deps.storage.put(staging.key(), stream(body), "application/octet-stream", 10);
    vi.spyOn(deps.storage, "delete").mockRejectedValueOnce(new Error("refused"));
    staging.release();

    expect(await pending).toEqual({ ok: false, error: { code: "no_such_upload" } });
    expect(await stored(deps, staging.key())).toBe(true);
    await drain(deps);
    expect((await deps.storage.list("compat-staging/")).keys).toEqual([]);
    expect(await queued(deps)).toEqual([]);
  });

  test.each(STORES.flatMap(([name, mk]) => [[name, "chunk", mk], [name, "part", mk]] as const))("(%s) %s: nor when the store reports a failed write that it did", async (_, kind, mk) => {
    const deps = await mk();
    const c = client(deps);
    const body = fill(10, "k");
    const write = deps.storage.put.bind(deps.storage);
    const loseAnswer = (end: () => Promise<{ ok: boolean }>) => vi.spyOn(deps.storage, "put").mockImplementationOnce((async (...args: Parameters<typeof write>) => {
      expect((await end()).ok).toBe(true);
      await write(...args);
      throw new Error("connection lost");
    }) as never);
    if (kind === "chunk") {
      const id = await begin(c, "k.bin");
      loseAnswer(() => c.uploads.cancel(id, BUCKET));
      await expect(c.uploads.append(id, BUCKET, { start: 0, size: 10, total: null }, stream(body), NO_HASH)).rejects.toThrow("lost");
    } else {
      const made = await c.multi.create(BUCKET, "k.bin" as ObjectKey, meta());
      if (!made.ok) throw new Error(made.error.code);
      const target = { bucket: BUCKET, key: "k.bin" as ObjectKey, uploadId: made.value as string };
      loseAnswer(() => c.multi.abort(target));
      await expect(c.multi.putPart(target, 1, { stream: stream(body), size: 10, hashes: hashesOnceRead(createHasher()), checksum: () => null })).rejects.toThrow("lost");
    }
    expect((await deps.storage.list("compat-staging/")).keys).toEqual([]);
  });

  test.each(STORES)("(%s) takes nothing of an upload that is still live", async (_, mk) => {
    const deps = await mk();
    const c = client(deps);
    const id = await begin(c, "k.bin");
    const staging = stallAfterPut(deps, (key) => key.startsWith("compat-staging/"));
    const slow = c.uploads.append(id, BUCKET, { start: 0, size: 3, total: null }, stream(fill(3, "a")), NO_HASH);
    await staging.reached;
    await c.uploads.append(id, BUCKET, { start: 0, size: 3, total: null }, stream(fill(3, "a")), NO_HASH);
    vi.spyOn(deps.storage, "delete").mockRejectedValueOnce(new Error("refused"));
    staging.release();
    await slow;
    await drain(deps);

    expect(await stored(deps, staging.key())).toBe(false);
    expect(await c.uploads.append(id, BUCKET, { start: 3, size: 3, total: 6 }, stream(fill(3, "b")), NO_HASH))
      .toMatchObject({ ok: true, value: { kind: "committed" } });
    expect(await content(deps, c, "k.bin")).toBe("aaabbb");
  });
});
