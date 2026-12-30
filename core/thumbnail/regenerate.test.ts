import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../app";
import type { Deps } from "../types";
import { MAX_WINDOW_MS } from "../limits/port";
import { purgeRequestLimits } from "../limits/usecase";
import { handleScheduled } from "../cleanup/handler";
import { OWNER_HOURLY_CAP, regenerateThumbnails, VERSION_COOLDOWN_MS } from "./regenerate";
import { ISOLATE_INLINE_LIMITS, type ThumbnailGenerators } from "./port";
import { GIF, INLINE_ONLY, jpegWithScans, png, put, sha256, WITH_CONTAINER, world } from "../../runtime/node/thumbnail-fixture";

// Uploads are checked against the clock of the database, which stays real.
const NOW = Date.now();
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type App = ReturnType<typeof createApp>;
type Upload = { type?: string; name?: string; headers?: Record<string, string> };

async function upload(app: App, path: string, session: string | null, bytes: Uint8Array<ArrayBuffer>, { type = "image/png", name = "a.png", headers }: Upload = {}) {
  const res = await app.request(path, {
    method: "POST", body: bytes,
    headers: { "Content-Type": type, "X-Filename": name, "Content-Length": String(bytes.length), ...(session && { "X-Session-Id": session }), ...headers },
  });
  expect(res.status).toBe(201);
  return { session: session ?? res.headers.get("X-Session-Id")!, body: await res.json() as { asset: { id: string }; version: { id: string } } };
}

/** An app with one anonymous image uploaded and its upload message drained. */
async function setup(generators: ThumbnailGenerators = INLINE_ONLY, bytes = png(200, 200), as: Upload = {}, override: Partial<Deps> = {}) {
  const { deps, queue } = world(generators);
  const app = createApp({ ...deps, ...override });
  const { session, body } = await upload(app, "/api/v1/assets", null, bytes, as);
  await queue.receive();
  const post = (path: string, headers: Record<string, string> = { "X-Session-Id": session }) =>
    app.request(`/api/v1/assets/${path}`, { method: "POST", headers });
  return { deps, queue, app, session, id: body.asset.id, post };
}

const queued = async (queue: Awaited<ReturnType<typeof setup>>["queue"]) => (await queue.receive()).map((m) => m.body);

describe("a request for thumbnails", () => {
  test("queues a first upload without a version", async () => {
    const { id, post, queue } = await setup();
    const res = await post(`${id}/thumbnails`);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ assetId: id, requestedAt: NOW });
    expect(await queued(queue)).toEqual([{ assetId: id, sourceKey: `assets/${id}/a.png`, contentType: "image/png", size: png(200, 200).length }]);
  });

  test("queues version 0 as the asset's own upload, and one request counts for both routes", async () => {
    const { deps, queue } = world(INLINE_ONLY, { ORIGINAL_VERSIONS: "on" });
    const app = createApp(deps);
    const { session, body: { asset: { id } } } = await upload(app, "/api/v1/assets", null, png(200, 200));
    await queue.receive();
    const original = (await deps.versions.findLatest(id))!;
    const post = (path: string) => app.request(`/api/v1/assets/${path}`, { method: "POST", headers: { "X-Session-Id": session } });
    const res = await post(`${id}/versions/${original.id}/thumbnails`);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ assetId: id, versionId: original.id, requestedAt: NOW });
    expect(await queued(queue)).toEqual([{ assetId: id, sourceKey: `assets/${id}/a.png`, contentType: "image/png", size: png(200, 200).length }]);
    expect((await post(`${id}/thumbnails`)).status).toBe(429);
  });

  test("queues the active version by asset, and the named one by version", async () => {
    const { id, post, queue, app, session } = await setup();
    const one = (await upload(app, `/api/v1/assets/${id}`, session, png(20, 20))).body.version.id;
    vi.setSystemTime(NOW + 1);
    const two = (await upload(app, `/api/v1/assets/${id}`, session, png(30, 30))).body.version.id;
    await queue.receive();
    await app.request(`/api/v1/assets/${id}/active-version`, {
      method: "PUT", headers: { "X-Session-Id": session, "Content-Type": "application/json" }, body: JSON.stringify({ versionId: one }),
    });
    expect((await post(`${id}/thumbnails`)).status).toBe(202);
    expect((await post(`${id}/versions/${two}/thumbnails`)).status).toBe(202);
    expect((await queued(queue)).map((m) => [m.versionId, m.sourceKey])).toEqual([
      [one, `assets/${id}/v/${one}/a.png`], [two, `assets/${id}/v/${two}/a.png`],
    ]);
  });

  test("reads a source whose bytes are a blob, for a first upload and for a version", async () => {
    const { app, deps, queue, session } = await setup();
    const declared = (bytes: Uint8Array<ArrayBuffer>) => ({ headers: { "X-Content-SHA256": sha256(bytes) } });
    const [first, second] = [png(40, 40), png(50, 50)];
    const id = (await upload(app, "/api/v1/assets", session, first, declared(first))).body.asset.id;
    const post = (path: string) => app.request(`/api/v1/assets/${path}`, { method: "POST", headers: { "X-Session-Id": session } });
    await queue.receive();
    expect((await post(`${id}/thumbnails`)).status).toBe(202);
    const version = (await upload(app, `/api/v1/assets/${id}`, session, second, declared(second))).body.version.id;
    const [assetMessage] = await queued(queue);
    expect((await post(`${id}/versions/${version}/thumbnails`)).status).toBe(202);
    const [versionMessage] = await queued(queue);

    const blobKeys = [(await deps.metadata.find(id))!.blobKey, (await deps.versions.find(version))!.blobKey];
    for (const key of blobKeys) expect(key).toMatch(/^blobs\//);
    expect([assetMessage.sourceKey, versionMessage.sourceKey]).toEqual(blobKeys);
  });

  test("is 404 for another session, no session, an unknown asset and another asset's version", async () => {
    const { id, post, queue, app, session } = await setup();
    const other = await upload(app, "/api/v1/assets", null, png(9, 9));
    const theirs = (await upload(app, `/api/v1/assets/${other.body.asset.id}`, other.session, png(9, 9))).body.version.id;
    await queue.receive();
    const missing = await post("0000000000000000/thumbnails");
    const foreign = await post(`${id}/thumbnails`, { "X-Session-Id": other.session });
    expect([missing.status, foreign.status]).toEqual([404, 404]);
    expect(await foreign.json()).toEqual(await missing.json());
    expect((await post(`${id}/thumbnails`, {})).status).toBe(404);
    expect((await post(`${id}/versions/${theirs}/thumbnails`, { "X-Session-Id": session })).status).toBe(404);
    expect(await queued(queue)).toEqual([]);
  });
});

describe("a request that cannot work says so, and is not counted", () => {
  test.each<[string, number, ThumbnailGenerators, Uint8Array<ArrayBuffer>, Upload]>([
    ["a text file", 422, INLINE_ONLY, new Uint8Array(5), { type: "text/plain", name: "a.txt" }],
    ["an archive with an image type", 422, INLINE_ONLY, png(5, 5), { name: "a.zip" }],
    ["a gzip-stored image", 422, INLINE_ONLY, new Uint8Array(gzipSync(png(5, 5))), { headers: { "Content-Encoding": "gzip" } }],
    ["more pixels than any generator takes", 422, WITH_CONTAINER, png(1, 1, { width: 65535, height: 65535 }), {}],
    ["a JPEG with too many scans", 422, WITH_CONTAINER, jpegWithScans(101), { type: "image/jpeg", name: "a.jpg" }],
    ["a GIF without a container", 501, INLINE_ONLY, GIF, { type: "image/gif", name: "a.gif" }],
    ["too many pixels without a container", 501, INLINE_ONLY, png(1, 1, { width: 4000, height: 4000 }), {}],
    ["bytes that are no image", 501, INLINE_ONLY, new Uint8Array(50), {}],
    ["a runtime without generators", 501, { inline: null, container: false }, png(5, 5), {}],
  ])("%s: %i", async (_, status, generators, bytes, as) => {
    const { id, post, queue } = await setup(generators, bytes, as);
    for (let i = 0; i < 2; i++) {
      const res = await post(`${id}/thumbnails`);
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({
        status, code: status === 422 ? "thumbnail_unsupported" : "thumbnails_unavailable", detail: expect.stringMatching(/thumbnail/i),
      });
    }
    expect(await queued(queue)).toEqual([]);
  });

  test("a server that takes no anonymous uploads: 401 for a session, by both routes", async () => {
    const { deps, id, session, queue } = await setup();
    const app = createApp({ ...deps, anonymousUploadEnabled: false });
    for (const path of [`${id}/thumbnails`, `${id}/versions/0123456789abcdef/thumbnails`]) {
      expect((await app.request(`/api/v1/assets/${path}`, { method: "POST", headers: { "X-Session-Id": session } })).status).toBe(401);
    }
    expect(await queued(queue)).toEqual([]);
  });

  test("no queue: 501", async () => {
    const { id, post } = await setup(INLINE_ONLY, png(5, 5), {}, { thumbnailQueue: null });
    const res = await post(`${id}/thumbnails`);
    expect(res.status).toBe(501);
    expect(await res.json()).toMatchObject({ status: 501, code: "thumbnails_unavailable" });
  });

  test("a source that cannot be read is an error, and the next request works", async () => {
    const { id, post, deps } = await setup();
    vi.spyOn(deps.storage, "get").mockRejectedValueOnce(new Error("storage is down"));
    expect((await post(`${id}/thumbnails`)).status).toBe(500);
    expect((await post(`${id}/thumbnails`)).status).toBe(202);
  });

  test("a source that is gone: 409", async () => {
    const { id, post, deps } = await setup();
    await deps.storage.delete(`assets/${id}/a.png`);
    for (let i = 0; i < 2; i++) {
      const res = await post(`${id}/thumbnails`);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ status: 409, code: "source_missing" });
    }
  });
});

test("the stored object decides, not the row: one replaced by a larger file needs the container", async () => {
  const { id, post, deps } = await setup();
  const larger = new Uint8Array(ISOLATE_INLINE_LIMITS.maxBytes + 1);
  larger.set(png(10, 10));
  await put(deps, `assets/${id}/a.png`, larger);
  expect((await post(`${id}/thumbnails`)).status).toBe(501);
});

test("a JPEG whose frame comes after the part that is read is still queued", async () => {
  const segment = [0xff, 0xe1, 0xff, 0xff, ...new Array(0xffff - 2).fill(0)];
  const frame = [0xff, 0xc0, 0, 17, 8, 0, 16, 0, 16, 3, ...new Array(20).fill(0)];
  const bytes = new Uint8Array([0xff, 0xd8, ...Array(5).fill(segment).flat(), ...frame]);
  const { id, post } = await setup(INLINE_ONLY, bytes);
  expect((await post(`${id}/thumbnails`)).status).toBe(202);
});

describe("limits", () => {
  test("ten requests at once queue one, and the cooldown ends when Retry-After says", async () => {
    const { id, post, queue } = await setup();
    const all = await Promise.all(Array.from({ length: 10 }, () => post(`${id}/thumbnails`)));
    expect(all.map((r) => r.status).sort()).toEqual([202, ...Array(9).fill(429)]);
    expect(all.find((r) => r.status === 429)!.headers.get("Retry-After")).toBe("300");
    expect(await queued(queue)).toHaveLength(1);

    vi.setSystemTime(NOW + VERSION_COOLDOWN_MS - 1);
    const late = await post(`${id}/thumbnails`);
    expect(await late.json()).toMatchObject({ status: 429, code: "rate_limited" });
    expect([late.status, late.headers.get("Retry-After")]).toEqual([429, "1"]);
    vi.setSystemTime(NOW + VERSION_COOLDOWN_MS);
    expect((await post(`${id}/thumbnails`)).status).toBe(202);
  });

  test("a request over a limit reads nothing from storage", async () => {
    const { id, post, deps } = await setup();
    const get = vi.spyOn(deps.storage, "get");
    expect((await post(`${id}/thumbnails`)).status).toBe(202);
    expect(get).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) expect((await post(`${id}/thumbnails`)).status).toBe(429);
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("the same version cannot be asked for by both routes", async () => {
    const { id, post, app, session } = await setup();
    const version = (await upload(app, `/api/v1/assets/${id}`, session, png(20, 20))).body.version.id;
    expect((await post(`${id}/thumbnails`)).status).toBe(202);
    expect((await post(`${id}/versions/${version}/thumbnails`)).status).toBe(429);
  });

  test("the hourly cap holds across a session's images, spares other sessions, and does not start the cooldown it refuses", async () => {
    const { id, post, app, session, queue } = await setup();
    const ids = [id];
    while (ids.length <= OWNER_HOURLY_CAP) ids.push((await upload(app, "/api/v1/assets", session, png(5, 5))).body.asset.id);
    const statuses = await Promise.all(ids.map(async (each) => (await post(`${each}/thumbnails`)).status));
    expect(statuses.filter((s) => s === 202)).toHaveLength(OWNER_HOURLY_CAP);
    const refused = ids[statuses.indexOf(429)];
    expect((await post(`${refused}/thumbnails`)).headers.get("Retry-After")).toBe("3600");

    const other = await upload(app, "/api/v1/assets", null, png(5, 5));
    expect((await post(`${other.body.asset.id}/thumbnails`, { "X-Session-Id": other.session })).status).toBe(202);

    await queue.receive(1000);
    vi.setSystemTime(NOW + 60 * 60 * 1000);
    expect((await post(`${refused}/thumbnails`)).status).toBe(202);
  });

  test("a queue failure reaches the caller and gives the request back", async () => {
    let down = true;
    const { id, post } = await setup(INLINE_ONLY, png(5, 5), {}, {
      thumbnailQueue: { send: async () => { if (down) throw new Error("queue down"); } },
    });
    for (let i = 0; i < OWNER_HOURLY_CAP + 1; i++) {
      const res = await post(`${id}/thumbnails`);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ status: 503, code: "thumbnail_queue_unavailable" });
    }
    down = false;
    vi.setSystemTime(NOW + VERSION_COOLDOWN_MS - 1);
    expect((await post(`${id}/thumbnails`)).status).toBe(202);
    const again = await post(`${id}/thumbnails`);
    expect([again.status, again.headers.get("Retry-After")]).toEqual([429, String(VERSION_COOLDOWN_MS / 1000)]);
  });

  test("the hourly cap of a project holds whoever uploaded, and spares other projects", async () => {
    const { id, deps } = await setup();
    const first = (await deps.metadata.find(id))!;
    const request = async (n: number, projectId: string) => {
      const asset = { ...first, id: `asset-${n}`, projectId, sessionId: `session-${n}` };
      await put(deps, `assets/${asset.id}/a.png`, png(5, 5));
      return (await regenerateThumbnails(deps, asset, null, NOW)).ok;
    };
    for (let n = 0; n < OWNER_HOURLY_CAP; n++) expect(await request(n, "p1")).toBe(true);
    expect(await request(100, "p1")).toBe(false);
    expect(await request(100, "p2")).toBe(true);
  });

  test("the cron removes closed windows only", async () => {
    const { id, post, deps } = await setup();
    await post(`${id}/thumbnails`);
    expect(await purgeRequestLimits(deps.requestLimits, NOW + MAX_WINDOW_MS)).toBe(0);
    vi.setSystemTime(NOW + MAX_WINDOW_MS + 1);
    await handleScheduled(deps);
    expect(await purgeRequestLimits(deps.requestLimits, NOW + 2 * MAX_WINDOW_MS)).toBe(0);
    await deps.requestLimits.take({ key: "k", limit: 1, windowMs: 1 }, NOW);
    expect(await purgeRequestLimits(deps.requestLimits, NOW + 2 * MAX_WINDOW_MS)).toBe(1);
  });
});

test("a caller cannot write the marker", async () => {
  const { id, app, session } = await setup();
  const forged = { generatedAt: 1, sizes: ["lg"] };
  const { version } = (await upload(app, `/api/v1/assets/${id}`, session, png(5, 5), { headers: { "X-Thumbnails": JSON.stringify(forged) } })).body;
  const patch = (path: string, body: object) => app.request(`/api/v1/assets/${path}`, {
    method: "PATCH", headers: { "X-Session-Id": session, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  for (const [path, key] of [[id, "asset"], [`${id}/versions/${version.id}`, "version"]]) {
    expect((await patch(path, { thumbnails: forged })).status).toBe(400);
    expect((await patch(path, { meta: { thumbnails: forged } })).status).toBe(400);
    const res = await patch(path, { userMeta: { thumbnails: forged } });
    expect(res.status).toBe(200);
    const row = (await res.json() as Record<string, Record<string, unknown>>)[key];
    expect(row.thumbnails).toBeUndefined();
    expect(row.userMeta).toEqual({ thumbnails: forged });
  }
});
