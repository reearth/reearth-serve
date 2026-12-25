import { describe, expect, test } from "vitest";
import { ASSET_ID, VERSION_ID } from "../../../adapters/memory/fixture";
import { siteFixture } from "../../../adapters/memory/site-fixture";

const OTHER = "otherversion0001";

async function twoAssets() {
  const f = await siteFixture();
  const version = f.versions.versions.get(VERSION_ID)!;
  f.metadata.assets.set("otherasset000001", { ...f.metadata.assets.get(ASSET_ID)!, id: "otherasset000001", activeVersionId: OTHER });
  f.versions.versions.set(OTHER, { ...version, id: OTHER, assetId: "otherasset000001" });
  return f;
}

describe.each([
  ["PATCH /assets/:id", "PATCH", `/api/v1/assets/${ASSET_ID}`, "activeVersionId"],
  ["PUT /assets/:id/active-version", "PUT", `/api/v1/assets/${ASSET_ID}/active-version`, "versionId"],
])("%s", (_, method, path, field) => {
  const send = (f: Awaited<ReturnType<typeof twoAssets>>, id: string) =>
    f.app.request(path, { method, headers: { ...f.auth, "Content-Type": "application/json" }, body: JSON.stringify({ [field]: id }) });

  test.each([["another asset", OTHER], ["no asset", "unknownversion01"]])("refuses a version of %s and changes nothing", async (_, id) => {
    const f = await twoAssets();
    const before = f.metadata.assets.get(ASSET_ID)!.activeVersionId;
    expect((await send(f, id)).status).toBe(404);
    expect(f.metadata.assets.get(ASSET_ID)!.activeVersionId).toBe(before);
  });

  test("activates a version of its own and answers with it", async () => {
    const f = await twoAssets();
    const res = await send(f, VERSION_ID);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ asset: { id: ASSET_ID, activeVersionId: VERSION_ID, currentVersion: { id: VERSION_ID } } });
  });

  test("answers 404 when the asset is deleted while it is being changed", async () => {
    const f = await twoAssets();
    const update = f.metadata.update.bind(f.metadata);
    f.metadata.update = async (...args) => {
      await update(...args);
      f.metadata.assets.delete(ASSET_ID);
    };
    expect((await send(f, VERSION_ID)).status).toBe(404);
    expect(f.metadata.assets.has(ASSET_ID)).toBe(false);
  });
});
