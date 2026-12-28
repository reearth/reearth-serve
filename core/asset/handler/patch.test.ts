import { expect, test, vi } from "vitest";
import { createSqliteClient } from "../../../adapters/memory/sqlite-node";
import { buildNodeRuntime } from "../../../runtime/node/deps";
import { createApp } from "../../app";
import { BearerCredential } from "../../auth/types";
import { cleanupExpiredAssets } from "../../cleanup/usecase";
import { expectProblem } from "../../errors.testing";
import type { AssetMetadata } from "../model";

async function setup(fields: Pick<AssetMetadata, "expiresAt" | "description" | "userMeta"> = {
  expiresAt: 1, description: "keep", userMeta: { key: null },
}) {
  const db = createSqliteClient();
  const { deps } = buildNodeRuntime({ ORIGINAL_VERSIONS: "on" }, db);
  await deps.projects.save({ id: "p", name: "P", ownerId: "owner", createdAt: 1, updatedAt: 1 });
  const file = { filename: "f", contentType: "text/plain", size: 1, createdAt: 1 };
  await deps.writes.createAsset({ asset: { ...file, id: "a", projectId: "p", ...fields } });
  await deps.writes.createVersion({ version: { ...file, id: "v", assetId: "a", version: 1, userMeta: { value: 1 } } });
  const app = createApp({ ...deps, tenancy: {
    enter: () => deps.tenancy.enter({ kind: "user", sub: "owner", credential: new BearerCredential("fixture") }),
  } });
  const patch = (body: object, version?: string) => app.request("/api/v1/assets/a" + (version ? "/versions/" + version : ""), {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const events = async () => (await db.execute("SELECT type, data FROM events WHERE type IN ('asset.updated', 'asset.version.updated') ORDER BY seq"))
    .rows.map(row => ({ type: row.type, ...JSON.parse(String(row.data)) }));
  const row = async () => (await db.execute("SELECT description, user_meta, expires_at FROM assets WHERE id = 'a'")).rows[0];
  return { db, deps, patch, row, events };
}

const clearFields = { description: null, userMeta: null, expiresAt: null };

test("clearing asset fields omits them and records only the changed names once", async () => {
  const { patch, row, events } = await setup();
  const change = async (fields: object) => {
    const res = await patch(fields);
    expect(res.status).toBe(200);
    return (await res.json() as { asset: object }).asset;
  };
  const values = { description: "", userMeta: {}, expiresAt: 2 };
  expect(await change(values)).toMatchObject(values);
  expect(await change({})).toMatchObject(values);
  expect(await row()).toEqual({ description: "", user_meta: "{}", expires_at: 2 });
  for (const body of [clearFields, clearFields, {}]) {
    const asset = await change(body);
    for (const key of Object.keys(clearFields)) expect(asset).not.toHaveProperty(key);
    expect(await row()).toEqual({ description: null, user_meta: null, expires_at: 0 });
  }
  const event = { type: "asset.updated", assetId: "a", fields: ["description", "expiresAt", "userMeta"] };
  expect(await events()).toEqual([event, event]);
});

test("clearing an empty description records only that field when the others are unset", async () => {
  const { patch, row, events } = await setup({ description: "", expiresAt: 0 });
  expect((await patch(clearFields)).status).toBe(200);
  expect(await row()).toEqual({ description: null, user_meta: null, expires_at: 0 });
  expect(await events()).toEqual([{ type: "asset.updated", assetId: "a", fields: ["description"] }]);
});

test("changing access and clearing asset fields leaves each version's metadata intact", async () => {
  const { deps, patch, row } = await setup();
  const res = await patch({ access: "restricted", ...clearFields });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ asset: { access: "restricted", currentVersion: { userMeta: { value: 1 } } } });
  expect((await deps.metadata.find("a"))?.access).toBe("restricted");
  expect(await row()).toEqual({ description: null, user_meta: null, expires_at: 0 });
  expect((await deps.versions.findByAssetAndNumber("a", 0))?.userMeta).toEqual({ key: null });
});

test.each(["description", "userMeta", "expiresAt"])("clearing only %s leaves other asset fields alone", async (field) => {
  const { patch, row, events } = await setup();
  const before = await row();
  const res = await patch({ [field]: null });
  expect(res.status).toBe(200);
  expect(await res.json()).not.toHaveProperty("asset." + field);
  const cleared = field === "expiresAt" ? { expires_at: 0 } : field === "userMeta" ? { user_meta: null } : { description: null };
  expect(await row()).toEqual({ ...before, ...cleared });
  expect(await events()).toEqual([{ type: "asset.updated", assetId: "a", fields: [field] }]);
});

test("clearing a pin selects the latest version", async () => {
  const { deps, patch, events } = await setup();
  const original = (await deps.versions.findByAssetAndNumber("a", 0))!;
  const pinned = await patch({ activeVersionId: original.id });
  expect(await pinned.json()).toMatchObject({ asset: { currentVersion: { version: 0 } } });
  const latest = await patch({ activeVersionId: null });
  const body = await latest.json();
  expect(body).not.toHaveProperty("asset.activeVersionId");
  expect(body).toMatchObject({ asset: { currentVersion: { version: 1 } } });
  expect(await events()).toEqual([]);
});

test("versions including the original clear their own metadata once", async () => {
  const { db, deps, patch, events, row } = await setup();
  const original = (await deps.versions.findByAssetAndNumber("a", 0))!;
  for (const id of [original.id, "v"]) {
    const send = async (body: object) => {
      const res = await patch(body, id);
      expect(res.status).toBe(200);
      return res.json();
    };
    expect(await send({ userMeta: {} })).toMatchObject({ version: { userMeta: {} } });
    expect(await send({})).toMatchObject({ version: { userMeta: {} } });
    for (let i = 0; i < 2; i++) expect(await send({ userMeta: null })).not.toHaveProperty("version.userMeta");
  }
  expect((await db.execute("SELECT original_user_meta FROM assets")).rows).toEqual([{ original_user_meta: null }]);
  expect((await db.execute("SELECT user_meta FROM asset_versions")).rows).toEqual([{ user_meta: null }]);
  expect((await row()).user_meta).toBe('{"key":null}');
  expect(await events()).toEqual([original.id, original.id, "v", "v"].map(versionId => ({
    type: "asset.version.updated", assetId: "a", versionId, version: versionId === "v" ? 1 : 0, fields: ["userMeta"],
  })));
});

test("invalid fields leave the asset and its events untouched", async () => {
  const { deps, patch, row, events } = await setup();
  const before = await row();
  const invalid = { description: [0, -1], userMeta: [0, -1, ""], expiresAt: [0, -1, ""], access: [null], password: [null], spa: [null] };
  for (const [field, values] of Object.entries(invalid)) {
    for (const value of values) {
      await expectProblem(await patch({ [field]: value }), 400, "invalid_request", field);
      if (field === "userMeta") await expectProblem(await patch({ userMeta: value }, "v"), 400, "invalid_request", field);
    }
  }
  await expectProblem(await patch({ access: "restricted", expiresAt: 0, description: null }), 400, "invalid_request", "expiresAt");
  expect((await deps.metadata.find("a"))?.access).toBe("public");
  expect(await row()).toEqual(before);
  expect(await events()).toEqual([]);
});

test("a projectless asset cannot lose a deadline set before the write", async () => {
  const { db, deps, events } = await setup();
  const sessionId = "0123456789abcdef";
  await deps.writes.createAsset({ asset: { id: "demo", filename: "f", contentType: "text/plain", size: 1, createdAt: 1, expiresAt: 0, sessionId } });
  vi.spyOn(deps.sessions, "find").mockResolvedValue({ id: sessionId, createdAt: 1, expiresAt: Date.now() + 60000 });
  const app = createApp(deps);
  const patch = (body: object) => app.request("/api/v1/assets/demo", {
    method: "PATCH", headers: { "Content-Type": "application/json", "X-Session-Id": sessionId }, body: JSON.stringify(body),
  });
  const clear = { expiresAt: null };
  const before = await deps.metadata.find("demo");
  expect((await patch(clear)).status).toBe(200);
  expect(await deps.metadata.find("demo")).toEqual(before);

  const update = deps.metadata.update.bind(deps.metadata);
  vi.spyOn(deps.metadata, "update").mockImplementationOnce(async (...args) => {
    await patch({ expiresAt: 100 });
    return update(...args);
  });
  await expectProblem(await patch({ ...clear, description: "new" }), 400, "asset_without_project");
  await expectProblem(await patch(clear), 400, "asset_without_project");
  expect((await db.execute("SELECT description, expires_at FROM assets WHERE id = 'demo'")).rows)
    .toEqual([{ description: null, expires_at: 100 }]);
  expect(await events()).toEqual([]);
});

test("cleanup keeps a file with a cleared expiry and deletes it after a past expiry", async () => {
  const { deps, patch } = await setup();
  const key = "assets/a/f";
  await deps.storage.put(key, new Blob(["x"]).stream(), "text/plain", 1);
  const cleanup = () => cleanupExpiredAssets(deps.metadata, deps.storage, deps.jobs, deps);
  expect((await patch({ expiresAt: null })).status).toBe(200);
  expect((await cleanup()).deletedAssets).toEqual([]);
  expect(await deps.storage.head(key)).not.toBeNull();
  expect((await patch({ expiresAt: 1 })).status).toBe(200);
  expect((await cleanup()).deletedAssets).toEqual(["a"]);
  expect(await deps.storage.head(key)).toBeNull();
});
