// The script against the two databases Serve runs on: a SQLite file, and a
// local D1 through wrangler.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { API, bearer, assertion, compatFixture, keyFor, onApi } from "../adapters/memory/gcs-fixture";
import { s3Fixture } from "../adapters/memory/s3-fixture";
import { createSqliteClient } from "../adapters/memory/sqlite-node";
import { SqlCompatStore } from "../adapters/sql/compat";
import { SqlProjectStore } from "../adapters/sql/stores";
import type { MemoryCompatStore } from "../adapters/memory/compat";
import { execute, listKeys, parseCommand } from "./revoke-service-keys";
import { openDatabase, UsageError, type Database, type Run } from "./operator-database";

const run = promisify(execFile);
const dir = mkdtempSync(join(tmpdir(), "revoke-service-keys-"));
afterAll(() => rmSync(dir, { recursive: true }));

const WORKSPACE = { kind: "workspace", id: "ws'1" } as const;
const NOW = Date.UTC(2026, 0, 2);

const SEED = [
  `INSERT INTO projects (id, name, owner_id, workspace_id, created_at, updated_at) VALUES
     ('p1', 'One', 'u', 'ws''1', 0, 0), ('p2', 'Two', 'u', 'ws''1', 0, 0), ('p3', 'Other', 'u', 'ws2', 0, 0), ('p4', 'Alone', 'u', NULL, 0, 0)`,
  `INSERT INTO compat_credentials (id, project_id, bucket, role, client_email, public_jwk, label, created_by, created_at, revoked_at) VALUES
     ('k1', 'p1', 'b1', 'editor', 'k1@x', '{"n":"key-material"}', 'ci' || char(27) || '[2J', 'u', 1, NULL),
     ('k2', 'p2', 'b2', 'viewer', 'k2@x', '{"n":"key-material"}', NULL, 'u', 2, NULL),
     ('k3', 'p2', 'b2', 'viewer', 'k3@x', '{"n":"key-material"}', NULL, 'u', 3, 5),
     ('k4', 'p3', 'b3', 'editor', 'k4@x', '{"n":"key-material"}', NULL, 'u', 4, NULL),
     ('k5', 'p4', 'b4', 'editor', 'k5@x', '{"n":"key-material"}', NULL, 'u', 5, NULL)`,
  `INSERT INTO compat_access_keys (access_key_id, project_id, bucket, role, secret, key_ring_id, label, created_by, created_at, revoked_at) VALUES
     ('s1', 'p1', 'b1', 'viewer', 'key-material', 'ring', NULL, 'u', 1, NULL),
     ('s2', 'p2', 'b2', 'editor', 'key-material', 'ring', NULL, 'u', 2, 6),
     ('s3', 'p3', 'b3', 'editor', 'key-material', 'ring', NULL, 'u', 3, NULL),
     ('s4', 'p4', 'b4', 'editor', 'key-material', 'ring', NULL, 'u', 4, NULL)`,
];

const databases: Record<"Node" | "D1", Database> = {
  Node: { kind: "sqlite", file: join(dir, "serve.sqlite") },
  D1: { kind: "d1", name: "reearth-serve", remote: false, persistTo: join(dir, "d1") },
};

describe.each(["Node", "D1"] as const)("on %s", (name) => {
  let sql: Run;
  const states = async () => Object.fromEntries((await sql(
    "SELECT id, revoked_at FROM compat_credentials UNION ALL SELECT access_key_id, revoked_at FROM compat_access_keys",
  )).map((r) => [r.id, r.revoked_at]));

  beforeAll(async () => {
    if (name === "Node") createSqliteClient(join(dir, "serve.sqlite"));
    else await run("node_modules/.bin/wrangler", ["d1", "migrations", "apply", "reearth-serve", "--local", "--persist-to", join(dir, "d1")]);
    sql = await openDatabase(databases[name], true);
    for (const statement of SEED) await sql(statement);
  }, 60_000);

  test("lists by default, revokes on request, and changes nothing the second time", async () => {
    const before = { k1: null, k2: null, k3: 5, k4: null, k5: null, s1: null, s2: 6, s3: null, s4: null };
    const listed = (await execute(await openDatabase(databases[name], false), { target: WORKSPACE, revoke: false }, NOW)).join("\n");
    expect(listed).toContain("5, of which 3 active");
    expect(listed).toContain("--revoke would revoke 3. Nothing was changed.");
    for (const shown of ['"k1"  gcs', '"k2"  gcs', '"k3"  gcs', '"s1"  s3', '"s2"  s3', '"One"', '"Two"']) expect(listed).toContain(shown);
    for (const hidden of ["k4", "k5", "s3\"", "s4", "key-material", "@x", "\u001b"]) expect(listed).not.toContain(hidden);
    expect(await states()).toEqual(before);

    const revoked = await execute(sql, { target: WORKSPACE, revoke: true }, NOW);
    expect(revoked.at(-1)).toBe("Revoked now: 3. Revoked before: 2. Active: 0.");
    expect(await states()).toEqual({ ...before, k1: NOW, k2: NOW, s1: NOW });

    const again = await execute(sql, { target: WORKSPACE, revoke: true }, NOW + 1);
    expect(again.at(-1)).toBe("Revoked now: 0. Revoked before: 5. Active: 0.");
    expect(await states()).toEqual({ ...before, k1: NOW, k2: NOW, s1: NOW });

    await execute(sql, { target: { kind: "key", id: "k5" }, revoke: true }, NOW);
    await execute(sql, { target: { kind: "key", id: "s4" }, revoke: true }, NOW);
    expect(await states()).toEqual({ ...before, k1: NOW, k2: NOW, s1: NOW, k5: NOW, s4: NOW });
  }, 60_000);
});

test("a revoked key is refused by the storage API", async () => {
  const file = join(dir, "app.sqlite");
  const client = createSqliteClient(file);
  await new SqlProjectStore(client).save({ id: "p1", name: "P", ownerId: "u1", workspaceId: "ws1", createdAt: 0, updatedAt: 0 });
  const compat = new SqlCompatStore(client);
  const f = await compatFixture();
  const app = { ...f, compat: compat as unknown as MemoryCompatStore };
  await compat.insertBucket((await f.compat.findBucket("media" as never))!);
  const key = await keyFor(app, "editor");
  f.compat.findCredential = (id) => compat.findCredential(id);
  const list = async () => (await onApi(f, "/storage/v1/b/media/o", { headers: bearer(await assertion(key, `${API}/`)) })).status;
  expect(await list()).toBe(200);
  await execute(await openDatabase({ kind: "sqlite", file }, true), { target: { kind: "workspace", id: "ws1" }, revoke: true }, NOW);
  expect(await list()).toBe(401);
});

test("a revoked access key is refused by the S3 API", async () => {
  const file = join(dir, "s3.sqlite");
  const client = createSqliteClient(file);
  await new SqlProjectStore(client).save({ id: "p1", name: "P", ownerId: "u1", workspaceId: "ws1", createdAt: 0, updatedAt: 0 });
  const compat = new SqlCompatStore(client);
  const f = await s3Fixture();
  await compat.insertBucket((await f.compat.findBucket("media" as never))!);
  f.compat.accessKeys.insert = (key) => compat.accessKeys.insert(key);
  f.compat.accessKeys.find = (id) => compat.accessKeys.find(id);
  const key = await f.keyFor();
  const list = async () => (await f.send("GET", "/media?list-type=2", {}, key)).status;
  expect(await list()).toBe(200);
  await execute(await openDatabase({ kind: "sqlite", file }, true), { target: { kind: "workspace", id: "ws1" }, revoke: true }, NOW);
  expect(await list()).toBe(403);
});

test("a database without the table of S3 keys is refused before anything changes", async () => {
  const file = join(dir, "old.sqlite");
  createSqliteClient(file);
  const sql = await openDatabase({ kind: "sqlite", file }, true);
  for (const statement of SEED.slice(0, 2)) await sql(statement);
  await sql("DROP TABLE compat_access_keys");
  await expect(execute(sql, { target: WORKSPACE, revoke: true }, NOW)).rejects.toThrow("no such table: compat_access_keys");
  expect(await sql("SELECT id FROM compat_credentials WHERE revoked_at IS NOT NULL")).toEqual([{ id: "k3" }]);
});

test("a revoke that stops between the two kinds says so", async () => {
  const row = { id: "k", protocol: "gcs", label: null, role: "editor", bucket: "b", project_id: "p", project_name: "P", workspace_id: "w", revoked_at: null };
  const failing = (table: string): Run => async (sql) => { if (sql.startsWith(`UPDATE ${table}`)) throw new Error("no answer"); return [row]; };
  const revoke = (run: Run) => execute(run, { target: WORKSPACE, revoke: true }, NOW);
  await expect(revoke(failing("compat_access_keys"))).rejects.toThrow("Revoked 1, but the s3 keys may still be active. Run it again. no answer");
  await expect(revoke(failing("compat_credentials"))).rejects.toThrow("Revoked 0, but the gcs and s3 keys may still be active. Run it again. no answer");
});

test("a key issued during a revoke is reported, not passed over", async () => {
  const row = { id: "k", label: null, role: "editor", bucket: "b", project_id: "p", project_name: "P", workspace_id: "w", revoked_at: null };
  await expect(execute(async () => [row], { target: WORKSPACE, revoke: true }, NOW)).rejects.toThrow("Run it again");
});

test("an id that is not in the database is an error, and a workspace without keys is not", async () => {
  const client = createSqliteClient(join(dir, "empty.sqlite"));
  await new SqlProjectStore(client).save({ id: "p1", name: "P", ownerId: "u1", workspaceId: "ws1", createdAt: 0, updatedAt: 0 });
  const sql = await openDatabase({ kind: "sqlite", file: join(dir, "empty.sqlite") }, true);
  const revoke = (kind: "workspace" | "key", id: string) => execute(sql, { target: { kind, id }, revoke: true }, NOW);
  await expect(revoke("key", "K1")).rejects.toThrow('There is no key "K1"');
  await expect(revoke("workspace", "WS1")).rejects.toThrow('No project of workspace "WS1"');
  expect(await revoke("workspace", "ws1")).toEqual([expect.stringContaining("have no service keys")]);
});

test("a check that fails after the revoke says what was revoked", async () => {
  const row = { id: "k", label: null, role: "editor", bucket: "b", project_id: "p", project_name: "P", workspace_id: "w", revoked_at: null };
  let calls = 0;
  const run: Run = async () => { if (++calls === 4) throw new Error("no answer"); return [row]; };
  await expect(execute(run, { target: WORKSPACE, revoke: true }, NOW)).rejects.toThrow("Revoked 2, but could not check the result. Run it again. no answer");
});

test("a missing database file is an error, and is not created", async () => {
  await expect(openDatabase({ kind: "sqlite", file: join(dir, "none.sqlite") }, true)).rejects.toThrow("There is no database file");
});

test("a listing cannot write", async () => {
  createSqliteClient(join(dir, "read.sqlite"));
  const sql = await openDatabase({ kind: "sqlite", file: join(dir, "read.sqlite") }, false);
  expect(await listKeys(sql, WORKSPACE)).toEqual([]);
  await expect(sql("DELETE FROM compat_credentials")).rejects.toThrow("readonly");
});

describe("the arguments", () => {
  test.each([
    [[]],
    [["--sqlite", "f"]],
    [["--workspace", "w"]],
    [["--sqlite", "f", "--workspace", "w", "--key", "k"]],
    [["--sqlite", "f", "--workspace", ""]],
    [["--sqlite", "f", "--workspace", "w\n"]],
    [["--sqlite", "f", "--d1", "d", "--local", "--key", "k"]],
    [["--sqlite", "f", "--remote", "--key", "k"]],
    [["--d1", "d", "--key", "k"]],
    [["--d1", "d", "--local", "--remote", "--key", "k"]],
    [["--d1", "d", "--remote", "--persist-to", "x", "--key", "k"]],
    [["--d1", "--local", "--key", "k"]],
    [["--sqlite", "f", "--key", "k", "extra"]],
    [["--sqlite", "f", "--key", "k", "--all"]],
    [["--sqlite", "f", "--workspace", "w1", "--workspace", "w2"]],
  ])("%j are refused", (argv) => {
    expect(() => parseCommand(argv)).toThrow(UsageError);
  });

  test("revoking has to be asked for", () => {
    expect(parseCommand(["--sqlite", "f", "--key", "k"])).toEqual({ database: { kind: "sqlite", file: "f" }, target: { kind: "key", id: "k" }, revoke: false });
    expect(parseCommand(["--d1", "d", "--remote", "--workspace", "w", "--revoke"])).toMatchObject({ database: { kind: "d1", remote: true }, revoke: true });
  });
});
