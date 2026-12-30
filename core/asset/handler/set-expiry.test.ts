import { expectProblem, withDetail } from "../../errors.testing";
import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, SINGLE_FILE_ID, VERSION_ID } from "../../../adapters/memory/fixture";
import { siteFixture } from "../../../adapters/memory/site-fixture";

const NOW = Date.now();
const EXPIRES = NOW + 3_600_000;
const SESSION = "0123456789abcdef";

async function assets(expiresAt: number) {
  const f = await siteFixture();
  await f.deps.sessions.save({ id: SESSION, createdAt: NOW, expiresAt: EXPIRES }, 3600);
  const { projectId: _, ...demo } = f.metadata.assets.get(SINGLE_FILE_ID)!;
  f.metadata.assets.set(SINGLE_FILE_ID, { ...demo, sessionId: SESSION, expiresAt, description: "before" });
  f.metadata.assets.set(ASSET_ID, { ...f.metadata.assets.get(ASSET_ID)!, expiresAt });
  const patch = (id: string, headers: Record<string, string>, body: object) =>
    f.app.request(`/api/v1/assets/${id}`, { method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return {
    metadata: f.metadata,
    row: (id: string) => f.metadata.assets.get(id)!,
    demo: (body: object) => patch(SINGLE_FILE_ID, { "X-Session-Id": SESSION }, body),
    project: (body: object) => patch(ASSET_ID, f.auth, body),
  };
}

describe("the expiry of an asset of a project", () => {
  test("asset and version lists can represent old sizes and deadlines", async () => {
    const { metadata, versions, app, auth } = await siteFixture();
    const asset = metadata.assets.get(ASSET_ID)!;
    const version = versions.versions.get(VERSION_ID)!;
    asset.expiresAt = 1e19;
    asset.originalSize = 2 ** 63;
    version.originalSize = 2 ** 63;
    const list = await app.request("/api/v1/assets", { headers: auth });
    const { assets } = await list.json() as { assets: { id: string }[] };
    const shown = assets.find((a) => a.id === ASSET_ID);
    expect(shown).toHaveProperty("expiresAt", Number.MAX_SAFE_INTEGER);
    expect(shown).not.toHaveProperty("originalSize");
    const history = await app.request(`/api/v1/assets/${ASSET_ID}/versions`, { headers: auth });
    const page = await history.json() as { versions: { id: string }[] };
    const first = page.versions.find((v) => v.id === VERSION_ID);
    expect(first).toBeDefined();
    expect(first).not.toHaveProperty("originalSize");
    expect(asset).toMatchObject({ expiresAt: 1e19, originalSize: 2 ** 63 });
    expect(version.originalSize).toBe(2 ** 63);
  });

  // Node cannot read a larger number back from the database.
  test.each([2 ** 53, -(2 ** 53), 1.5])("cannot be %d, which is not a safe integer", async (expiresAt) => {
    const f = await assets(EXPIRES);
    expect((await f.project({ expiresAt })).status).toBe(400);
    expect(f.row(ASSET_ID).expiresAt).toBe(EXPIRES);
  });

  test("can be the largest safe integer", async () => {
    const f = await assets(EXPIRES);
    expect((await f.project({ expiresAt: Number.MAX_SAFE_INTEGER })).status).toBe(200);
    expect(f.row(ASSET_ID).expiresAt).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("the expiry of an asset without a project", () => {
  test.each([{ spa: true }, { access: "restricted" }])("refuses project settings %j", async (settings) => {
    const f = await assets(EXPIRES);
    await expectProblem(await f.demo(settings), 400, "asset_without_project");
  });

  test.each([
    ["later", EXPIRES + 1],
    ["never", null],
  ])("cannot be moved to %s, and nothing else in the request is changed", async (_, expiresAt) => {
    const f = await assets(EXPIRES);
    const res = await f.demo({ expiresAt, description: "after" });
    await expectProblem(res, 400, "asset_without_project");
    expect(f.row(SINGLE_FILE_ID)).toMatchObject({ expiresAt: EXPIRES, description: "before" });
  });

  test.each([["sooner", EXPIRES - 1000], ["the past", 1], ["the same time", EXPIRES]])("can be set to %s", async (_, expiresAt) => {
    const f = await assets(EXPIRES);
    expect((await f.demo({ expiresAt })).status).toBe(200);
    expect(f.row(SINGLE_FILE_ID).expiresAt).toBe(expiresAt);
  });

  test("can be set when it has none", async () => {
    const f = await assets(0);
    const before = f.row(SINGLE_FILE_ID);
    const res = await f.demo({ expiresAt: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ asset: { id: SINGLE_FILE_ID } });
    expect(f.row(SINGLE_FILE_ID)).toEqual(before);
    expect((await f.demo({ expiresAt: EXPIRES })).status).toBe(200);
    expect(f.row(SINGLE_FILE_ID).expiresAt).toBe(EXPIRES);
  });

  describe("while another request changes the asset", () => {
    /** Runs `change` after the request has read the asset and before it writes. */
    const beforeTheWrite = (f: Awaited<ReturnType<typeof assets>>, change: () => unknown, afterwards = () => {}) => {
      const update = f.metadata.update.bind(f.metadata);
      vi.spyOn(f.metadata, "update").mockImplementationOnce(async (...args) => {
        await change();
        const written = await update(...args);
        afterwards();
        return written;
      });
    };
    const move = (f: Awaited<ReturnType<typeof assets>>, expiresAt: number) =>
      f.metadata.assets.set(SINGLE_FILE_ID, { ...f.row(SINGLE_FILE_ID), expiresAt });

    test("cannot be moved later than what that request set", async () => {
      const f = await assets(EXPIRES);
      let first = 0;
      beforeTheWrite(f, async () => { first = (await f.demo({ expiresAt: EXPIRES - 2000 })).status; });
      const res = await f.demo({ expiresAt: EXPIRES - 1000, description: "after" });
      expect([first, res.status]).toEqual([200, 400]);
      expect(await expectProblem(res, 400, "asset_without_project")).toEqual(withDetail("An asset without a project can expire sooner, not later"));
      expect(f.row(SINGLE_FILE_ID)).toMatchObject({ expiresAt: EXPIRES - 2000, description: "before" });
    });

    test.each([["no later", EXPIRES - 2000], ["sooner", EXPIRES - 3000]])("can be set to %s than what that request set", async (_, expiresAt) => {
      const f = await assets(EXPIRES);
      let first = 0;
      beforeTheWrite(f, async () => { first = (await f.demo({ expiresAt: EXPIRES - 2000 })).status; });
      expect([(await f.demo({ expiresAt })).status, first]).toEqual([200, 200]);
      expect(f.row(SINGLE_FILE_ID).expiresAt).toBe(expiresAt);
    });

    test("answers 404 when the asset is gone", async () => {
      const f = await assets(EXPIRES);
      beforeTheWrite(f, () => f.metadata.delete(SINGLE_FILE_ID));
      expect((await f.demo({ expiresAt: EXPIRES - 1000 })).status).toBe(404);
    });

    test("is set when the asset allows it again by the second look", async () => {
      const f = await assets(EXPIRES);
      beforeTheWrite(f, () => move(f, EXPIRES - 2000), () => move(f, EXPIRES));
      expect((await f.demo({ expiresAt: EXPIRES - 1000 })).status).toBe(200);
      expect(f.row(SINGLE_FILE_ID).expiresAt).toBe(EXPIRES - 1000);
    });
  });
});

test.each([["later", EXPIRES + 1], ["never", null]])("the expiry of a project's asset can be moved to %s", async (_, expiresAt) => {
  const f = await assets(EXPIRES);
  expect((await f.project({ expiresAt })).status).toBe(200);
  expect(f.row(ASSET_ID).expiresAt).toBe(expiresAt ?? 0);
});

test.each([0, -1])("expiresAt rejects %i and explains how to clear it", async (expiresAt) => {
  const f = await assets(EXPIRES);
  for (const patch of [f.project, f.demo]) {
    const res = await patch({ expiresAt, description: null });
    const body = await expectProblem(res, 400, "invalid_request", "expiresAt");
    expect(body).toMatchObject({ errors: [{ detail: expect.stringMatching(/null.*never/i) }] });
  }
  expect(f.row(ASSET_ID).expiresAt).toBe(EXPIRES);
  expect(f.row(SINGLE_FILE_ID)).toMatchObject({ expiresAt: EXPIRES, description: "before" });
});
