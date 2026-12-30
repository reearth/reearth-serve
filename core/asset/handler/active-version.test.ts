import { describe, expect, test } from "vitest";
import { ASSET_ID, protect, VERSION_ID } from "../../../adapters/memory/fixture";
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
      const written = await update(...args);
      f.metadata.assets.delete(ASSET_ID);
      return written;
    };
    const res = await send(f, VERSION_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "asset_not_found", status: res.status });
    expect(f.metadata.assets.has(ASSET_ID)).toBe(false);
  });
});

describe("a PATCH with a version it cannot activate", () => {
  const patch = async (before: "restricted" | "password", body: object) => {
    const f = await twoAssets();
    if (before === "password") await protect(f.metadata, ASSET_ID, "correct-horse-battery");
    else await f.metadata.setProtection(ASSET_ID, { access: before });
    const state = async () => structuredClone([f.metadata.assets.get(ASSET_ID), await f.metadata.findProtection(ASSET_ID)]);
    const unchanged = await state();
    const res = await f.app.request(`/api/v1/assets/${ASSET_ID}`, {
      method: "PATCH", headers: { ...f.auth, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: res.status, state: await state(), unchanged };
  };

  test.each([
    ["restricted", { access: "public" }],
    ["password", { access: "public" }],
    ["password", { access: "restricted" }],
    ["password", { access: "password", password: "another-long-password" }],
  ] as const)("leaves a %s asset as it was when it asks for %o", async (before, access) => {
    for (const activeVersionId of [OTHER, "unknownversion01"]) {
      const { status, state, unchanged } = await patch(before, { ...access, activeVersionId, description: "new" });
      expect(status).toBe(404);
      expect(state).toEqual(unchanged);
    }
  });

  test("applies both when the version is its own", async () => {
    const { status, state: [asset, protection] } = await patch("password", { access: "restricted", activeVersionId: VERSION_ID, description: "new" });
    expect(status).toBe(200);
    expect(asset).toMatchObject({ access: "restricted", activeVersionId: VERSION_ID, description: "new" });
    expect(protection).toBeNull();
  });
});
