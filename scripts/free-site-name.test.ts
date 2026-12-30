import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { afterAll, expect, test } from "vitest";
import { getPlatformProxy } from "wrangler";
import { D1SqlClient } from "../adapters/cloudflare/sql";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../adapters/memory/sqlite-node";
import { SqlSiteHostStore } from "../adapters/sql/site-hosts";
import { claimSiteHost } from "../core/site/usecase";
import { execute, parseCommand } from "./free-site-name";
import { openDatabase, UsageError } from "./operator-database";

const dir = mkdtempSync(join(tmpdir(), "serve-free-name-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const hostname = "map.localhost:8788";
const file = join(dir, "serve.sqlite");
const db = createSqliteClient(file);
const run = promisify(execFile);
const command = (...args: string[]) => run("npm", ["run", "--silent", "site-names:free", "--", ...args]);
const asset = { id: "a", projectId: "p2", filename: "site.zip", type: "archive" as const,
  contentType: "application/zip", size: 1, createdAt: 0, expiresAt: 0 };
const insertAsset = "INSERT INTO assets (id, filename, content_type, size, created_at, expires_at, project_id) VALUES ('a', 'site.zip', 'application/zip', 1, 0, 0, 'p2')";

test("the command shows the owner before freeing a deleted project's name for another project", async () => {
  const sqlite = (...args: string[]) => command("--sqlite", file, "--name", hostname, ...args);
  await db.execute("INSERT INTO projects (id, name, owner_id, workspace_id, created_at, updated_at) VALUES ('p1', 'Maps', 'u', 'w', 0, 0)");
  await db.execute("INSERT INTO site_hosts (hostname, project_id, kind, released_at, created_at) VALUES (?1, 'p1', 'subdomain', 1000, 0)", [hostname]);
  const shown = (await sqlite()).stdout;
  for (const field of [hostname, "p1", "Maps", "1970-01-01T00:00:01.000Z"]) expect(shown).toContain(field);
  await db.execute("DELETE FROM projects WHERE id = 'p1'");
  expect((await sqlite()).stdout).toContain("deleted");
  await expect(sqlite("--free")).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining("--project") });
  await expect(sqlite("--free", "--project", "p2")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("project") });
  const freed = await sqlite("--free", "--project", "p1");
  expect(freed.stdout).toMatch(/410.*minute/);
  await expect(sqlite()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("No") });
  expect((await db.execute("SELECT type FROM events")).rows).toEqual([]);
  await db.execute(insertAsset);
  const hosts = new SqlSiteHostStore(db);
  expect((await claimSiteHost({ hosts, suffix: ".localhost:8788" }, { asset, hostname, userId: "u" })).ok).toBe(true);
  await expect(sqlite("--free", "--project", "p2")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("in use") });
  expect((await hosts.find(hostname))?.assetId).toBe("a");
  await db.execute("UPDATE site_hosts SET kind = 'custom', asset_id = NULL, released_at = 2000 WHERE hostname = ?1", [hostname]);
  await expect(sqlite("--free", "--project", "p2")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("custom") });
  expect((await hosts.find(hostname))?.kind).toBe("custom");
});

test("a second project claims a name freed on local D1", async () => {
  const config = join(dir, "wrangler.json");
  const persist = join(dir, "d1");
  writeFileSync(config, JSON.stringify({
    name: "sites", compatibility_date: "2025-03-10",
    d1_databases: [{ binding: "DB", database_name: "sites", database_id: "sites", migrations_dir: relative(dir, DOMAIN_MIGRATIONS.dir) }],
  }));
  const flags = ["--local", "--config", config, "--persist-to", persist];
  await run("node_modules/.bin/wrangler", ["d1", "migrations", "apply", "sites", ...flags]);
  const query = await openDatabase({ kind: "d1", name: "sites", config, persistTo: persist, remote: false }, true);
  await query("INSERT INTO site_hosts (hostname, project_id, kind, released_at, created_at) VALUES ('map.localhost:8788', 'p1', 'subdomain', 1000, 0)");
  const args = ["--d1", "sites", ...flags, "--name", hostname];
  expect((await command(...args)).stdout).toContain('project "p1" deleted');
  expect((await command(...args, "--free", "--project", "p1")).stdout).toContain(`Freed ${hostname}`);

  const platform = await getPlatformProxy<{ DB: D1Database }>({
    configPath: config, persist: { path: join(persist, "v3") }, remoteBindings: false, envFiles: [],
  });
  try {
    const sql = new D1SqlClient(platform.env.DB);
    await sql.execute(insertAsset);
    const hosts = new SqlSiteHostStore(sql);
    expect((await claimSiteHost({ hosts, suffix: ".localhost:8788" }, { asset, hostname, userId: "u" })).ok).toBe(true);
    expect(await hosts.find(hostname)).toMatchObject({ projectId: "p2", assetId: "a", releasedAt: null });
  } finally {
    await platform.dispose();
  }
}, 60_000);

test.each([
  ["reclaimed", "released_at = NULL, asset_id = 'a'"],
  ["released again", "released_at = 2001"],
  ["released again in the same millisecond", "created_at = 2000"],
  ["another project", "project_id = 'p2'"],
  ["custom", "kind = 'custom'"],
])("a changed row stays in place (%s)", async (_, change) => {
  const name = "lake-map.example.test";
  const request = parseCommand(["--sqlite", file, "--name", name, "--free", "--project", "p'1"]);
  const sql = await openDatabase(request.database, true);
  await db.execute("INSERT OR REPLACE INTO site_hosts (hostname, project_id, kind, released_at, created_at) VALUES (?1, ?2, 'subdomain', 2000, 0)", [name, "p'1"]);
  let calls = 0;
  await expect(execute(async (statement) => {
    const rows = await sql(statement);
    if (++calls === 1) await db.execute(`UPDATE site_hosts SET ${change} WHERE hostname = ?1`, [name]);
    return rows;
  }, request)).rejects.toThrow("The name changed");
  expect(calls).toBe(2);
  expect(await new SqlSiteHostStore(db).find(name)).not.toBeNull();
});

test.each(["", "map", "MAP.test", "-map.test", "map..test", "map.test.", "map.test\n", "map.test/path",
  "map.test:0", "map.test:65536", "map.test:80:90", "map.test:", "map.test:3x", "map'.test", "map.test;"])(
  "requires a full lowercase hostname (%j)", (name) => {
    expect(() => parseCommand(["--sqlite", file, "--name", name])).toThrow(UsageError);
  },
);

test("the database, name and project must be unambiguous", () => {
  const args = ["--d1", "local-db", "--local", "--name", "lake-map.example.test"];
  expect(parseCommand(args)).toMatchObject({ database: { kind: "d1", remote: false }, free: false });
  for (const extra of [["--remote"], ["--name", hostname], ["--project", "p", "--project", "q"], ["--free", "--project", " "]]) {
    expect(() => parseCommand([...args, ...extra])).toThrow(UsageError);
  }
});
