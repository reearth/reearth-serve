import { paginationQuerySchema } from "../../shared/openapi";
// The repository layer, exercised against a real SQLite engine
// (`adapters/memory/sqlite-node.ts`) instead of a hand-written D1 mock. The SQL is
// the same string the Worker sends to D1, so a syntax or column mistake fails
// here rather than in production (ADR-012 §3).
import { describe, expect, test, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { createSqliteClient, DOMAIN_MIGRATIONS, NodeSqlClient } from "../memory/sqlite-node";
import { readMigrations } from "./ledger";
import { SqlMemberStore } from "./members";
import type { SqlClient, SqlValue } from "../../core/sql/port";
import {
  SqlCleanupPendingStore,
  SqlJobStore,
  SqlMetadataStore,
  SqlProjectStore,
  SqlStorageUsageStore,
  SqlVersionStore,
  SqlWorkspaceStore,
} from "./stores";
import type { AssetMetadata } from "../../core/asset/model";
import type { Job, JobType } from "../../core/job/model";
import { toJobResponse } from "../../core/job/response";
import { MAX_RETRIES } from "../../core/job/retry-budget";
import type { Member } from "../../core/member/model";
import type { Role } from "../../shared/api";

function db(): SqlClient {
  return createSqliteClient();
}

const asset = (over: Partial<AssetMetadata> = {}): AssetMetadata => ({
  id: "a1",
  filename: "test.bin",
  contentType: "application/octet-stream",
  size: 100,
  createdAt: 1000,
  expiresAt: 2000,
  ...over,
});

const job = (over: Partial<Job> = {}): Job => ({
  id: "j1",
  assetId: "a1",
  type: "archive-extraction",
  status: "pending",
  createdAt: 100,
  updatedAt: 100,
  ...over,
});

const member = (userId: string, role: Role, over: Partial<Member> = {}): Required<Member> => ({
  workspaceId: "w", userId, role, createdAt: 1, updatedAt: 1, ...over,
});

async function seed(sql: SqlClient, ...members: Required<Member>[]): Promise<void> {
  await sql.batch(members.map((m) => ({
    sql: "INSERT INTO members (workspace_id, user_id, role, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)",
    args: [m.workspaceId, m.userId, m.role, m.createdAt, m.updatedAt],
  })));
}

async function memberStore(...members: Required<Member>[]): Promise<SqlMemberStore> {
  const sql = db();
  await seed(sql, ...members);
  return new SqlMemberStore(sql, null);
}

describe("SqlWorkspaceStore", () => {
  const workspace = (id: string) => ({ id, name: `Name of ${id}`, createdAt: 100, updatedAt: 200 });
  const stored = async (sql: SqlClient, id: string) => [
    await new SqlWorkspaceStore(sql).find(id), (await new SqlMemberStore(sql, null).list(id, { limit: 200 })).members, await new SqlStorageUsageStore(sql).get(`workspace:${id}`),
  ];

  test("create, find", async () => {
    const sql = db();
    const store = new SqlWorkspaceStore(sql);
    const members = new SqlMemberStore(sql, null);
    await store.create(workspace("ws1"), "u1");
    expect(await store.find("ws1")).toEqual(workspace("ws1"));
    expect((await members.list("ws1", { limit: 200 })).members).toEqual([member("u1", "owner", { workspaceId: "ws1", createdAt: 100, updatedAt: 200 })]);
    expect(await store.find("nope")).toBeNull();
  });

  test("a workspace is deleted with its members and usage, by a caller who has the role, once it has no project", async () => {
    const sql = db();
    const store = new SqlWorkspaceStore(sql);
    const projects = new SqlProjectStore(sql);
    const usage = new SqlStorageUsageStore(sql);
    for (const [id, owner] of [["w", "a"], ["other", "x"]]) {
      await store.create(workspace(id), owner);
      await usage.increment(`workspace:${id}`, 10, 1);
    }
    await seed(sql, member("e", "editor"));
    await projects.save({ id: "p", name: "P", createdAt: 1, updatedAt: 1, ownerId: "a", workspaceId: "w" });
    const [before, other] = [await stored(sql, "w"), await stored(sql, "other")];

    expect(await store.delete("w", member("a", "owner"))).toBe("has_projects");
    await projects.delete("p");
    for (const caller of ["gone", "e", "x"]) expect(await store.delete("w", member(caller, "owner"))).toBe("changed");
    expect(await stored(sql, "w")).toEqual(before);

    expect(await store.delete("w", member("a", "owner"))).toBe("deleted");
    expect(await stored(sql, "w")).toEqual([null, [], null]);
    expect(await store.delete("w", member("a", "owner"))).toBe("not_found");
    expect(await stored(sql, "other")).toEqual(other);
  });

  test("a deletion leaves members, usage and projects alone when the workspace does not exist", async () => {
    const sql = db();
    await seed(sql, member("a", "owner"), member("e", "editor"));
    await new SqlStorageUsageStore(sql).increment("workspace:w", 10, 1);
    const before = await stored(sql, "w");
    const projects = new SqlProjectStore(sql);
    for (const withProject of [false, true]) {
      if (withProject) await projects.save({ id: "p", name: "P", createdAt: 1, updatedAt: 1, ownerId: "a", workspaceId: "w" });
      expect(await new SqlWorkspaceStore(sql).delete("w", member("a", "owner"))).toBe("not_found");
      expect(await stored(sql, "w")).toEqual(before);
    }
    expect(await projects.find("p")).not.toBeNull();
  });

  test("a workspace that exists already keeps its name and members", async () => {
    const sql = db();
    const store = new SqlWorkspaceStore(sql);
    await store.create(workspace("w"), "a");
    await expect(store.create({ ...workspace("w"), name: "Other" }, "b")).rejects.toThrow(/UNIQUE constraint failed/);
    expect(await store.find("w")).toEqual(workspace("w"));
    expect((await new SqlMemberStore(sql, null).list("w", { limit: 200 })).members.map((m) => m.userId)).toEqual(["a"]);
  });

  test("a workspace is not created over a membership that exists already", async () => {
    const sql = db();
    const store = new SqlWorkspaceStore(sql);
    await seed(sql, member("a", "editor"));
    await expect(store.create(workspace("w"), "a")).rejects.toThrow(/UNIQUE constraint failed/);
    expect(await store.find("w")).toBeNull();
    expect((await new SqlMemberStore(sql, null).list("w", { limit: 200 })).members).toEqual([member("a", "editor")]);
  });

  test("findMany reads the ones that exist, each once", async () => {
    const store = new SqlWorkspaceStore(db());
    for (const id of ["ws1", "ws2", "ws3"]) await store.create(workspace(id), "u1");
    expect((await store.findMany(["ws3", "nope", "ws1", "ws3"])).map((ws) => ws.id).sort()).toEqual(["ws1", "ws3"]);
    expect(await store.findMany([])).toEqual([]);
  });
});

describe("SqlMemberStore", () => {
  const [a, b, c] = ["a", "b", "c"].map((userId) => member(userId, "owner"));
  const editor = member("e", "editor");
  const byUser = async (store: SqlMemberStore, workspaceId: string) =>
    (await store.list(workspaceId, { limit: 200 })).members.sort((m, n) => m.userId.localeCompare(n.userId));

  test("an addition leaves a membership that exists already alone", async () => {
    const store = await memberStore(a, b);
    expect(await store.insert(member("b", "editor"), a)).toBe("already_exists");
    expect(await byUser(store, "w")).toEqual([a, b]);
  });

  test.each([
    ["remove", "remove"],
    ["demote", "demote"],
    ["remove", "demote"],
  ])("concurrent %s and %s leave one owner", async (first, second) => {
    for (const { by, refusal } of [{ by: [a, b], refusal: "last_owner" }, { by: [b, a], refusal: "changed" }]) {
      const store = await memberStore(a, b);
      const change = (target: Member, caller: Member, action: string) => action === "remove"
        ? store.remove(target, caller)
        : store.updateRole(target, "editor", caller);
      const results = await Promise.all([change(a, by[0], first), change(b, by[1], second)]);
      expect(results.filter(r => r === refusal)).toHaveLength(1);
      expect((await store.list("w", { limit: 200 })).members.filter(m => m.role === "owner")).toHaveLength(1);
    }
  });

  test("only an owner in the same workspace counts", async () => {
    const elsewhere = [member("a", "viewer", { workspaceId: "other" }), member("c", "owner", { workspaceId: "other" })];
    const store = await memberStore(a, member("b", "editor"), ...elsewhere);

    expect(await store.remove(a, a)).toBe("last_owner");
    expect(await store.updateRole(a, "admin", a)).toBe("last_owner");
    expect(await store.remove(c, a)).toBe("not_found");
    expect(await store.updateRole(c, "editor", a)).toBe("not_found");
    expect(await byUser(store, "w")).toEqual([a, member("b", "editor")]);
    expect(await byUser(store, "other")).toEqual(elsewhere);
  });

  test("a change reaches one member of one workspace", async () => {
    const elsewhere = [member("a", "owner", { workspaceId: "other" }), member("b", "owner", { workspaceId: "other" })];
    const store = await memberStore(a, b, c, ...elsewhere);
    expect(await store.updateRole(b, "admin", a)).toMatchObject({ userId: "b", role: "admin", createdAt: 1 });
    expect(await store.remove(c, a)).toBe("removed");
    expect(await byUser(store, "w")).toMatchObject([a, { userId: "b", role: "admin" }]);
    expect(await byUser(store, "other")).toEqual(elsewhere);
  });

  test.each<[string, Member]>([
    ["left", member("gone", "owner")],
    ["has another role by now", member("e", "owner")],
    ["is an owner of another workspace only", member("x", "owner")],
  ])("a caller who %s changes nothing", async (_, caller) => {
    const elsewhere = member("x", "owner", { workspaceId: "other" });
    const store = await memberStore(a, b, editor, elsewhere);
    expect(await store.insert(member("new", "owner"), caller)).toBe("changed");
    expect(await store.insert(member("b", "viewer"), caller)).toBe("changed");
    expect(await store.remove(a, caller)).toBe("changed");
    expect(await store.updateRole(editor, "owner", caller)).toBe("changed");
    expect(await store.remove(member("gone", "owner"), caller)).toBe("changed");
    expect(await byUser(store, "w")).toEqual([a, b, editor]);
    expect(await byUser(store, "other")).toEqual([elsewhere]);
  });

  test("a member whose role is not the one that was read stays as it is", async () => {
    const admin = member("admin", "admin");
    const store = await memberStore(a, admin);
    const asRead = member("a", "editor");
    expect(await store.remove(asRead, admin)).toBe("changed");
    expect(await store.updateRole(asRead, "viewer", admin)).toBe("changed");
    expect(await store.updateRole(asRead, "admin", admin)).toBe("changed");
    expect(await byUser(store, "w")).toEqual([a, admin]);

    const withoutOwner = await memberStore(admin, editor);
    expect(await withoutOwner.remove(member("e", "owner"), admin)).toBe("changed");
    expect(await byUser(withoutOwner, "w")).toEqual([admin, editor]);
  });

  test("an admin cannot remove or demote the last owner", async () => {
    const admin = member("admin", "admin");
    const store = await memberStore(a, admin);
    expect(await store.remove(a, admin)).toBe("last_owner");
    expect(await store.updateRole(a, "viewer", admin)).toBe("last_owner");
    expect(await byUser(store, "w")).toEqual([a, admin]);
  });

  test("a non-owner can change role and leave without an owner present", async () => {
    const admin = member("a", "admin");
    const store = await memberStore(admin, editor);
    expect(await store.updateRole(editor, "viewer", admin)).toMatchObject({ role: "viewer" });
    expect(await store.remove(admin, admin)).toBe("removed");
    expect(await store.find("w", "a")).toBeNull();
  });

  test("insert, find, list, listForCaller, remove", async () => {
    const sql = db();
    const store = new SqlMemberStore(sql, "u1");
    const owner = member("u1", "owner", { createdAt: 100, updatedAt: 100 });
    const elsewhere = member("u1", "viewer", { workspaceId: "ws2", createdAt: 300, updatedAt: 300 });
    await seed(sql, owner, elsewhere);
    const added = member("u2", "editor", { createdAt: 200, updatedAt: 201 });
    expect(await store.insert(added, owner)).toBe("inserted");

    expect(await store.find("w", "u2")).toEqual(added);
    expect(await store.find("w", "u3")).toBeNull();
    expect((await store.list("w", { limit: 200 })).members).toEqual([owner, added]);
    expect(await store.listForCaller()).toEqual([owner, elsewhere]);

    expect(await store.remove(added, owner)).toBe("removed");
    expect(await store.find("w", "u2")).toBeNull();
  });
});

describe("SqlProjectStore", () => {
  test.each([
    ["workspace", { kind: "workspace", workspaceId: "w" }],
    ["owner", { kind: "created", ownerId: "u", withoutWorkspace: true, memberOf: ["w"] }],
  ] as const)("project pages seek in the %s index without sorting", async (key, scope) => {
    const planner = new DatabaseSync(":memory:");
    for (const { sql } of readMigrations([DOMAIN_MIGRATIONS])) planner.exec(sql);
    const client = new NodeSqlClient(planner);
    const asked = vi.spyOn(client, "execute");
    const store = new SqlProjectStore(client);
    await store.list(scope, { limit: 2 });
    await store.list(scope, { limit: 2, cursor: { position: 1, id: "p" } });
    const plans = asked.mock.calls.map(([sql]) =>
      planner.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row.detail)).join("\n"));
    for (const plan of plans) {
      expect(plan).toContain(`SEARCH projects USING INDEX idx_projects_${key}_created`);
      expect(plan).not.toContain("ORDER BY");
    }
    expect(plans[1]).toMatch(/created_at.*</);
    const indexes = planner.prepare("PRAGMA index_list(projects)").all().map(row => row.name);
    expect(indexes).not.toContain("idx_projects_" + key);
    planner.close();
  });

  test("save, find, list by owner and workspace, delete", async () => {
    const store = new SqlProjectStore(db());
    await store.save({ id: "p1", name: "P1", createdAt: 100, updatedAt: 100, ownerId: "u1", workspaceId: "ws1" });
    await store.save({ id: "p2", name: "P2", createdAt: 200, updatedAt: 200, ownerId: "u1", workspaceId: "ws2" });

    expect((await store.find("p1"))?.name).toBe("P1");
    expect((await store.list({ kind: "workspace", workspaceId: "ws1" }, { limit: 2 })).map((p) => p.id)).toEqual(["p1"]);

    await store.delete("p1");
    expect(await store.find("p1")).toBeNull();
  });

  test("an unset workspace is left out of a found and a listed project", async () => {
    const store = new SqlProjectStore(db());
    const alone = { id: "alone", name: "A", createdAt: 200, updatedAt: 200, ownerId: "u1" };
    const shared = { id: "shared", name: "S", createdAt: 100, updatedAt: 100, ownerId: "u1", workspaceId: "ws1" };
    for (const project of [alone, shared]) {
      await store.save(project);
      expect(await store.find(project.id)).toStrictEqual(project);
    }
    const scope = { kind: "created", ownerId: "u1", withoutWorkspace: true, memberOf: ["ws1"] } as const;
    expect(await store.list(scope, { limit: 3 })).toStrictEqual([alone, shared]);
  });

  test("a created list keeps ownerless projects and drops workspaces the caller left", async () => {
    const store = new SqlProjectStore(db());
    await store.save({ id: "kept", name: "K", createdAt: 300, updatedAt: 300, ownerId: "u1", workspaceId: "ws1" });
    await store.save({ id: "left", name: "L", createdAt: 200, updatedAt: 200, ownerId: "u1", workspaceId: "ws2" });
    await store.save({ id: "solo", name: "S", createdAt: 100, updatedAt: 100, ownerId: "u1" });
    await store.save({ id: "other", name: "O", createdAt: 400, updatedAt: 400, ownerId: "u2", workspaceId: "ws1" });

    const created = await store.list({ kind: "created", ownerId: "u1", withoutWorkspace: true, memberOf: ["ws1"] }, { limit: 2 });
    expect(created.map((p) => p.id)).toEqual(["kept", "solo"]);
  });
});

describe("SqlMetadataStore", () => {
  test("save, find, update, delete", async () => {
    const store = new SqlMetadataStore(db());
    await store.save(asset({ userMeta: { a: 1 } }), 3600);

    const found = await store.find("a1");
    expect(found?.filename).toBe("test.bin");
    expect(found?.userMeta).toEqual({ a: 1 });

    await store.update("a1", { description: "hello", expiresAt: 4000 });
    const updated = await store.find("a1");
    expect(updated?.description).toBe("hello");
    expect(updated?.expiresAt).toBe(4000);

    await store.delete("a1");
    expect(await store.find("a1")).toBeNull();
  });

  test("meta columns round-trip through the JSON meta column", async () => {
    const store = new SqlMetadataStore(db());
    await store.save(asset({ type: "archive", archiveFormat: "zip", status: "pending", fileCount: 7, jobId: "j1" }), 3600);
    const found = await store.find("a1");
    expect(found?.archiveFormat).toBe("zip");
    expect(found?.fileCount).toBe(7);
    expect(found?.jobId).toBe("j1");
  });

  test("list scopes by project and paginates with a cursor", async () => {
    const store = new SqlMetadataStore(db());
    for (let i = 1; i <= 3; i++) {
      await store.save(asset({ id: `a${i}`, createdAt: i * 100, projectId: "p1" }), 3600);
    }
    await store.save(asset({ id: "other", projectId: "p2" }), 3600);

    const page1 = await store.list({ scope: { kind: "project", projectId: "p1" }, limit: 2 });
    expect(page1.items.map((a) => a.id)).toEqual(["a3", "a2"]);
    expect(page1.cursor).toBeDefined();

    const page2 = await store.list({ scope: { kind: "project", projectId: "p1" }, ...paginationQuerySchema.parse({ limit: "2", cursor: page1.cursor }) });
    expect(page2.items.map((a) => a.id)).toEqual(["a1"]);
    expect(page2.cursor).toBeUndefined();
  });

  test("listExpired ignores non-expiring assets", async () => {
    const store = new SqlMetadataStore(db());
    await store.save(asset({ id: "expiring", expiresAt: 500 }), 3600);
    await store.save(asset({ id: "project", expiresAt: 0 }), 3600);
    const expired = await store.listExpired(1000, 10);
    expect(expired.map((a) => a.id)).toEqual(["expiring"]);
  });
});

describe("visible list scope", () => {
  async function seed(sql: SqlClient, workspaceCount: number) {
    const projects = new SqlProjectStore(sql);
    const assets = new SqlMetadataStore(sql);
    for (let i = 0; i < workspaceCount; i++) {
      await projects.save({ id: `p${i}`, name: "P", createdAt: 1, updatedAt: 1, ownerId: "u2", workspaceId: `ws${i}` });
      await assets.save(asset({ id: `ws-asset-${i}`, projectId: `p${i}`, createdAt: 10 + i }), 3600);
    }
    await projects.save({ id: "outside", name: "P", createdAt: 1, updatedAt: 1, ownerId: "u1", workspaceId: "ws-left" });
    await assets.save(asset({ id: "outside-asset", projectId: "outside" }), 3600);
    await projects.save({ id: "solo-u1", name: "P", createdAt: 1, updatedAt: 1, ownerId: "u1" });
    await assets.save(asset({ id: "solo-u1-asset", projectId: "solo-u1" }), 3600);
    await projects.save({ id: "solo-u2", name: "P", createdAt: 1, updatedAt: 1, ownerId: "u2" });
    await assets.save(asset({ id: "solo-u2-asset", projectId: "solo-u2" }), 3600);
  }

  test("150 workspace ids bind as one parameter and the caller's ownerless project is included", async () => {
    const inner = db();
    await seed(inner, 150);
    const argCounts: number[] = [];
    const recording: SqlClient = {
      execute: (sql, args) => {
        argCounts.push(args?.length ?? 0);
        return inner.execute(sql, args);
      },
      batch: (statements) => inner.batch(statements),
    };

    const workspaceIds = Array.from({ length: 150 }, (_, i) => `ws${i}`);
    const result = await new SqlMetadataStore(recording).list({
      scope: { kind: "visible", workspaceIds, ownerId: "u1" },
      limit: 200,
    });

    const expected = [...workspaceIds.map((_, i) => `ws-asset-${i}`), "solo-u1-asset"];
    expect(result.items.map((a) => a.id).sort()).toEqual(expected.sort());
    expect(argCounts).toEqual([3]);
  });

  test("an empty id list with an owner returns only the owner's ownerless rows", async () => {
    const sql = db();
    await seed(sql, 2);
    const result = await new SqlMetadataStore(sql).list({ scope: { kind: "visible", workspaceIds: [], ownerId: "u1" } });
    expect(result.items.map((a) => a.id)).toEqual(["solo-u1-asset"]);
  });

  test("jobs follow the same scope", async () => {
    const sql = db();
    await seed(sql, 1);
    const jobs = new SqlJobStore(sql);
    await jobs.save(job({ id: "ws-job", projectId: "p0", createdAt: 3 }));
    await jobs.save(job({ id: "solo-job", projectId: "solo-u1", createdAt: 2 }));
    await jobs.save(job({ id: "foreign-job", projectId: "solo-u2", createdAt: 1 }));
    const result = await jobs.list({ scope: { kind: "visible", workspaceIds: ["ws0"], ownerId: "u1" } });
    expect(result.items.map((j) => j.id)).toEqual(["ws-job", "solo-job"]);
  });
});

describe("workspace list scope", () => {
  async function seed(sql: SqlClient) {
    const projects = new SqlProjectStore(sql);
    const assets = new SqlMetadataStore(sql);
    const jobs = new SqlJobStore(sql);
    const rows = [
      { project: "pa", workspaceId: "wsA" },
      { project: "pb", workspaceId: "wsB" },
      { project: "solo" },
    ];
    for (const [i, { project, workspaceId }] of rows.entries()) {
      await projects.save({ id: project, name: "P", createdAt: 1, updatedAt: 1, ownerId: "u1", ...(workspaceId && { workspaceId }) });
      await assets.save(asset({ id: `${project}-asset`, projectId: project, createdAt: 10 + i }), 3600);
      await jobs.save(job({ id: `${project}-job`, projectId: project, createdAt: 10 + i }));
    }
    await assets.save(asset({ id: "pa-asset-2", projectId: "pa", createdAt: 20 }), 3600);
    await jobs.save(job({ id: "pa-job-2", projectId: "pa", createdAt: 20 }));
  }

  test("assets list only the named workspace's project rows", async () => {
    const sql = db();
    await seed(sql);
    const result = await new SqlMetadataStore(sql).list({ scope: { kind: "workspace", workspaceId: "wsA" } });
    expect(result.items.map((a) => a.id)).toEqual(["pa-asset-2", "pa-asset"]);
  });

  test("jobs list only the named workspace's project rows", async () => {
    const sql = db();
    await seed(sql);
    const result = await new SqlJobStore(sql).list({ scope: { kind: "workspace", workspaceId: "wsA" } });
    expect(result.items.map((j) => j.id)).toEqual(["pa-job-2", "pa-job"]);
  });
});

test("the columns of version 0 are no fields of the asset", async () => {
  const sql = db();
  const store = new SqlMetadataStore(sql);
  await store.save(asset({ id: "a1" }), 3600);
  await sql.execute("UPDATE assets SET original_version_id = 'v0', original_user_meta = '{}', version_mark = 2");
  const internal = ["originalVersionId", "originalUserMeta", "originalDeletedAt", "versionMark"];
  const found = await store.find("a1");
  expect(found).not.toBeNull();
  for (const name of internal) expect(found).not.toHaveProperty(name);
});

describe("SqlVersionStore", () => {
  test("save assigns increasing version numbers per asset", async () => {
    const store = new SqlVersionStore(db());
    const base = { assetId: "a1", version: 0, filename: "f", contentType: "text/plain", size: 1, createdAt: 1 };
    const v1 = await store.save({ ...base, id: "v1" });
    const v2 = await store.save({ ...base, id: "v2" });
    const other = await store.save({ ...base, id: "v3", assetId: "a2" });
    expect(v1.version).toBe(1);
    expect(v2.version).toBe(2);
    expect(other.version).toBe(1);
    expect((await store.findLatest("a1"))?.id).toBe("v2");
    expect(await store.count("a1")).toBe(2);
  });

  test("findByAssetAndNumber picks one version by its per-asset number", async () => {
    const store = new SqlVersionStore(db());
    const base = { assetId: "a1", version: 0, filename: "f", contentType: "text/plain", size: 1, createdAt: 1 };
    await store.save({ ...base, id: "v1" });
    await store.save({ ...base, id: "v2" });
    // Same number under a different asset: the number is per-asset (ADR-005),
    // which is what `v{n}--name` addresses (ADR-013 B4).
    await store.save({ ...base, id: "other", assetId: "a2" });

    expect((await store.findByAssetAndNumber("a1", 1))?.id).toBe("v1");
    expect((await store.findByAssetAndNumber("a1", 2))?.id).toBe("v2");
    expect((await store.findByAssetAndNumber("a2", 1))?.id).toBe("other");
    expect(await store.findByAssetAndNumber("a1", 3)).toBeNull();
    expect(await store.findByAssetAndNumber("a1", 0)).toBeNull();
  });

  describe("an asset with the version it serves", () => {
    const stores = async (activeVersionId?: string) => {
      const sql = db();
      const assets = new SqlMetadataStore(sql);
      const versions = new SqlVersionStore(sql);
      const base = { version: 0, filename: "f", contentType: "text/plain", size: 1, createdAt: 1 };
      await assets.save(asset({ id: "a1", activeVersionId }), 3600);
      await assets.save(asset({ id: "empty" }), 3600);
      for (const id of ["v1", "v2", "v3"]) await versions.save({ ...base, id, assetId: "a1" });
      await versions.save({ ...base, id: "orphan", assetId: "gone" });
      return { sql, assets, versions };
    };

    test.each([
      ["its active version", "v2", "v2"],
      ["its latest without an active version", undefined, "v3"],
      ["its latest when the active version is gone", "deleted", "v3"],
    ])("is %s", async (_, active, served) => {
      const { assets, versions } = await stores(active);
      const expected = { asset: await assets.find("a1"), version: await versions.find(served) };
      expect(expected.version).not.toBeNull();
      expect(await versions.findServed("a1")).toEqual(expected);
      expect(await versions.findCurrent("a1")).toEqual({ ...expected, count: 3 });
    });

    test("is found by the ID of a version too, with that version, whichever is active", async () => {
      const { assets, versions } = await stores("v2");
      expect(await versions.findServed("v1")).toEqual({ asset: await assets.find("a1"), version: await versions.find("v1") });
      expect(await versions.findCurrent("v1")).toBeNull();
    });

    test("may have no version", async () => {
      const { assets, versions } = await stores();
      const empty = { asset: await assets.find("empty"), version: null };
      expect(await versions.findServed("empty")).toEqual(empty);
      expect(await versions.findCurrent("empty")).toEqual({ ...empty, count: 0 });
    });

    test.each(["unknown", "orphan", "gone"])("is null without the asset: %s", async (id) => {
      const { versions } = await stores();
      expect(await versions.findServed(id)).toBeNull();
      expect(await versions.findCurrent(id)).toBeNull();
    });

    test("comes from one transaction, so no write falls between the asset and the version", async () => {
      const { sql, versions } = await stores();
      const execute = vi.spyOn(sql, "execute");
      const batch = vi.spyOn(sql, "batch");
      await versions.findServed("a1");
      await versions.findCurrent("a1");
      expect([execute.mock.calls.length, batch.mock.calls.length]).toEqual([0, 2]);
    });
  });

  test("findByAssetId, update, delete and deleteByAssetId", async () => {
    const store = new SqlVersionStore(db());
    const base = { assetId: "a1", version: 0, filename: "f", contentType: "text/plain", createdAt: 1 };
    await store.save({ ...base, id: "v1", size: 10 });
    await store.save({ ...base, id: "v2", size: 20 });

    const list = await store.findByAssetId("a1");
    expect(list.items.map((v) => v.id)).toEqual(["v2", "v1"]);

    await store.update("v1", { status: "ready", userMeta: { k: "v" } });
    const updated = await store.find("v1");
    expect(updated?.status).toBe("ready");
    expect(updated?.userMeta).toEqual({ k: "v" });

    await store.delete("v2");
    expect(await store.find("v2")).toBeNull();

    expect(await store.deleteByAssetId("a1")).toEqual({ totalSize: 10, count: 1 });
    expect(await store.count("a1")).toBe(0);
  });
});

describe("SqlJobStore", () => {
  test("save, find, delete", async () => {
    const store = new SqlJobStore(db());
    await store.save(job({ fileCount: 3, error: "boom" }));
    const found = await store.find("j1");
    expect(found?.status).toBe("pending");
    expect(found?.fileCount).toBe(3);
    expect(found?.error).toBe("boom");
    await store.delete("j1");
    expect(await store.find("j1")).toBeNull();
  });

  test("list scopes by session", async () => {
    const store = new SqlJobStore(db());
    await store.save(job({ id: "j1", sessionId: "s1", createdAt: 1 }));
    await store.save(job({ id: "j2", sessionId: "s2", createdAt: 2 }));
    const result = await store.list({ scope: { kind: "session", sessionId: "s1" } });
    expect(result.items.map((j) => j.id)).toEqual(["j1"]);
  });

  test("listRetriable honours the retry budget, the stuck threshold and progress markers", async () => {
    const store = new SqlJobStore(db());
    const now = Date.now();
    await store.save(job({ id: "failed", status: "failed", retryCount: 0, updatedAt: now }));
    await store.save(job({ id: "fresh-running", status: "running", retryCount: 0, updatedAt: now }));
    await store.save(job({ id: "stuck-running", status: "running", retryCount: 0, updatedAt: now - 10_000 }));
    await store.save(job({ id: "exhausted", status: "failed", retryCount: 99 }));
    await store.save(job({ id: "progressed", status: "failed", retryCount: 99, fileCount: 10, retryFileCount: 1 }));

    const ids = (await store.listRetriable(5_000, 3)).map((j) => j.id).sort();
    expect(ids).toEqual(["failed", "progressed", "stuck-running"]);
  });

  test("listRetriable picks by status, age, retries and progress, for each type, and no finished job", async () => {
    const store = new SqlJobStore(db());
    const now = Date.now();
    const expected: string[] = [];
    for (const type of ["archive-extraction", "integrity-verification", "integrity-backfill"] as const) {
      for (const status of ["pending", "running", "failed", "completed"] as const) {
        for (const stuck of [true, false]) {
          for (const retryCount of [0, 3, 4]) {
            for (const progressed of [true, false]) {
              const id = [type, status, stuck, retryCount, progressed].join();
              await store.save(job({ id, type, status, retryCount, updatedAt: stuck ? now - 10_000 : now + 10_000, fileCount: progressed ? 2 : 1, retryFileCount: 1 }));
              if (status === "failed" ? retryCount <= 3 || progressed : status !== "completed" && stuck) expected.push(id);
            }
          }
        }
      }
    }
    const picked = (await store.listRetriable(5_000, 3, 1000)).map((j) => j.id);
    expect(picked.sort()).toEqual(expected.sort());
  });

  test("a job that is said to start again is one that listRetriable returns, whatever its row holds", async () => {
    const client = db();
    const store = new SqlJobStore(client);
    const types = ["archive-extraction", "integrity-verification", "integrity-backfill"];
    const counts = [undefined, 0, 1, 7];
    let rows = 0;
    const put = (type: string, retryCount: SqlValue, meta: string | object) => client.execute(
      "INSERT INTO jobs (id, asset_id, type, status, created_at, updated_at, retry_count, session_id, meta) VALUES (?1, 'a1', ?2, 'failed', 1, 1, ?3, 's1', ?4)",
      [`j${rows++}`, type, retryCount, typeof meta === "string" ? meta : JSON.stringify(meta)],
    );
    for (const type of [...types, "unknown"]) for (const retryCount of [0, 4, 5, 6, null, "many"]) for (const restarts of [undefined, 99, 100]) {
      for (const fileCount of counts) for (const retryFileCount of counts) await put(type, retryCount, { restarts, fileCount, retryFileCount });
      for (const extractedSize of counts) for (const retryExtractedSize of counts) await put(type, retryCount, { restarts, extractedSize, retryExtractedSize });
    }
    for (const value of ["9", [5], {}, true]) await put(types[0], 6, { fileCount: 10, retryFileCount: value });
    for (const retryCount of [0, 6]) await put(types[0], retryCount, "{broken");

    const restarted = new Set(types) as ReadonlySet<JobType>;
    const picked = new Set((await store.listRetriable(0, MAX_RETRIES, rows)).map((j) => j.id));
    const restarting = (await store.list({ limit: rows, scope: { kind: "session", sessionId: "s1" } })).items.filter((j) => toJobResponse(j, restarted).willRetry);
    expect(restarting.length).toBeGreaterThan(500);
    expect(restarting.filter((j) => !picked.has(j.id))).toEqual([]);
  });

  test("a tried job goes behind the others, unless it changed since it was read", async () => {
    const store = new SqlJobStore(db());
    const old = Date.now() - 100_000;
    for (const [i, id] of ["a", "b", "c", "d"].entries()) await store.save(job({ id, status: "failed", retryCount: 0, updatedAt: old + i, fileCount: 7, error: "e" }));
    const read = await store.listRetriable(5_000, 3, 3);
    expect(read.map((j) => j.id)).toEqual(["a", "b", "c"]);
    await store.save({ ...read[1], status: "completed", updatedAt: old + 50 });
    await store.save({ ...read[2], error: "reported", updatedAt: old + 60 });

    await store.markTried(read, old + 1000);
    expect((await store.listRetriable(5_000, 3)).map((j) => j.id)).toEqual(["d", "c", "a"]);
    expect(await store.find("a")).toEqual(read[0]);
    expect(await store.find("b")).toMatchObject({ status: "completed", updatedAt: old + 50 });
    expect(await store.find("c")).toMatchObject({ error: "reported", updatedAt: old + 60 });
  });

  test("a job whose meta cannot be read does not keep the others from being listed and tried", async () => {
    const sql = db();
    const store = new SqlJobStore(sql);
    for (const id of ["a", "b", "c"]) await store.save(job({ id, status: "failed", retryCount: 0 }));
    await sql.execute("UPDATE jobs SET meta = '{oops' WHERE id = 'b'");
    await store.markTried((await store.listRetriable(5_000, 3)).slice(0, 2), Date.now() + 1000);
    expect((await store.listRetriable(5_000, 3)).map((j) => j.id).sort()).toEqual(["a", "b", "c"]);
  });

  test("a stuck job that was tried is due again at once, not after the threshold", async () => {
    const store = new SqlJobStore(db());
    await store.save(job({ id: "stuck", status: "running", retryCount: 0, updatedAt: Date.now() - 10_000 }));
    await store.markTried(await store.listRetriable(5_000, 3), Date.now());
    expect((await store.listRetriable(5_000, 3)).map((j) => j.id)).toEqual(["stuck"]);
  });

  test("listStuckAssets joins completed jobs against unfinished assets", async () => {
    const sql = db();
    const jobs = new SqlJobStore(sql);
    const assets = new SqlMetadataStore(sql);
    await assets.save(asset({ id: "a1", status: "extracting" }), 3600);
    await assets.save(asset({ id: "a2", status: "ready" }), 3600);
    await jobs.save(job({ id: "j1", assetId: "a1", status: "completed" }));
    await jobs.save(job({ id: "j2", assetId: "a2", status: "completed" }));

    expect((await jobs.listStuckAssets(10)).map((j) => j.id)).toEqual(["j1"]);
  });

  test("listStuckAssets skips a deleted original even after an older release rewrites the asset", async () => {
    const sql = db();
    const jobs = new SqlJobStore(sql);
    await new SqlMetadataStore(sql).save(asset({ status: "extracting", integrity: "verified", sha256: "a".repeat(64) }), 3600);
    await jobs.save(job({ status: "completed" }));
    expect(await jobs.listStuckAssets(10)).toHaveLength(1);

    await sql.execute("UPDATE assets SET original_deleted_at = 1, size = 0, sha256 = NULL WHERE id = 'a1'");
    expect(await jobs.listStuckAssets(10)).toEqual([]);

    const columns = "id, filename, content_type, size, created_at, expires_at, status, integrity, sha256";
    await sql.execute(`INSERT OR REPLACE INTO assets (${columns}) SELECT ${columns} FROM assets WHERE id = 'a1'`);
    expect(await jobs.listStuckAssets(10)).toEqual([]);
  });
});

describe("SqlCleanupPendingStore", () => {
  test("add, list, remove", async () => {
    const store = new SqlCleanupPendingStore(db());
    await store.add("assets/a1/");
    await store.add("assets/a2/");
    expect((await store.list(10)).map((p) => p.prefix).sort()).toEqual(["assets/a1/", "assets/a2/"]);
    await store.remove(["assets/a1/"], Date.now());
    expect((await store.list(10)).map((p) => p.prefix)).toEqual(["assets/a2/"]);
  });

  test("remove keeps an entry that was queued again since", async () => {
    vi.useFakeTimers({ now: 1_000 });
    try {
      const store = new SqlCleanupPendingStore(db());
      await store.add("assets/a1/");
      const [{ createdAt }] = await store.list(10);
      vi.setSystemTime(2_000);
      await store.add("assets/a1/");
      await store.remove(["assets/a1/"], createdAt);
      expect(await store.list(10)).toEqual([{ prefix: "assets/a1/", createdAt: 2_000 }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("SqlStorageUsageStore", () => {
  test("increment accumulates, decrement floors at zero", async () => {
    const store = new SqlStorageUsageStore(db());
    expect(await store.get("project:p1")).toBeNull();

    await store.increment("project:p1", 1000, 1);
    await store.increment("project:p1", 500, 1);
    expect(await store.get("project:p1")).toMatchObject({ totalSize: 1500, assetCount: 2 });

    await store.decrement("project:p1", 400, 1);
    expect(await store.get("project:p1")).toMatchObject({ totalSize: 1100, assetCount: 1 });

    await store.decrement("project:p1", 99_999, 2);
    expect(await store.get("project:p1")).toMatchObject({ totalSize: 0, assetCount: 0 });
  });
});

describe("SqlMetadataStore access column", () => {
  test("setAccessIfStill applies only while the row reads as the expected mode, NULL and public alike", async () => {
    const sql = db();
    const store = new SqlMetadataStore(sql);
    await store.save(asset({ id: "a1" }), 3600);
    await store.save(asset({ id: "a2" }), 3600);
    await sql.execute("UPDATE assets SET access = NULL WHERE id = 'a1'");
    await sql.execute("UPDATE assets SET access = 'public' WHERE id = 'a2'");
    for (const id of ["a1", "a2"]) {
      expect(await store.setAccessIfStill(id, "restricted", "public")).toBe(false);
      expect((await store.find(id))?.access).toBe("public");
      expect(await store.setAccessIfStill(id, "public", "restricted")).toBe(true);
      expect((await store.find(id))?.access).toBe("restricted");
      expect(await store.setAccessIfStill(id, "restricted", "public")).toBe(true);
      expect((await store.find(id))?.access).toBe("public");
    }
    expect(await store.setAccessIfStill("none", "public", "restricted")).toBe(false);
  });

  test("setAccessIfStill never matches a password row or a mode it does not know, so their material stays", async () => {
    const sql = db();
    const store = new SqlMetadataStore(sql);
    await store.save(asset({ id: "a1" }), 3600);
    await store.save(asset({ id: "a2" }), 3600);
    await store.setProtection("a1", { access: "password", hash: "h", salt: "s" });
    await sql.execute("UPDATE assets SET access = 'members' WHERE id = 'a2'");
    for (const id of ["a1", "a2"]) {
      for (const from of ["public", "restricted"] as const) {
        expect(await store.setAccessIfStill(id, from, from === "public" ? "restricted" : "public")).toBe(false);
      }
    }
    expect(await store.findProtection("a1")).toEqual({ hash: "h", salt: "s", version: 1 });
    expect((await sql.execute("SELECT access FROM assets WHERE id = 'a2'")).rows[0].access).toBe("members");
  });

  test("NULL and public read as public, an unknown value fails closed as password", async () => {
    const sql = db();
    const store = new SqlMetadataStore(sql);
    await store.save(asset({ id: "a1" }), 3600);
    await store.save(asset({ id: "a2" }), 3600);
    await store.save(asset({ id: "a3" }), 3600);
    await sql.execute("UPDATE assets SET access = NULL WHERE id = 'a1'");
    await sql.execute("UPDATE assets SET access = 'public' WHERE id = 'a2'");
    // A mode a newer deployment wrote, or a typo, must never read back as public.
    await sql.execute("UPDATE assets SET access = 'members' WHERE id = 'a3'");
    expect((await store.find("a1"))?.access).toBe("public");
    expect((await store.find("a2"))?.access).toBe("public");
    expect((await store.find("a3"))?.access).toBe("password");
  });

  test("restricted reads back, clears the password material and keeps the counter", async () => {
    const store = new SqlMetadataStore(db());
    await store.save(asset({ id: "a1" }), 3600);
    await store.setProtection("a1", { access: "password", hash: "h", salt: "s" });
    expect((await store.findProtection("a1"))?.version).toBe(1);

    await store.setProtection("a1", { access: "restricted" });
    expect((await store.find("a1"))?.access).toBe("restricted");
    expect(await store.findProtection("a1")).toBeNull();

    await store.setProtection("a1", { access: "password", hash: "h2", salt: "s2" });
    expect((await store.findProtection("a1"))?.version).toBe(2);
  });
});
