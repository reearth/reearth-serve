import { beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import type { ThumbnailGeneratorParams } from "../../core/container/port";
import { runCron } from "./cron";
import { buildNodeRuntime, type NodeRuntime } from "./deps";
import { createNodeHandler } from "./index";
import { consumeThumbnails } from "../../core/thumbnail/consumer";
import { message, png, put } from "./thumbnail-fixture";
import { ThumbnailThread } from "./thumbnail/generator";

let warnings: string[];
beforeEach(() => {
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((...parts) => void warnings.push(parts.join(" ")));
});

async function enqueue({ deps, thumbnailQueue }: NodeRuntime, id: string, image: Uint8Array<ArrayBuffer>): Promise<void> {
  const file = { contentType: "image/png", size: image.byteLength };
  const sourceKey = `assets/${id}/photo.png`;
  await deps.metadata.save({ id, filename: "photo.png", ...file, createdAt: 1, expiresAt: 0 }, 0);
  await put(deps, sourceKey, image);
  await thumbnailQueue.send({ assetId: id, sourceKey, ...file });
}

test("one tick stores the thumbnails of good images and gives up on bad ones, while requests are answered", async () => {
  const runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true" });
  await enqueue(runtime, "bomb", png(16_000, 1, { width: 16_000, height: 16_000 }));
  await enqueue(runtime, "cut", png(300, 300).slice(0, 80));
  await enqueue(runtime, "text", new TextEncoder().encode("not an image"));
  await enqueue(runtime, "good", png(300, 200));

  let done = false;
  const tick = runCron(runtime).finally(() => (done = true));
  const health = await createNodeHandler(runtime)(new Request("http://localhost:8788/api/v1/health", { headers: { Host: "localhost:8788" } }));
  expect(health.status).toBe(200);
  expect(done).toBe(false);

  expect(await tick).toMatchObject({ thumbnail: 4 });
  expect(await runtime.thumbnailQueue.depth()).toBe(0);
  expect(await runtime.deps.storage.head("assets/good/_thumbs/sm.webp")).not.toBeNull();
  expect((await runtime.deps.metadata.find("good"))?.thumbnails?.sizes).toEqual(["xs", "sm"]);
  expect(warnings).toEqual([
    "No thumbnails for bomb: This server cannot generate thumbnails for an image over 16000000 pixels",
    expect.stringMatching(/^No thumbnails for cut: the PNG source cannot be decoded/),
    "No thumbnails for text: This server cannot generate thumbnails for an image whose dimensions cannot be read",
  ]);
}, 60_000);

test("a container gets only what this process does not take", async () => {
  const runtime = buildNodeRuntime({ THUMBNAIL_MAX_MEGAPIXELS: "1" });
  const asked: ThumbnailGeneratorParams[] = [];
  runtime.deps.containers = {
    archiveExtractorAvailable: false,
    thumbnailGeneratorAvailable: true,
    integrityVerifierAvailable: false,
    launchArchiveExtractor: async () => {},
    verifyIntegrity: async () => ({ started: true }),
    generateThumbnails: async (params) => {
      asked.push(params);
      return { sizes: ["xs"] };
    },
  };
  runtime.deps.thumbnails.generators.container = true;
  await enqueue(runtime, "small", png(100, 100));
  await enqueue(runtime, "large", png(1001, 1000));
  await runtime.thumbnailQueue.send({ assetId: "deleted", sourceKey: "assets/deleted/a.png", contentType: "image/png", size: 1 });

  expect(await runCron(runtime)).toMatchObject({ thumbnail: 3 });
  expect(asked.map((params) => params.assetId)).toEqual(["large"]);
  expect(await runtime.thumbnailQueue.depth()).toBe(0);
}, 60_000);

test("an image that runs out of time is tried once more, then given up", async () => {
  const { deps } = buildNodeRuntime({});
  const image = png(300, 200);
  await deps.metadata.save({ id: "slow", filename: "photo.png", contentType: "image/png", size: image.byteLength, createdAt: 1, expiresAt: 0 }, 0);
  await put(deps, "assets/slow/photo.png", image);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const thread = new ThumbnailThread({ timeoutMs: 1, maxPixels: 1_000_000 });

  for (const [attempts, outcome] of [[1, "retry"], [2, "ack"]] as const) {
    const delivery = { ...message({ assetId: "slow", sourceKey: "assets/slow/photo.png", contentType: "image/png", size: image.byteLength }), attempts };
    await consumeThumbnails([delivery], deps, thread.generate);
    expect(delivery.outcome).toBe(outcome);
  }
});

test.each([["0", 501, 0], [undefined, 202, 1]])("with THUMBNAIL_MAX_MEGAPIXELS=%s, a request for thumbnails is answered %i", async (limit, status, queued) => {
  const runtime = buildNodeRuntime({ BASE_URL: "http://localhost:8787", ANONYMOUS_UPLOAD_ENABLED: "true", THUMBNAIL_MAX_MEGAPIXELS: limit });
  const app = createApp(runtime.deps);
  const body = png(5, 5);
  const uploaded = await app.request("/api/v1/assets", {
    method: "POST", body, headers: { "Content-Type": "image/png", "X-Filename": "a.png", "Content-Length": String(body.length) },
  });
  const { asset } = await uploaded.json() as { asset: { id: string } };
  const before = await runtime.thumbnailQueue.depth();
  const res = await app.request(`/api/v1/assets/${asset.id}/thumbnails`, {
    method: "POST", headers: { "X-Session-Id": uploaded.headers.get("X-Session-Id")! },
  });
  expect(res.status).toBe(status);
  expect(await runtime.thumbnailQueue.depth()).toBe(before + queued);
});

test.each(["-1", "31", "2.5", "many"])("THUMBNAIL_MAX_MEGAPIXELS=%s is refused", (value) => {
  expect(() => buildNodeRuntime({ THUMBNAIL_MAX_MEGAPIXELS: value })).toThrow(/THUMBNAIL_MAX_MEGAPIXELS/);
});
