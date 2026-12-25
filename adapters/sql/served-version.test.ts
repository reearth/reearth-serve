/** Version 0, an asset's first upload (ADR-005), in the reads that give an asset with the version it serves. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import type { AssetMetadata } from "../../core/asset/model";
import { createSqliteClient, DOMAIN_MIGRATIONS } from "../memory/sqlite-node";
import { SqlMetadataStore, SqlVersionStore } from "./stores";

async function stores({ activeVersionId, later = [] }: { activeVersionId?: string; later?: string[] } = {}) {
  const sql = createSqliteClient();
  const assets = new SqlMetadataStore(sql);
  const versions = new SqlVersionStore(sql);
  const row = { filename: "f", contentType: "text/plain", size: 1, createdAt: 1 };
  await assets.save({ ...row, id: "a1", expiresAt: 0, activeVersionId } as AssetMetadata, 3600);
  await sql.execute("UPDATE assets SET original_version_id = 'v0' WHERE id = 'a1'", []);
  for (const id of later) await versions.save({ ...row, id, assetId: "a1", version: 0 });
  return { sql, assets, versions };
}

test.each([
  ["it is the only one", {}, "v0", 1],
  ["it is active", { activeVersionId: "v0", later: ["v1"] }, "v0", 2],
  ["a later one is the latest", { later: ["v1"] }, "v1", 2],
])("counts, and is served when due: %s", async (_, given, served, count) => {
  const { assets, versions } = await stores(given);
  const expected = { asset: await assets.find("a1"), version: await versions.find(served) };
  expect(expected.version?.id).toBe(served);
  expect(await versions.findServed("a1")).toEqual(expected);
  expect(await versions.findCurrent("a1")).toEqual({ ...expected, count });
});

test("is found by its own ID while another version is active", async () => {
  const { assets, versions } = await stores({ activeVersionId: "v1", later: ["v1"] });
  expect(await versions.findServed("v0")).toEqual({ asset: await assets.find("a1"), version: await versions.find("v0") });
});

test("is neither served nor counted once it was deleted, even if it was active", async () => {
  const { sql, assets, versions } = await stores({ activeVersionId: "v0", later: ["v1"] });
  await sql.execute("UPDATE assets SET original_deleted_at = 1 WHERE id = 'a1'", []);
  const expected = { asset: await assets.find("a1"), version: await versions.find("v1") };
  expect(await versions.findServed("a1")).toEqual(expected);
  expect(await versions.findCurrent("a1")).toEqual({ ...expected, count: 1 });
  expect(await versions.findServed("v0")).toBeNull();
});

test("the reads find their rows by an index, and the latest version without sorting them all", async () => {
  const { sql, versions } = await stores();
  const batch = vi.spyOn(sql, "batch");
  await versions.findServed("a1");
  await versions.findCurrent("a1");
  const planner = new DatabaseSync(":memory:");
  for (const file of readdirSync(DOMAIN_MIGRATIONS.dir).filter((name) => name.endsWith(".sql")).sort()) {
    planner.exec(readFileSync(join(DOMAIN_MIGRATIONS.dir, file), "utf8"));
  }
  const steps = batch.mock.calls.flat(2).flatMap(({ sql }) =>
    planner.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(({ detail }) => String(detail)));
  expect(steps.filter((step) => /^SEARCH asset_versions\b/.test(step))).not.toEqual([]);
  expect(steps.filter((step) => /^SCAN (assets|asset_versions)\b|TEMP B-TREE/.test(step))).toEqual([]);
});
