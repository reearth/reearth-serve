import { describe, expect, test } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { MemoryCompatStore } from "../memory/compat";
import { MemoryProjectStore } from "../memory/site-fixture";
import { createSqliteClient } from "../memory/sqlite-node";
import type { AssetMetadata } from "../../core/asset/model";
import type { KeyId } from "../../core/auth/key-ring";
import type { BucketName, CompatBucket, CredentialId, FolderKey, ObjectKey } from "../../core/compat/model";
import type { BindingKey, ClaimToken, CompatStore } from "../../core/compat/repository";
import type { ProjectStore } from "../../core/project/repository";
import { SqlCompatStore } from "./compat";
import { SqlMetadataStore, SqlProjectStore } from "./stores";
import { SqlAtomicWrites } from "./writes";

const media = "media" as BucketName;
const other = "other" as BucketName;
const k = (key: string) => key as ObjectKey;
const bucket = (over: Partial<CompatBucket> = {}): CompatBucket => ({
  name: media, projectId: "p1", mount: { prefix: "assets/", depth: 2, strip: "skip-top" }, createdAt: 0, defaultObjectAccess: "public", upstream: "old", ...over,
});
const asset = (id: string, filename: string): AssetMetadata =>
  ({ id, filename, contentType: "a/b", size: 1, createdAt: 0, expiresAt: 0, projectId: "p1" });

type Made = { store: CompatStore; projects: ProjectStore; save(a: AssetMetadata): Promise<void>; remove(a: AssetMetadata): Promise<void> };

function sqlStore(): Made {
  const db = createSqliteClient();
  const [assets, writes] = [new SqlMetadataStore(db), new SqlAtomicWrites(db)];
  return {
    store: new SqlCompatStore(db), projects: new SqlProjectStore(db), save: (a) => assets.save(a, 0),
    remove: async (a) => void await writes.deleteAsset({ asset: a }),
  };
}

function memoryStore(): Made {
  const rows = new Map<string, AssetMetadata>();
  const store = new MemoryCompatStore();
  return {
    store, projects: new MemoryProjectStore(() => rows.size > 0, (id) => store.dropProject(id)), save: async (a) => void rows.set(a.id, a),
    remove: async (a) => store.dropAsset(a),
  };
}

describe.each([["sql", sqlStore], ["memory", memoryStore]])("the upstream's rows (%s)", (_, make) => {
  async function made() {
    const m = make();
    await m.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1" });
    await m.store.insertBucket(bucket());
    await m.store.insertBucket(bucket({ name: other, upstream: null }));
    return m;
  }

  async function bound(store: CompatStore, name: BucketName, key: BindingKey, assetId: string) {
    const claim = await store.claim(name, key, key.endsWith("/") ? "folder" : "object", 0, 0);
    if (claim.kind !== "claimed" || !(await store.bind(name, key, claim.token, assetId))) throw new Error("not bound");
  }

  async function claimedStep(store: CompatStore, key = k("assets/aa/bb/city.zip"), assetId = "new1") {
    await store.imports.enqueue(media, [key], 0, false);
    const { attempt } = (await store.imports.claim(1, 100, assetId))!;
    const claim = await store.claim(media, "assets/aa/bb/" as FolderKey, "folder", 0, 0);
    if (claim.kind !== "claimed") throw new Error("not claimed");
    return { attempt, hold: { key: "assets/aa/bb/" as FolderKey, token: claim.token } };
  }
  const terms = { upstream: "old", unless: [{ scope: "object" as const, key: "assets/aa/bb/city.zip" }], verifiedBy: "md5" as const, now: 5 };

  test.each(["changed upstream", "claimed folder"])("an upstream delete refuses a %s", async (change) => {
    const { store } = await made();
    if (change === "changed upstream") await store.updateBucket("p1", media, { upstream: "new" });
    else await claimedStep(store);
    expect(await store.tombstones.addIfUnbound(bucket(), k("assets/aa/bb/city.zip"), null, 5)).toBe(false);
    expect(await store.tombstones.covers(media, terms.unless)).toBe(false);
  });

  test("an upstream tombstone requires the key and its mount to stay unbound", async () => {
    const { store } = await made();
    const key = k("assets/aa/bb/city.zip");
    const bury = () => store.tombstones.addIfUnbound(bucket(), key, null, 5);
    await bound(store, media, "assets/aa/bb/" as FolderKey, "a1");
    expect(await bury()).toBe(false);
    await store.deleteBinding(media, "assets/aa/bb/" as FolderKey, "a1");
    await bound(store, media, key, "a2");
    expect(await bury()).toBe(false);
    expect((await store.tombstones.buried(media, [key])).size).toBe(0);
    await store.deleteBinding(media, key, "a2");
    expect(await bury()).toBe(true);
    expect(await bury()).toBe(false);
    expect(await store.tombstones.addIfUnbound(bucket(), k("assets/aa/bb/city/a"), null, 6)).toBe(false);
  });

  test("a bucket keeps its upstream until it is changed, and a patch leaves out what it does not name", async () => {
    const { store } = await made();
    expect(await store.findBucket(media)).toMatchObject({ upstream: "old", defaultObjectAccess: "public" });
    expect(await store.updateBucket("p1", media, { defaultObjectAccess: "restricted" })).toMatchObject({ bucket: { upstream: "old", defaultObjectAccess: "restricted" } });
    expect(await store.updateBucket("p1", media, { upstream: null }))
      .toMatchObject({ previous: { upstream: "old" }, bucket: { upstream: null, defaultObjectAccess: "restricted" } });
  });

  test("deleting an asset buries each of its keys with it, only where there is an upstream", async () => {
    const { store, save, remove } = await made();
    const zip = asset("a1", "city.zip");
    await save(zip);
    await bound(store, media, "assets/aa/bb/" as FolderKey, "a1");
    await bound(store, media, k("copy.zip"), "a1");
    await bound(store, media, k("assets/aa/cc/other.7z"), "a1");
    await bound(store, media, k("assets/aa/dd/.zip"), "a1");
    await bound(store, media, k("assets/aa/dd/plain.ZIP"), "a1");
    await bound(store, other, k("copy.zip"), "a1");
    await remove(zip);
    const hidden = (name: BucketName, scope: "object" | "folder", key: string) => store.tombstones.covers(name, [{ scope, key }]);
    expect(await hidden(media, "object", "assets/aa/bb/city.zip")).toBe(true);
    expect(await hidden(media, "folder", "assets/aa/bb/city/")).toBe(true);
    expect(await hidden(media, "object", "copy.zip")).toBe(true);
    expect(await hidden(media, "folder", "assets/aa/cc/other/")).toBe(true);
    for (const single of ["assets/aa/bb/city", "assets/aa/cc/other", "copy"]) expect(await hidden(media, "object", single)).toBe(false);
    for (const content of ["assets/aa/dd/", "assets/aa/dd//", "assets/aa/dd/plain/"]) expect(await hidden(media, "folder", content)).toBe(false);
    expect(await hidden(media, "object", "assets/aa/bb/")).toBe(false);
    expect(await hidden(media, "object", "assets/aa/bb/city/")).toBe(false);
    expect(await hidden(other, "object", "copy.zip")).toBe(false);
  });

  test("the deleted ones among many keys are found, by the key's own tombstone and its bucket's", async () => {
    const { store: { tombstones } } = await made();
    await tombstones.add(media, [{ scope: "object", key: "a'1" }, { scope: "object", key: "é/\u{1f600}" }, { scope: "folder", key: "f/" }], 0);
    await tombstones.add(other, [{ scope: "object", key: "b" }], 0);
    const many = Array.from({ length: 1000 }, (_, i) => k(`none/${i}`));
    expect([...await tombstones.buried(media, [...many, k("a'1"), k("b"), k("f/"), k("é/\u{1f600}")])].sort()).toEqual(["a'1", "é/\u{1f600}"]);
    expect((await tombstones.buried(media, [])).size).toBe(0);
  });

  test("a step is queued once, and only a retry brings back one that ended without a copy", async () => {
    const { store: { imports } } = await made();
    await imports.enqueue(media, [k("a"), k("b")], 0, false);
    await imports.enqueue(media, [k("a")], 0, true);
    const { attempt } = (await imports.claim(0, 10, "n1"))!;
    expect(attempt).toEqual({ bucket: media, key: "a", attempts: 1, assetId: "n1" });
    expect(await imports.settle(attempt, { state: "failed", error: "missing" }, 7)).toBe(true);
    expect(await imports.summary(media, 10)).toEqual({
      counts: { queued: 1, running: 0, done: 0, skipped: 0, failed: 1 }, failures: [{ key: "a", error: "missing", attempts: 1, updatedAt: 7 }],
    });
    await imports.enqueue(media, [k("a")], 8, false);
    expect((await imports.summary(media, 10)).counts.failed).toBe(1);
    await imports.enqueue(media, [k("a")], 8, true);
    expect((await imports.summary(media, 10)).counts).toMatchObject({ queued: 2, failed: 0 });
  });

  test("buckets take turns, so a long queue does not hold up another bucket's", async () => {
    const { store: { imports } } = await made();
    await imports.enqueue(media, [k("a"), k("b"), k("c")], 0, false);
    await imports.enqueue(other, [k("z")], 5, false);
    const order: string[] = [];
    for (let n = 0; n < 4; n++) order.push((await imports.claim(9, 99, `n${n}`))!.attempt.key);
    expect(order).toEqual(["a", "z", "b", "c"]);
    expect(await imports.claim(9, 99, "n4")).toBeNull();
  });

  test("what a dead attempt left is named until it was removed", async () => {
    const { store: { imports } } = await made();
    await imports.enqueue(media, [k("a")], 0, false);
    await imports.claim(0, 1, "n1");
    expect(await imports.claim(1, 2, "n2")).toMatchObject({ abandoned: "n1" });
    const third = (await imports.claim(2, 3, "n3"))!;
    expect(third).toMatchObject({ abandoned: "n1", attempt: { assetId: "n3" } });
    expect(await imports.settle(third.attempt, { state: "failed", error: "interrupted" }, 3)).toBe(true);
    await imports.enqueue(media, [k("a")], 3, true);
    const fourth = (await imports.claim(3, 3, "n3"))!;
    expect(fourth).toMatchObject({ abandoned: "n1" });
    expect(await imports.removed({ ...fourth.attempt, assetId: "n2" })).toBe(false);
    expect(await imports.removed(fourth.attempt)).toBe(true);
    expect(await imports.claim(3, 4, "n4")).toMatchObject({ abandoned: "n3" });
  });

  test("nothing is queued for a bucket that is gone", async () => {
    const { store } = await made();
    await store.deleteBucket("p1", other, 0);
    await store.imports.enqueue(other, [k("a")], 0, true);
    expect(await store.imports.stateOf(other, k("a"))).toBeNull();
  });

  test("a step says how it stands", async () => {
    const { store: { imports } } = await made();
    expect(await imports.stateOf(media, k("a"))).toBeNull();
    await imports.enqueue(media, [k("a")], 0, false);
    expect(await imports.stateOf(media, k("a"))).toBe("queued");
    expect(await imports.stateOf(other, k("a"))).toBeNull();
  });

  test("a notice that waits for its version starts its attempts again", async () => {
    const { store: { notices } } = await made();
    await notices.add({ objectRef: "v1", assetId: "a1", bucket: media, key: k("a.zip") }, 0);
    const claimed = async (at: number) => (await notices.claim(at, at + 1))!;
    await notices.settle(await claimed(0), { state: "waiting", error: "not_written", nextAt: 10 }, 0);
    expect(await notices.claim(9, 99)).toBeNull();
    const second = await claimed(10);
    expect(second.attempts).toBe(1);
    await notices.settle(second, { state: "pending", error: "status_500", nextAt: 20 }, 10);
    expect((await claimed(20)).attempts).toBe(2);
  });

  test("a step is one holder's until it stops renewing, and the next one learns what it left", async () => {
    const { store: { imports } } = await made();
    await imports.enqueue(media, [k("a")], 0, false);
    const first = (await imports.claim(0, 10, "n1"))!;
    expect(first.abandoned).toBeNull();
    expect(await imports.claim(9, 20, "n2")).toBeNull();
    expect(await imports.renew(first.attempt, 30)).toBe(true);
    expect(await imports.claim(20, 40, "n2")).toBeNull();
    const second = (await imports.claim(30, 40, "n2"))!;
    expect(second).toMatchObject({ abandoned: "n1", attempt: { attempts: 2, assetId: "n2" } });
    expect(await imports.renew(first.attempt, 99)).toBe(false);
    expect(await imports.settle(first.attempt, { state: "failed", error: "x" }, 31)).toBe(false);
  });

  test("the bind and the end of the step are one", async () => {
    const { store } = await made();
    const { attempt, hold } = await claimedStep(store);
    expect(await store.imports.bind(attempt, hold, terms)).toBe(true);
    expect(await store.findBinding(media, hold.key)).toMatchObject({ assetId: "new1" });
    expect(await store.imports.importedAs(media, attempt.key, "new1")).toBe(true);
    expect(await store.imports.importedAs(media, attempt.key, "new2")).toBe(false);
  });

  test.each<[string, (s: CompatStore) => Promise<unknown>]>([
    ["the key was deleted", (s) => s.tombstones.add(media, [{ scope: "object", key: "assets/aa/bb/city.zip" }], 2)],
    ["the upstream was cleared", (s) => s.updateBucket("p1", media, { upstream: null })],
    ["the upstream is another", (s) => s.updateBucket("p1", media, { upstream: "newer" })],
    ["another attempt has the step", (s) => s.imports.claim(200, 300, "new2")],
    ["the claim on the key went", (s) => s.sweepStaleHolds(1)],
  ])("nothing is bound once %s", async (_name, meanwhile) => {
    const { store } = await made();
    const { attempt, hold } = await claimedStep(store);
    await meanwhile(store);
    expect(await store.imports.bind(attempt, hold, terms)).toBe(false);
    expect(await store.findBinding(media, hold.key)).toBeNull();
    expect((await store.imports.summary(media, 1)).counts).toMatchObject({ done: 0, running: 1 });
  });

  test("a claim on another key is not enough", async () => {
    const { store } = await made();
    const { attempt, hold } = await claimedStep(store);
    expect(await store.imports.bind(attempt, { ...hold, token: "stolen" as ClaimToken }, terms)).toBe(false);
  });

  test("a version is owed one notice, whose attempts all carry its message id", async () => {
    const { store: { notices } } = await made();
    const owed = { objectRef: "v1", assetId: "a1", bucket: media, key: k("assets/aa/bb/city.zip") };
    await notices.add(owed, 0);
    const first = (await notices.claim(0, 10))!;
    await notices.add(owed, 1);
    expect(await notices.claim(5, 10)).toBeNull();
    const second = (await notices.claim(10, 20))!;
    expect(second).toEqual({ ...first, attempts: 2 });
    expect(await notices.settle(first, { state: "failed", error: "late" }, 11)).toBe(false);
    expect(await notices.settle(second, { state: "pending", error: "status_500", nextAt: 50 }, 11)).toBe(true);
    expect(await notices.claim(49, 60)).toBeNull();
    const third = (await notices.claim(50, 60))!;
    expect(await notices.settle(third, { state: "sent", outcome: "done" }, 51)).toBe(true);
    await notices.add(owed, 100);
    expect(await notices.claim(1000, 1010)).toBeNull();
  });

  test("a notice dropped unsent can be owed again, and one of a deleted asset is gone", async () => {
    const { store, save, remove } = await made();
    const owed = { objectRef: "a1", assetId: "a1", bucket: media, key: k("assets/aa/bb/city.zip") };
    await save(asset("a1", "city.zip"));
    await store.notices.add(owed, 0);
    await store.notices.settle((await store.notices.claim(0, 10))!, { state: "dropped", error: "no_id" }, 1);
    await store.notices.add(owed, 2);
    expect(await store.notices.claim(2, 10)).toMatchObject({ attempts: 1 });
    await remove(asset("a1", "city.zip"));
    expect(await store.notices.claim(100, 110)).toBeNull();
  });

  test.each<[string, (made: Made) => Promise<unknown>]>([
    ["bucket", ({ store }) => store.deleteBucket("p1", media, 9)],
    ["project", ({ projects }) => projects.delete("p1")],
  ])("deleting the %s leaves none of them for the next bucket of that name", async (_name, drop) => {
    const m = await made();
    const { store } = m;
    await store.tombstones.add(media, [{ scope: "object", key: "a" }], 0);
    await store.imports.enqueue(media, [k("a")], 0, false);
    await store.notices.add({ objectRef: "v1", assetId: "a1", bucket: media, key: k("a") }, 0);
    await drop(m);
    await m.projects.save({ id: "p1", name: "P", createdAt: 0, updatedAt: 0, ownerId: "u1" });
    await store.insertBucket(bucket());
    expect(await store.tombstones.covers(media, [{ scope: "object", key: "a" }])).toBe(false);
    expect(await store.imports.claim(9, 10, "n")).toBeNull();
    expect(await store.notices.claim(9, 10)).toBeNull();
  });

  test("a project that is not deleted, because it has an asset, keeps all of them", async () => {
    const { store, projects, save } = await made();
    await save(asset("a1", "city.zip"));
    await store.tombstones.add(media, [{ scope: "object", key: "a" }], 0);
    await store.imports.enqueue(media, [k("a")], 0, false);
    await store.notices.add({ objectRef: "a1", assetId: "a1", bucket: media, key: k("a") }, 0);
    await store.accessKeys.insert({
      id: "SERVEA" as CredentialId, projectId: "p1", bucket: media, role: "editor", secret: { keyRingId: "k" as KeyId, bytes: Uint8Array.of(1) },
      label: null, createdBy: "u1", createdAt: 0, revokedAt: null,
    });
    expect(await projects.delete("p1")).not.toBe("deleted");
    expect(await store.tombstones.covers(media, [{ scope: "object", key: "a" }])).toBe(true);
    expect(await store.imports.claim(9, 10, "n")).not.toBeNull();
    expect(await store.notices.claim(9, 10)).not.toBeNull();
    expect(await store.accessKeys.find("SERVEA" as CredentialId)).not.toBeNull();
  });
});

test("0019 upgrades a database that has buckets, bindings and hashes, and touches none of them", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../cloudflare/migrations/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const at = files.findIndex((f) => f.startsWith("0019_"));
  for (const f of files.slice(0, at)) db.exec(readFileSync(new URL(f, dir), "utf8"));
  db.exec(`INSERT INTO compat_buckets (name, project_id, created_at) VALUES ('media', 'p1', 5);
    INSERT INTO compat_bindings (bucket, key, binding, asset_id, claimed_at, claim_token) VALUES ('media', 'a', 'object', 'a1', 1, 't');`);
  const rows = () => JSON.stringify([db.prepare("SELECT name, project_id, upstream, created_at FROM compat_buckets").all(), db.prepare("SELECT * FROM compat_bindings").all()]);
  const before = rows();
  db.exec(readFileSync(new URL(files[at], dir), "utf8"));
  expect(rows()).toBe(before);
  expect(db.prepare("SELECT upstream FROM compat_buckets").get()).toEqual({ upstream: null });
  expect(db.prepare("SELECT (SELECT COUNT(*) FROM compat_tombstones) + (SELECT COUNT(*) FROM compat_imports) + (SELECT COUNT(*) FROM compat_notices) AS n").get()).toEqual({ n: 0 });
});
