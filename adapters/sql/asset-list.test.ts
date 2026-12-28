import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import type { AssetMetadata } from "../../core/asset/model";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../memory/sqlite-node";
import { SqlMetadataStore } from "./stores";

const row = { filename: "f", contentType: "text/plain", size: 1, expiresAt: 0 };

async function project(createdAt: Record<string, number>) {
  const sql = createSqliteClient();
  await sql.execute("INSERT INTO projects (id, name, owner_id, created_at, updated_at) VALUES ('p1', 'P', 'u1', 1, 1), ('p2', 'P', 'u1', 1, 1)", []);
  const assets = new SqlMetadataStore(sql);
  for (const [id, at] of Object.entries(createdAt)) await assets.save({ ...row, id, createdAt: at, projectId: id.startsWith("other") ? "p2" : "p1" } as AssetMetadata, 3600);
  return { sql, assets };
}

const scope = { kind: "project", projectId: "p1" } as const;

test("the pages of a project's list give every asset once, newest first, and by ID within one time", async () => {
  const { assets } = await project({ a: 1, d: 2, b: 2, other1: 2, c: 2, e: 3, other2: 4 });
  const pages: string[][] = [];
  let cursor: string | undefined;
  do {
    const page = await assets.list({ scope, limit: 2, cursor });
    pages.push(page.items.map(({ id }) => id));
    cursor = page.cursor;
  } while (cursor);
  expect(pages).toEqual([["e", "d"], ["c", "b"], ["a"]]);
});

test("a page of a project's list starts at its place in the index, and does not sort the project", async () => {
  const { sql, assets } = await project({ a: 1, b: 2, c: 3 });
  const asked = vi.spyOn(sql, "execute");
  const { cursor } = await assets.list({ scope, limit: 1 });
  await assets.list({ scope, limit: 1, cursor });
  const planner = new DatabaseSync(":memory:");
  for (const file of readdirSync(DOMAIN_MIGRATIONS.dir).filter((name) => name.endsWith(".sql")).sort()) {
    planner.exec(readFileSync(join(DOMAIN_MIGRATIONS.dir, file), "utf8"));
  }
  const plans = asked.mock.calls.map(([text]) => planner.prepare(`EXPLAIN QUERY PLAN ${text}`).all().map(({ detail }) => detail));
  expect(plans).toEqual([
    ["SEARCH assets USING INDEX idx_assets_project_created (project_id=?)"],
    ["SEARCH assets USING INDEX idx_assets_project_created (project_id=? AND created_at<?)"],
  ]);
});
