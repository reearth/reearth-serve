import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import type { Member } from "../../core/member/model";
import { D1SqlClient } from "../cloudflare/sql";
import { DOMAIN_MIGRATIONS } from "../memory/sqlite-node";
import { SqlMemberStore } from "./members";
import { SqlProjectStore, SqlStorageUsageStore, SqlWorkspaceStore } from "./stores";

// A simulation of the Workers runtime: it needs longer than the default on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

let platform: PlatformProxy<{ DB: D1Database }>;
let directory: string;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "serve-members-d1-"));
  const configPath = join(directory, "wrangler.json");
  writeFileSync(configPath, JSON.stringify({
    name: "t", compatibility_date: "2025-03-10", d1_databases: [{ binding: "DB", database_name: "t", database_id: "t" }],
  }));
  platform = await getPlatformProxy({ configPath, persist: false });
  const { DB } = platform.env;
  const tables = readFileSync(join(DOMAIN_MIGRATIONS.dir, "0001_create_initial_tables.sql"), "utf8").replace(/^\s*--.*$/gm, "");
  await DB.batch(tables.split(/;\s*$/m).filter((s) => s.trim() !== "").map((s) => DB.prepare(s)));
}, 60_000);
afterAll(async () => {
  await platform.dispose();
  rmSync(directory, { recursive: true });
});

test("D1 writes a membership only while the roles that were read are still true and an owner remains", async () => {
  const sql = new D1SqlClient(platform.env.DB);
  const store = new SqlMemberStore(sql, null);
  await new SqlWorkspaceStore(sql).create({ id: "w", name: "W", createdAt: 1, updatedAt: 1 }, "a");
  const owner: Required<Member> = { workspaceId: "w", userId: "a", role: "owner", createdAt: 1, updatedAt: 1 };
  const editor: Required<Member> = { ...owner, userId: "b", role: "editor", createdAt: 2, updatedAt: 2 };
  expect(await store.insert(editor, owner)).toBe("inserted");

  expect(await store.insert({ ...editor, role: "viewer" }, owner)).toBe("already_exists");
  const formerOwner: Member = { ...editor, role: "owner" };
  expect(await store.insert({ ...editor, userId: "c" }, formerOwner)).toBe("changed");
  expect(await store.remove(owner, formerOwner)).toBe("changed");
  expect(await store.updateRole(editor, "owner", formerOwner)).toBe("changed");
  expect(await store.remove(owner, owner)).toBe("last_owner");
  expect(await store.updateRole(owner, "viewer", owner)).toBe("last_owner");
  expect((await store.list("w", { limit: 200 })).members).toEqual([owner, editor]);

  expect(await store.updateRole(editor, "owner", owner)).toMatchObject({ userId: "b", role: "owner", createdAt: 2 });
  expect(await store.remove(owner, owner)).toBe("removed");
  expect((await store.list("w", { limit: 200 })).members).toMatchObject([{ userId: "b", role: "owner" }]);
});

test("D1 deletes a workspace with its rows only without projects and while the caller has the role", async () => {
  const sql = new D1SqlClient(platform.env.DB);
  const [store, members, projects, usage] = [
    new SqlWorkspaceStore(sql), new SqlMemberStore(sql, null), new SqlProjectStore(sql), new SqlStorageUsageStore(sql),
  ];
  const stored = async () => [await store.find("d"), (await members.list("d", { limit: 200 })).members, await usage.get("workspace:d")];
  const owner: Member = { workspaceId: "d", userId: "a", role: "owner", createdAt: 1, updatedAt: 1 };
  await store.create({ id: "d", name: "D", createdAt: 1, updatedAt: 1 }, "a");
  await usage.increment("workspace:d", 10, 1);
  const project = { id: "p", name: "P", createdAt: 1, updatedAt: 1, ownerId: "a", workspaceId: "d" };
  await projects.save(project);
  const before = await stored();

  expect(await store.delete("d", owner)).toBe("has_projects");
  await sql.execute("DELETE FROM projects");
  expect(await store.delete("d", { ...owner, role: "admin" })).toBe("changed");
  expect(await stored()).toEqual(before);
  expect(await store.delete("d", owner)).toBe("deleted");
  expect(await stored()).toEqual([null, [], null]);
  expect(await store.delete("d", owner)).toBe("not_found");

  await store.create({ id: "d", name: "D", createdAt: 1, updatedAt: 1 }, "a");
  await usage.increment("workspace:d", 10, 1);
  await sql.execute("DELETE FROM workspaces WHERE id = 'd'");
  const withoutWorkspace = await stored();
  for (const withProject of [false, true]) {
    if (withProject) await projects.save(project);
    expect(await store.delete("d", owner)).toBe("not_found");
    expect(await stored()).toEqual(withoutWorkspace);
  }
});
