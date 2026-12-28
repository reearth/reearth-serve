// Placement and sweeps of the blob layer (ADR-017 §3, §5), against the real
// SQL ledger and the in-memory object store.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { MemoryKeyValue } from "../../adapters/memory/memory-kv";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { SqlProjectStore } from "../../adapters/sql/stores";
import type { SqlClient } from "../sql/port";
import { SubrequestBudget } from "../cleanup/usecase";
import type { AssetMetadata } from "../asset/model";
import { storeDirectUpload } from "./direct-upload";
import { BLOB_GRACE_MS, newBlobRef, type BlobRefKey } from "./model";
import {
  abandonUpload, blobScopeFor, BlobUnavailableError, deleteResent, ORPHAN_CURSOR_KEY, ORPHAN_PAGE_SIZE, placeDirectUpload,
  placementKey, RESENT_RESERVE, sharingFailure, SWEEP_PER_STATE, SWEEP_RESERVE, SWEEP_ROUNDS, sweepBlobs,
} from "./usecase";

const sha = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const NOW = 10 * BLOB_GRACE_MS;

let refs: SqlBlobRefStore;
let writes: SqlAtomicWrites;
let storage: MemoryFileStorage;
let cache: MemoryKeyValue;
let projects: SqlProjectStore;
let sql: SqlClient;

beforeEach(() => {
  sql = createSqliteClient();
  refs = new SqlBlobRefStore(sql);
  writes = new SqlAtomicWrites(sql);
  projects = new SqlProjectStore(sql);
  storage = new MemoryFileStorage();
  cache = new MemoryKeyValue();
});

async function putObject(key: string, uploadedAt = NOW): Promise<void> {
  await storage.put(key, new Blob(["x"]).stream(), "application/octet-stream", 1);
  storage.setUploadedAt(key, uploadedAt);
}

async function exists(key: string): Promise<boolean> {
  return (await storage.head(key)) !== null;
}

function assetWith(id: string, blobKey: string): AssetMetadata {
  return { id, filename: "f", contentType: "t", size: 1, createdAt: 1, expiresAt: 0, blobKey };
}

const classicKey = (id: string) => ({ key: `assets/${id}/f`, rowId: id });

/** An asset row whose upload wrote a blob of `sha256`, object and all. */
async function store(id: string, sha256: string, scope = "w1"): Promise<BlobRefKey> {
  const ref = newBlobRef(scope, sha256);
  await refs.reserve(ref, NOW);
  await putObject(ref.key);
  await writes.createAsset({ asset: assetWith(id, ref.key), original: { kind: "written", ref } });
  return ref;
}

const remove = (id: string) => writes.deleteAsset({ asset: assetWith(id, ""), cleanupPrefix: `assets/${id}/` });

const sweep = (now = NOW, budget = new SubrequestBudget(1000)) => sweepBlobs({ blobRefs: refs, storage, cache }, budget, now);

describe("blobScopeFor", () => {
  test("follows the project's workspace, falls back to p_{id}, and is the session's own demo scope without a project", async () => {
    await projects.save({ id: "p1", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u", workspaceId: "w1" });
    await projects.save({ id: "p2", name: "p", createdAt: 1, updatedAt: 1, ownerId: "u" });
    expect(await blobScopeFor(projects, "p1", "0123456789abcdef")).toBe("w1");
    expect(await blobScopeFor(projects, "p2")).toBe("p_p2");
    expect(await blobScopeFor(projects, null, "0123456789abcdef")).toBe("_demo_0123456789abcdef");
    expect(await blobScopeFor(projects, undefined, "fedcba9876543210")).toBe("_demo_fedcba9876543210");
    expect(await blobScopeFor(projects, null)).toBeNull();
  });
});

describe("placement", () => {
  const place = (scope: string | null, sha256: string | undefined, id = "a") => placeDirectUpload({ refs, scope }, sha256, classicKey(id), NOW);

  test("with nothing to share, the upload gets a key of its own, reserved before it is written", async () => {
    const undeclared = await place("w1", undefined, "a");
    const unscoped = await place(null, sha(1), "b");
    expect([undeclared, unscoped]).toEqual([{ kind: "classic", key: "assets/a/f" }, { kind: "classic", key: "assets/b/f" }]);
    const declared = await place("w1", sha(1), "c");
    expect(declared).toMatchObject({ kind: "written", ref: { scope: "w1", sha256: sha(1) } });
    for (const p of [undeclared, unscoped, declared]) expect(await refs.find(placementKey(p))).toMatchObject({ state: "uploading" });
  });

  test("two uploads of the same content at once store two objects", async () => {
    const [one, two] = [await place("w1", sha(1)), await place("w1", sha(1))];
    expect([one.kind, two.kind]).toEqual(["written", "written"]);
    expect(placementKey(one)).not.toBe(placementKey(two));
  });

  test("a referenced blob is shared, in its own scope only", async () => {
    const ref = await store("a1", sha(20));
    expect(await place("w1", sha(20))).toEqual({ kind: "shared", ref, reservation: expect.any(String) });
    expect(await place("w2", sha(20))).toMatchObject({ kind: "written", ref: { scope: "w2" } });
    expect(await place("_demo_aaaaaaaaaaaaaaaa", sha(20))).toMatchObject({ kind: "written" });
  });

  test("content a sweep is deleting is stored again, under a new key", async () => {
    const ref = await store("a1", sha(23));
    await remove("a1");
    await refs.markDeleting([ref.key], Number.MAX_SAFE_INTEGER, NOW);
    const placement = await place("w1", sha(23));
    expect(placement.kind).toBe("written");
    expect(placementKey(placement)).not.toBe(ref.key);
  });
});

describe("failed uploads", () => {
  const failed = new Error("D1 hiccup");

  test("sharingFailure: a blob that is not ready becomes BlobUnavailableError; anything else is passed through", async () => {
    const ref = await store("a1", sha(25));
    expect(await sharingFailure(refs, ref.key, failed)).toBe(failed);
    await remove("a1");
    expect(await sharingFailure(refs, ref.key, failed)).toBe(failed);
    await refs.markDeleting([ref.key], Number.MAX_SAFE_INTEGER, NOW);
    expect(await sharingFailure(refs, ref.key, failed)).toBeInstanceOf(BlobUnavailableError);
    expect(await sharingFailure(refs, "blobs/w1/none", failed)).toBeInstanceOf(BlobUnavailableError);
  });

  test("a row write that was applied, though it reported an error, keeps its bytes", async () => {
    const ref = await store("a1", sha(26));
    expect(await abandonUpload(refs, { kind: "written", ref }, "a1", failed)).toBe(failed);
    await sweep(NOW + 100 * BLOB_GRACE_MS);
    expect(await exists(ref.key)).toBe(true);
  });

  test("a row write that arrives after the upload was given up is refused, and the bytes go", async () => {
    const ref = newBlobRef("w1", sha(27));
    await refs.reserve(ref, NOW);
    await putObject(ref.key);
    await abandonUpload(refs, { kind: "written", ref }, "a1", failed);
    await expect(writes.createAsset({ asset: assetWith("a1", ref.key), original: { kind: "written", ref } })).rejects.toThrow();
    await sweep(Date.now() + 2 * BLOB_GRACE_MS);
    expect(await exists(ref.key)).toBe(false);
  });

  test("the row of a shared upload that was given up cannot arrive later either", async () => {
    await store("a1", sha(28));
    const placement = await placeDirectUpload({ refs, scope: "w1" }, sha(28), classicKey("a2"));
    if (placement.kind !== "shared") throw new Error(placement.kind);
    expect(await abandonUpload(refs, placement, "a2", failed)).toBe(failed);
    await expect(writes.createAsset({ asset: assetWith("a2", placement.ref.key), original: placement })).rejects.toThrow();
    await sweep(Date.now() + 2 * BLOB_GRACE_MS);
    expect(await refs.find(placement.ref.key)).toMatchObject({ refCount: 1 });
  });
});

describe("sweepBlobs: grace period", () => {
  test("an unreferenced blob survives the grace period and is deleted after it", async () => {
    const ref = await store("a1", sha(6));
    const zeroAt = Date.now();
    await remove("a1");

    expect((await sweep(zeroAt + BLOB_GRACE_MS - 1)).swept).toEqual([]);
    expect(await exists(ref.key)).toBe(true);

    expect((await sweep(zeroAt + BLOB_GRACE_MS + 1000)).swept).toEqual([ref.key]);
    expect(await exists(ref.key)).toBe(false);
    expect(await refs.find(ref.key)).toBeNull();
  });

  test("a referenced blob is never swept, however old", async () => {
    const ref = await store("a1", sha(7));
    expect((await sweep(Date.now() + 100 * BLOB_GRACE_MS)).swept).toEqual([]);
    expect(await exists(ref.key)).toBe(true);
  });

  test("a blob whose last reference went, and which an upload in flight takes up after the sweep listed it, keeps its object", async () => {
    const ref = await store("a1", sha(9));
    const original = await placeDirectUpload({ refs, scope: "w1" }, sha(9), classicKey("a2"), NOW);
    expect(original).toMatchObject({ kind: "shared", ref });
    await remove("a1");
    const list = refs.listSweepable.bind(refs);
    vi.spyOn(refs, "listSweepable").mockImplementationOnce(async (...args) => {
      const due = await list(...args);
      expect(due).toContainEqual({ key: ref.key, state: "ready" });
      await writes.createAsset({ asset: assetWith("a2", ref.key), original });
      return due;
    });
    expect((await sweep(Date.now() + 2 * BLOB_GRACE_MS)).swept).not.toContain(ref.key);
    expect(await exists(ref.key)).toBe(true);
    expect(await refs.find(ref.key)).toMatchObject({ state: "ready", refCount: 1 });
  });

  test("a classic object retired by adoption is deleted after the grace period; the blob stays", async () => {
    const blob = await store("a1", sha(14));
    await putObject("assets/a2/f");
    const since = Date.now();
    await writes.createAsset({
      asset: assetWith("a2", blob.key),
      original: { kind: "adopted", reserved: false, ref: blob, retire: { key: "assets/a2/f", since } },
    });

    expect((await sweep(since + BLOB_GRACE_MS - 1)).swept).toEqual([]);
    expect((await sweep(since + BLOB_GRACE_MS)).swept).toEqual(["assets/a2/f"]);
    expect(await exists("assets/a2/f")).toBe(false);
    expect(await refs.find("assets/a2/f")).toBeNull();
    expect(await exists(blob.key)).toBe(true);
    expect(await refs.find(blob.key)).toMatchObject({ refCount: 2 });
  });

  test("a sweep that stopped half way is finished by the next one", async () => {
    const ref = await store("a1", sha(8));
    await remove("a1");
    await refs.markDeleting([ref.key], Number.MAX_SAFE_INTEGER, NOW);
    expect((await sweep(0)).swept).toEqual([ref.key]);
    expect(await exists(ref.key)).toBe(false);
    expect(await refs.find(ref.key)).toBeNull();
  });

  test("any number of abandoned uploads leaves room for unreferenced blobs", async () => {
    const abandoned = (SWEEP_ROUNDS + 1) * SWEEP_PER_STATE;
    for (let i = 0; i < abandoned; i++) await refs.reserve(classicKey(`s${i}`), 0);
    const ref = await store("a1", sha(9));
    await remove("a1");
    await refs.giveUp(["assets/x/f"], "x", 1);
    const { swept } = await sweep(Date.now() + 2 * BLOB_GRACE_MS);
    expect(swept).toEqual(expect.arrayContaining([ref.key, "assets/x/f"]));
    expect(swept).toHaveLength(SWEEP_ROUNDS * SWEEP_PER_STATE + 2);
  });

  test("the share of a cleanup run kept for the sweep covers a full backlog", async () => {
    for (let i = 0; i < SWEEP_ROUNDS * SWEEP_PER_STATE; i++) await refs.reserve(classicKey(`s${i}`), 0);
    const { swept, budgetExhausted } = await sweep(NOW + 2 * BLOB_GRACE_MS, new SubrequestBudget(SWEEP_RESERVE));
    expect(swept).toHaveLength(SWEEP_ROUNDS * SWEEP_PER_STATE);
    expect(budgetExhausted).toBe(false);
  });

  test("an object the store refuses to delete stays on the list and holds up nothing else", async () => {
    const [stuck, other] = [await store("a1", sha(41)), await store("a2", sha(42))];
    await remove("a1");
    await remove("a2");
    const orphans = [newBlobRef("w1", sha(43)).key, newBlobRef("w1", sha(44)).key].sort();
    for (const key of orphans) await putObject(key, 0);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const del = storage.delete.bind(storage);
    const refuse = async (key: string) => {
      if (key === stuck.key || key === orphans[0]) throw new Error("locked");
      await del(key);
    };
    vi.spyOn(storage, "delete").mockImplementation(refuse);
    vi.spyOn(storage, "deleteMany").mockImplementation(async (keys) => { for (const key of keys) await refuse(key); });

    const result = await sweep(Date.now() + 2 * BLOB_GRACE_MS);
    expect(result).toMatchObject({ swept: [other.key], orphans: [orphans[1]] });
    expect(await refs.find(stuck.key)).toMatchObject({ state: "deleting" });
    vi.restoreAllMocks();
    expect((await sweep(Date.now() + 2 * BLOB_GRACE_MS)).swept).toEqual([stuck.key]);
    expect(await exists(stuck.key)).toBe(false);
  });

  test("a backlog of 450 objects goes in one run", async () => {
    for (let i = 0; i < 450; i++) await refs.reserve(classicKey(`s${i}`), 0);
    expect((await sweep()).swept).toHaveLength(450);
  });

  test("100 objects the store refuses to delete hide no other, and are tried once a run", async () => {
    const locked = Array.from({ length: 100 }, (_, i) => classicKey(`locked${i}`).key);
    await refs.giveUp([...locked, "assets/left/f"], "x", 1);
    await refs.markDeleting(locked, 1, 1);
    await refs.markDeleting(["assets/left/f"], 1, 2);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refuse = async (key: string) => { if (locked.includes(key)) throw new Error("locked"); };
    const one = vi.spyOn(storage, "delete").mockImplementation(refuse);
    vi.spyOn(storage, "deleteMany").mockImplementation(async (keys) => { for (const key of keys) await refuse(key); });

    expect((await sweep()).swept).toEqual(["assets/left/f"]);
    expect(one).toHaveBeenCalledTimes(locked.length);
    expect(await refs.find(locked[0])).toMatchObject({ state: "deleting" });
  });

  test("100 records with a wrong count hide no other", async () => {
    for (let i = 0; i < 100; i++) await store(`a${i}`, sha(i));
    await sql.execute("UPDATE blob_refs SET ref_count = 0, zero_since = 1");
    const due = await store("due", sha(200));
    await remove("due");
    await sql.execute("UPDATE blob_refs SET zero_since = 2 WHERE key = ?1", [due.key]);
    expect((await sweep()).swept).toEqual([due.key]);
    expect(await refs.find(due.key)).toBeNull();
  });
});

describe("deletes that arrive late (ADR-017 §5)", () => {
  test("a stalled sweep's delete cannot reach bytes uploaded since", async () => {
    const old = await store("a1", sha(30));
    await remove("a1");
    // The first sweep stalls in its delete; a second one finishes the job.
    let release = () => {};
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    const del = storage.delete.bind(storage);
    vi.spyOn(storage, "deleteMany").mockImplementationOnce(async (keys) => { await stalled; for (const key of keys) await del(key); });
    const later = Date.now() + 2 * BLOB_GRACE_MS;
    const first = sweep(later);
    await vi.waitFor(async () => expect(await refs.find(old.key)).toMatchObject({ state: "deleting" }));
    await sweep(later);
    expect(await refs.find(old.key)).toBeNull();

    // The same content is uploaded again, and only then does the first delete land.
    const placement = await placeDirectUpload({ refs, scope: "w1" }, sha(30), classicKey("a2"));
    if (placement.kind !== "written") throw new Error(placement.kind);
    await putObject(placement.ref.key);
    await writes.createAsset({ asset: assetWith("a2", placement.ref.key), original: placement });
    release();
    await first;

    expect(await exists(placement.ref.key)).toBe(true);
    expect(await refs.find(placement.ref.key)).toMatchObject({ state: "ready", refCount: 1 });
  });

  test("an upload that finishes after its reservation was swept is refused, and leaves nothing", async () => {
    for (const sha256 of [sha(31), undefined]) {
      const placement = await placeDirectUpload({ refs, scope: "w1" }, sha256, classicKey("a1"), NOW);
      const key = placementKey(placement);
      await sweep(NOW + BLOB_GRACE_MS);
      await putObject(key);
      const row = { ...assetWith("a1", key), blobKey: placement.kind === "classic" ? undefined : key };
      const error = await writes.createAsset({ asset: row, original: placement }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      await abandonUpload(refs, placement, "a1", error);
      await sweep(Date.now() + 2 * BLOB_GRACE_MS);
      expect(await exists(key)).toBe(false);
      expect(await refs.find(key)).toBeNull();
    }
  });

  test("a put that reports an error once its reservation was swept, and lands later, is swept too", async () => {
    const put = storage.put.bind(storage);
    vi.spyOn(storage, "put").mockImplementationOnce(async () => {
      expect((await sweep(NOW + 2 * BLOB_GRACE_MS)).swept).toEqual(["assets/a1/f"]);
      throw new Error("no answer");
    });
    await expect(storeDirectUpload(storage, { refs, scope: null }, {
      body: new Blob(["x"]).stream(), size: 1, contentType: "t",
    }, classicKey("a1"), NOW)).rejects.toThrow("no answer");
    await put("assets/a1/f", new Blob(["x"]).stream(), "t", 1);

    await sweep(Date.now() + 2 * BLOB_GRACE_MS);
    expect(await exists("assets/a1/f")).toBe(false);
  });
});

const REFUSED = { key: `blobs/w1/${"c".repeat(64)}/refused`, scope: "w1", sha256: "c".repeat(64) };

describe("sweepBlobs: orphan reconciliation", () => {
  test("a store that refuses the listing does not fail the sweep, which still deletes what is due", async () => {
    await refs.reserve(REFUSED, 1);
    await storage.put(REFUSED.key, new Blob(["x"]).stream(), "text/plain", 1);
    vi.spyOn(storage, "list").mockRejectedValue(new Error("AccessDenied"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sweep()).toEqual({ swept: [REFUSED.key], orphans: [], budgetExhausted: false });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("could not list blobs/"), expect.any(Error));
    error.mockRestore();
  });

  test("deletes an object with no row once it is older than the grace period, and nothing else", async () => {
    const oldOrphan = newBlobRef("w1", sha(11)).key;
    const freshOrphan = newBlobRef("w1", sha(12)).key;
    await putObject(oldOrphan, NOW - BLOB_GRACE_MS - 1);
    await putObject(freshOrphan, NOW - 1000);
    const tracked = await store("a1", sha(13));
    storage.setUploadedAt(tracked.key, 0);

    const result = await sweep();
    expect(result.orphans).toEqual([oldOrphan]);
    expect(await exists(oldOrphan)).toBe(false);
    expect(await exists(freshOrphan)).toBe(true);
    expect(await exists(tracked.key)).toBe(true);
  });

  test("lists one bounded page per tick and resumes from the stored cursor", async () => {
    const total = ORPHAN_PAGE_SIZE + 5;
    for (let i = 0; i < total; i++) await putObject(newBlobRef("w1", sha(i % 256)).key, 0);

    const first = await sweep();
    expect(first.orphans).toHaveLength(ORPHAN_PAGE_SIZE);
    expect(await cache.get(ORPHAN_CURSOR_KEY)).not.toBeNull();

    const second = await sweep();
    expect(second.orphans).toHaveLength(5);
    // The listing reached its end: the next tick starts over.
    expect(await cache.get(ORPHAN_CURSOR_KEY)).toBeNull();
    expect((await storage.list("blobs/")).keys).toEqual([]);
  });

  test("stops when the budget runs out and keeps its place", async () => {
    for (let i = 0; i < 10; i++) await putObject(newBlobRef("w1", sha(100 + i)).key, 0);
    const result = await sweep(NOW, new SubrequestBudget(20));
    expect(result.budgetExhausted).toBe(true);
    expect(result.orphans.length).toBeLessThan(10);
    expect(await cache.get(ORPHAN_CURSOR_KEY)).toBeNull();

    const rest = await sweep();
    expect(result.orphans.length + rest.orphans.length).toBe(10);
  });
});

describe("deleting what arrives after a delete", () => {
  const OVER = NOW + 2 * 3600_000;
  async function deletedEarly(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const { key, rowId } = classicKey(`s${i}`);
      await refs.reserve({ key, rowId }, NOW + i);
      await refs.giveUp([key], rowId, NOW - 1);
      await putObject(key);
    }
  }
  const left = async () => (await storage.list("assets/")).keys.length;

  test("a run takes 50 with three calls, and the next one the rest", async () => {
    await deletedEarly(60);
    const budget = new SubrequestBudget(1000);
    expect(await deleteResent({ blobRefs: refs, storage }, budget, OVER)).toBe(50);
    expect([await left(), budget.spent]).toEqual([10, 3]);
    expect(await deleteResent({ blobRefs: refs, storage }, budget, OVER)).toBe(10);
    expect(await left()).toBe(0);
  });

  test("keys that the store refuses do not keep the others from their turn", async () => {
    await deletedEarly(60);
    for (const method of ["warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
    vi.spyOn(storage, "deleteMany").mockRejectedValue(new Error("503"));
    const del = storage.delete.bind(storage);
    vi.spyOn(storage, "delete").mockImplementation(async (key) => {
      if (Number(key.split("/")[1]!.slice(1)) < 50) throw new Error("locked");
      await del(key);
    });
    for (let run = 0; run < 20; run++) await deleteResent({ blobRefs: refs, storage }, new SubrequestBudget(1000), OVER);
    expect(await left()).toBe(50);
    vi.restoreAllMocks();
  });

  test("the share kept for it covers a few when the store does not delete many together, and one that it refuses is tried again", async () => {
    await deletedEarly(7);
    for (const method of ["warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
    vi.spyOn(storage, "deleteMany").mockRejectedValue(new Error("503"));
    vi.spyOn(storage, "delete").mockRejectedValueOnce(new Error("locked"));
    const run = async (calls: number) => {
      const budget = new SubrequestBudget(calls);
      return [await deleteResent({ blobRefs: refs, storage }, budget, OVER), budget.spent];
    };
    expect(await run(RESENT_RESERVE)).toEqual([4, RESENT_RESERVE]);
    expect(await run(1)).toEqual([0, 1]);
    expect(await run(2)).toEqual([0, 1]);
    expect(await refs.listResent(OVER, 10)).toHaveLength(3);
    expect(await run(RESENT_RESERVE)).toEqual([3, 6]);
    expect(await left()).toBe(0);
    vi.restoreAllMocks();
  });
});
