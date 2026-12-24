// `uploadAsset` and `uploadVersion` when the row write commits and then
// reports an error: whichever way the caller finds out about the row, a live
// row keeps its bytes.
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createSqliteClient } from "../../../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../../../adapters/memory/storage";
import { SqlBlobRefStore } from "../../../adapters/sql/blob-refs";
import { SqlMetadataStore, SqlProjectStore, SqlVersionStore } from "../../../adapters/sql/stores";
import { SqlAtomicWrites } from "../../../adapters/sql/writes";
import { originalKey } from "../../blob/model";
import type { AssetMetadata } from "../model";
import type { RowCheck } from "./shared";
import { uploadAsset } from "./upload";
import { uploadVersion } from "./upload-version";

const asset: AssetMetadata = { id: "a1", filename: "f", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 0 };
const file = () => ({ name: "f.txt", type: "text/plain", body: new Blob(["live bytes"]).stream(), size: 10 });

const down = async () => { throw new Error("database unavailable"); };

let storage: MemoryFileStorage;
let metadata: SqlMetadataStore;
let versions: SqlVersionStore;
let refs: SqlBlobRefStore;
let writes: SqlAtomicWrites;
let committed: boolean;
let blind: boolean;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const sql = createSqliteClient();
  await new SqlProjectStore(sql).save({ id: "p1", name: "P", ownerId: "u1", createdAt: 0, updatedAt: 0 });
  [storage, metadata, versions, refs] = [new MemoryFileStorage(), new SqlMetadataStore(sql), new SqlVersionStore(sql), new SqlBlobRefStore(sql)];
  const real = new SqlAtomicWrites(sql);
  [committed, blind] = [true, false];
  const loses = <A, R>(write: (input: A) => Promise<R>) => async (input: A): Promise<R> => {
    if (committed) await write(input);
    if (blind) {
      vi.spyOn(refs, "giveUp").mockImplementation(down);
      vi.spyOn(refs, "find").mockImplementation(down);
      vi.spyOn(metadata, "find").mockImplementation(down);
    }
    throw new Error("answer lost");
  };
  writes = Object.assign(Object.create(real) as SqlAtomicWrites, {
    createAsset: loses(real.createAsset.bind(real)), createVersion: loses(real.createVersion.bind(real)),
  });
  await metadata.save(asset, 0);
});

/** Every way a caller can tell the upload how to find out about its row. */
const CHECKS: Record<string, (id: string, find: () => Promise<unknown>) => RowCheck<never>> = {
  "the ledger, with a scope": () => ({ blob: { refs, scope: "w1" } }),
  "the ledger, without a scope": () => ({ blob: { refs, scope: null } }),
  "a lookup": (_id, find) => ({ written: { applied: async () => (await find()) !== null } }),
};

const create = (check: RowCheck<never>) =>
  uploadAsset(writes, storage, file(), 60, "https://x", { id: "new", projectId: "p1", access: "unset", ...check });
const addVersion = (check: RowCheck<never>) =>
  uploadVersion(metadata, writes, storage, "a1", file(), "https://x", { versionId: "new", ...check });

describe.each(Object.keys(CHECKS))("checked through %s", (name) => {
  test.each([["asset", false], ["asset", true], ["version", false], ["version", true]])("a committed %s keeps its bytes (lookup fails: %s)", async (kind, fails) => {
    blind = fails;
    const store = kind === "asset" ? metadata : versions;
    const check = CHECKS[name]("new", fails ? down : () => store.find("new"));
    await expect(kind === "asset" ? create(check) : addVersion(check)).rejects.toThrow("answer lost");
    vi.restoreAllMocks();
    const row = (await store.find("new"))!;
    expect(await storage.head(originalKey(row))).not.toBeNull();
  });
});

test("without a ledger, the bytes of a row that is not there are deleted, and kept when that is unknown", async () => {
  committed = false;
  await expect(create({ written: { applied: down } })).rejects.toThrow("answer lost");
  expect((await storage.list("assets/new/")).keys).toEqual(["assets/new/f.txt"]);
  await expect(create({ written: { applied: async () => false } })).rejects.toThrow("answer lost");
  expect((await storage.list("assets/new/")).keys).toEqual([]);
});

test("with the ledger, nothing is deleted inline: a row that is not there yet may still arrive", async () => {
  committed = false;
  await expect(create({ blob: { refs, scope: null } })).rejects.toThrow("answer lost");
  expect(await storage.head("assets/new/f.txt")).not.toBeNull();
  expect(await refs.find("assets/new/f.txt")).toMatchObject({ state: "retired" });
});

test("a call that names no check does not compile, and deletes nothing", async () => {
  // @ts-expect-error one of `blob`, `publish` and `written` is required
  await expect(uploadAsset(writes, storage, file(), 60, "https://x", { id: "new", access: "unset" })).rejects.toThrow();
  // @ts-expect-error as above
  await expect(uploadVersion(metadata, writes, storage, "a1", file(), "https://x", { versionId: "new" })).rejects.toThrow();
  expect((await storage.list("assets/")).keys.sort()).toEqual(["assets/a1/v/new/f.txt", "assets/new/f.txt"]);
});
