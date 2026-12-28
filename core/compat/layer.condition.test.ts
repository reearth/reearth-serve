// The condition of an overwrite, checked again by the write itself: the body
// may arrive long after the first check, and others may write the key meanwhile.
import { afterEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { fixture } from "../../adapters/memory/fixture";
import { storeCredentials } from "../../adapters/memory/service-fixture";
import { MemoryProjectStore } from "../../adapters/memory/site-fixture";
import { buildNodeRuntime } from "../../runtime/node/deps";
import { updateAsset } from "../asset/usecase/update-asset";
import { uploadVersion } from "../asset/usecase/upload-version";
import { BLOB_GRACE_MS } from "../blob/model";
import { sweepBlobs } from "../blob/usecase";
import { SubrequestBudget } from "../cleanup/usecase";
import type { Deps } from "../types";
import { HOLD_STALE_MS, objectLayer } from "./layer";
import type { BucketName, CredentialId, ObjectInfo, ObjectKey, PutMeta, Result, SizedBody } from "./model";
import { resumableUploads } from "./upload";

const BUCKET = "media" as BucketName;
const KEY = "doc.txt" as ObjectKey;
const PRECONDITION_FAILED = { ok: false, error: { code: "precondition_failed" } };
const bucket = { name: BUCKET, projectId: "p1", mount: null, createdAt: 0, defaultObjectAccess: "restricted" as const, upstream: null };
const project = { id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1", workspaceId: "ws1" };

async function memoryDeps(): Promise<Deps> {
  const projects = new MemoryProjectStore();
  await projects.save(project);
  const f = await fixture({ projects });
  await f.compat.insertBucket(bucket);
  return f.deps;
}

async function sqlDeps(ORIGINAL_VERSIONS?: string): Promise<Deps> {
  const { deps } = buildNodeRuntime({ SIGNING_SECRET: "x".repeat(32), ORIGINAL_VERSIONS });
  deps.recordAs = () => deps;
  await deps.projects.save(project);
  await deps.compat.insertBucket(bucket);
  return deps;
}

const meta = (ifGenerationMatch: number | null): PutMeta =>
  ({ contentType: "text/plain", contentEncoding: null, userMeta: {}, ifGenerationMatch, access: null });

const sized = (text: string): SizedBody => ({ stream: new Blob([text]).stream(), size: text.length });

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { opened, open };
}

/** A body whose bytes arrive once `release` is called. `asked` resolves when the write waits for them. */
function slow(text: string) {
  const asked = gate(); const go = gate();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      asked.open();
      await go.opened;
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  }, { highWaterMark: 0 });
  return { body: { stream, size: text.length }, asked: asked.opened, release: go.open };
}

function written(result: Result<ObjectInfo>): ObjectInfo {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

async function client(deps: Deps, swept = true) {
  const clock = { now: 1_000_000 };
  await storeCredentials(deps.compat, ["cred-a"]);
  const service = { kind: "service" as const, id: "cred-a" as CredentialId, grant: { projectId: "p1", bucket: BUCKET, role: "editor" as const }, revokedAt: null };
  const layer = objectLayer(deps, service, () => clock.now);
  const uploads = resumableUploads(deps, service, layer, () => clock.now);
  const put = (text: string, ifGenerationMatch: number | null = null) => layer.put(BUCKET, KEY, meta(ifGenerationMatch), sized(text));
  const first = written(await put("first"));
  const { assetId } = (await deps.compat.findBinding(BUCKET, KEY))!;
  const rest = async (text: string) => (await uploadVersion(
    deps.metadata, deps.writes, deps.storage, assetId, { name: "doc.txt", type: "text/plain", ...sized(text), body: sized(text).stream }, "http://x",
    { written: { applied: async () => false } },
  ))!.version;
  const live = async () => written(await layer.head(BUCKET, KEY));
  const count = async () => [(await deps.versions.findByAssetId(assetId)).items.length, (await deps.storage.list(`assets/${assetId}/`)).keys.length];
  const before = await count();
  /** The versions and the stored objects since the first write, once the sweep has removed what a refused write gave up. */
  const added = async () => {
    if (swept) await sweepBlobs(deps, new SubrequestBudget(500), Date.now() + BLOB_GRACE_MS + 60_000);
    return (await count()).map((n, i) => n - before[i]);
  };
  return { layer, uploads, clock, put, first, assetId, rest, live, added };
}

afterEach(() => { vi.restoreAllMocks(); });

const STORES = [["memory", memoryDeps], ["sql", () => sqlDeps()], ["sql, with a version 0", () => sqlDeps("on")]] as const;

test.each([null, "old"])("an unconditional delete stays within its SQL budget (upstream %s)", async (upstream) => {
  const db = createSqliteClient();
  const { deps } = buildNodeRuntime({}, db);
  await deps.projects.save(project);
  await deps.compat.insertBucket({ ...bucket, upstream });
  const c = await client(deps);
  const execute = vi.spyOn(db, "execute");
  const batch = vi.spyOn(db, "batch");
  expect((await c.layer.delete(BUCKET, KEY)).ok).toBe(true);
  expect([execute.mock.calls.length, batch.mock.calls.map(([rows]) => rows.length)]).toEqual([upstream ? 10 : 9, [16]]);
});

describe.each(STORES)("a conditional delete (%s)", (_, mk) => {
  test("the generation is read after acquiring the lease", async () => {
    const deps = await mk();
    const c = await client(deps);
    const lease = deps.compat.lease.bind(deps.compat);
    vi.spyOn(deps.compat, "lease").mockImplementationOnce(async (...args) => {
      await c.rest("changed");
      return lease(...args);
    });
    const check = vi.fn(() => ({ code: "precondition_failed" } as const));
    expect(await c.layer.delete(BUCKET, KEY, check)).toEqual(PRECONDITION_FAILED);
    expect(check).toHaveBeenCalledWith(await c.live());
  });

  test.each(["REST", "lease takeover"])("a %s overwrite before the delete commits keeps the new version and its bytes", async (writer) => {
    const deps = await mk();
    await deps.compat.updateBucket("p1", BUCKET, { upstream: "old" });
    const c = await client(deps, mk !== memoryDeps);
    const remove = deps.writes.deleteAsset.bind(deps.writes);
    vi.spyOn(deps.writes, "deleteAsset").mockImplementationOnce(async (input) => {
      if (writer === "REST") await c.rest("changed");
      else {
        c.clock.now += HOLD_STALE_MS + 1;
        written(await c.put("changed"));
      }
      return remove(input);
    });
    expect(await c.layer.delete(BUCKET, KEY, () => null)).toEqual(PRECONDITION_FAILED);
    expect(await deps.compat.tombstones.covers(BUCKET, [{ scope: "object", key: KEY }])).toBe(false);
    expect((await c.live()).generation).not.toBe(c.first.generation);
    expect(await c.added()).toEqual([1, 1]);
  });
});

describe.each(STORES)("an overwrite that names the generation it replaces (%s)", (_, mk) => {
  const swept = mk !== memoryDeps;

  async function started() {
    const deps = await mk();
    const c = await client(deps, swept);
    const late = slow("late");
    const pending = c.layer.put(BUCKET, KEY, meta(c.first.generation), late.body);
    await late.asked;
    return { deps, c, finish: () => { late.release(); return pending; } };
  }

  test("answers 412 once another writer took its lease and wrote the key, and stores nothing", async () => {
    const { c, finish } = await started();
    c.clock.now += HOLD_STALE_MS + 1;
    const second = written(await c.put("second", c.first.generation));
    expect(await finish()).toEqual(PRECONDITION_FAILED);
    expect(await c.live()).toEqual(second);
    expect(await c.added()).toEqual([1, 1]);
  });

  test("answers 412 when a version came in over the REST API, which takes no lease", async () => {
    const { c, finish } = await started();
    const version = await c.rest("rest");
    expect(await finish()).toEqual(PRECONDITION_FAILED);
    expect((await c.live()).etag).toBe(version.id);
    expect(await c.added()).toEqual([1, 1]);
  });

  test("answers 412 when the object was deleted meanwhile", async () => {
    const { c, finish } = await started();
    c.clock.now += HOLD_STALE_MS + 1;
    expect((await c.layer.delete(BUCKET, KEY)).ok).toBe(true);
    expect(await finish()).toEqual(PRECONDITION_FAILED);
    expect(await c.layer.head(BUCKET, KEY)).toEqual({ ok: false, error: { code: "no_such_key" } });
  });

  test("answers 412 when an older version was pinned meanwhile", async () => {
    const deps = await mk();
    const c = await client(deps, swept);
    const old = await c.rest("old");
    const newest = written(await c.put("newest"));
    const late = slow("late");
    const pending = c.layer.put(BUCKET, KEY, meta(newest.generation), late.body);
    await late.asked;
    await updateAsset(deps.metadata, deps.versions, c.assetId, { activeVersionId: old.id });
    late.release();
    expect(await pending).toEqual(PRECONDITION_FAILED);
    expect((await c.live()).etag).toBe(old.id);
  });

  test("still writes when its lease is gone but the generation is not", async () => {
    const { deps, c, finish } = await started();
    await deps.compat.sweepStaleHolds(c.clock.now + 1);
    const done = written(await finish());
    expect(await c.live()).toEqual(done);
  });

  test("writes over a pinned version it names", async () => {
    const deps = await mk();
    const c = await client(deps, swept);
    const pinned = await c.rest("pinned");
    await c.rest("newer");
    await updateAsset(deps.metadata, deps.versions, c.assetId, { activeVersionId: pinned.id });
    const { generation } = await c.live();
    const done = written(await c.put("over", generation));
    expect(await c.live()).toEqual(done);
  });

  test("lets one of two writers replace a pinned version", async () => {
    const deps = await mk();
    const c = await client(deps);
    const pinned = await c.rest("pinned");
    await c.rest("newer");
    await updateAsset(deps.metadata, deps.versions, c.assetId, { activeVersionId: pinned.id });
    const { generation } = await c.live();
    const create = deps.writes.createVersion.bind(deps.writes);
    let second: unknown;
    vi.spyOn(deps.writes, "createVersion").mockImplementationOnce(async (input) => {
      const saved = await create(input);
      c.clock.now += HOLD_STALE_MS + 1;
      second = await c.put("second", generation);
      return saved;
    });
    const first = written(await c.put("first", generation));
    expect(second).toEqual(PRECONDITION_FAILED);
    expect(await c.live()).toEqual(first);
  });

  test("without a condition the last write stays the live one", async () => {
    const deps = await mk();
    const c = await client(deps, swept);
    const late = slow("late");
    const pending = c.layer.put(BUCKET, KEY, meta(null), late.body);
    await late.asked;
    await c.rest("rest");
    late.release();
    const done = written(await pending);
    expect(await c.live()).toEqual(done);
  });

  test("without a condition it is the live one over an older version pinned while its body arrived", async () => {
    const deps = await mk();
    const c = await client(deps, swept);
    const old = await c.rest("old");
    await c.rest("newer");
    const late = slow("late");
    const pending = c.layer.put(BUCKET, KEY, meta(null), late.body);
    await late.asked;
    await updateAsset(deps.metadata, deps.versions, c.assetId, { activeVersionId: old.id });
    late.release();
    const done = written(await pending);
    expect(await c.live()).toEqual(done);
    expect((await deps.metadata.find(c.assetId))?.activeVersionId ?? null).toBeNull();
  });

  test("a resumable commit publishes nothing over a version that came in while it copied, and its next try is 412", async () => {
    const deps = await mk();
    const c = await client(deps, swept);
    const begun = await c.uploads.begin(BUCKET, KEY, meta(c.first.generation));
    if (!begun.ok) throw new Error(begun.error.code);
    const put = deps.storage.put.bind(deps.storage);
    let version: { id: string } | null = null;
    vi.spyOn(deps.storage, "put").mockImplementation((async (key: string, ...args: unknown[]) => {
      const stored = await (put as (...a: unknown[]) => Promise<unknown>)(key, ...args);
      if (!version && key.includes("/v/")) {
        version = { id: "" };
        version = await c.rest("rest");
      }
      return stored;
    }) as never);
    const whole = { start: 0, size: 4, total: 4 };
    const none = { crc32c: null, md5: null };
    expect(await c.uploads.append(begun.value, BUCKET, whole, sized("late").stream, none)).toEqual({ ok: false, error: { code: "busy" } });
    expect(await c.uploads.append(begun.value, BUCKET, { start: null, size: 0, total: 4 }, null, none)).toEqual(PRECONDITION_FAILED);
    expect((await c.live()).etag).toBe(version!.id);
    expect(await c.added()).toEqual([1, 1]);
  });
});

test("an overwrite of a pinned version 0 names the asset, and applies", async () => {
  const deps = await sqlDeps("on");
  const c = await client(deps);
  const original = (await deps.versions.findByAssetAndNumber(c.assetId, 0))!;
  await c.put("second");
  await updateAsset(deps.metadata, deps.versions, c.assetId, { activeVersionId: original.id });
  expect(await c.live()).toEqual(c.first);
  const done = written(await c.put("third", c.first.generation));
  expect(await c.live()).toEqual(done);
});

test("the metadata of a version 0 is the same over both APIs", async () => {
  const deps = await sqlDeps("on");
  const c = await client(deps);
  const edit = async (values: Record<string, string | null>) => written(await c.layer.editMetadata(BUCKET, KEY, async () => (
    { ok: true, value: { edit: () => ({ ok: true, value: { mode: "merge", values } }) } }
  )));
  const original = async () => (await deps.versions.findByAssetAndNumber(c.assetId, 0))!;
  expect((await edit({ a: "compat" })).userMeta).toEqual({ a: "compat" });
  expect((await original()).userMeta).toEqual({ a: "compat" });
  await deps.versions.update((await original()).id, { userMeta: { b: "rest" } });
  expect((await c.live()).userMeta).toEqual({ b: "rest" });
  const { objects } = await c.layer.list(BUCKET, { prefix: "", delimiter: null, startOffset: null, endOffset: null, pageToken: null, maxResults: 10 })
    .then((page) => { if (!page.ok) throw new Error(page.error.code); return page.value; });
  expect(objects.map((o) => o.userMeta)).toEqual([{ b: "rest" }]);
  expect((await edit({ c: "both" })).userMeta).toEqual({ b: "rest", c: "both" });
  expect((await original()).userMeta).toEqual({ b: "rest", c: "both" });
});
