import { beforeEach, expect, test, vi } from "vitest";
import type { ThumbnailGeneratorParams } from "../../core/container/port";
import type { QueueMessage } from "../../core/queue/port";
import type { ThumbnailMessage } from "../../core/thumbnail/queue";
import { runCron } from "./cron";
import { buildNodeRuntime, type NodeRuntime } from "./deps";
import { createNodeHandler } from "./index";
import { handleThumbnail } from "./thumbnail/consumer";
import { ThumbnailThread } from "./thumbnail/generator";
import { png } from "./thumbnail/test-images";

let errors: string[];
beforeEach(() => {
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...parts) => void errors.push(parts.join(" ")));
});

async function enqueue({ deps, thumbnailQueue }: NodeRuntime, assetId: string, image: Uint8Array<ArrayBuffer>): Promise<void> {
  const sourceKey = `assets/${assetId}/photo.png`;
  await deps.storage.put(sourceKey, new Blob([image]).stream(), "image/png", image.byteLength);
  await thumbnailQueue.send({ assetId, sourceKey, contentType: "image/png", size: image.byteLength });
}

test("one tick stores the thumbnails of good images and gives up on bad ones, while requests are answered", async () => {
  const runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true" });
  await enqueue(runtime, "bomb", png(20_000, 20_000, 1));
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
  expect(errors).toEqual([
    "No thumbnails for asset bomb: 20000 x 20000 is more than 16000000 pixels",
    expect.stringMatching(/^No thumbnails for asset cut: the image cannot be decoded/),
    "No thumbnails for asset text: its dimensions cannot be read",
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
    generateThumbnails: async (params) => void asked.push(params),
  };
  await enqueue(runtime, "small", png(100, 100));
  await enqueue(runtime, "large", png(1001, 1000, 1));
  await runtime.thumbnailQueue.send({ assetId: "deleted", sourceKey: "assets/deleted/a.png", contentType: "image/png", size: 1 });

  expect(await runCron(runtime)).toMatchObject({ thumbnail: 3 });
  expect(asked.map((params) => params.assetId)).toEqual(["large"]);
  expect(await runtime.thumbnailQueue.depth()).toBe(0);
}, 60_000);

test("an image that runs out of time is tried once more, then given up", async () => {
  const { deps } = buildNodeRuntime({});
  const sourceKey = "assets/slow/photo.png";
  const image = png(300, 200);
  await deps.storage.put(sourceKey, new Blob([image]).stream(), "image/png", image.byteLength);
  const thread = new ThumbnailThread({ timeoutMs: 1 });

  const outcomeOf = async (attempts: number): Promise<string[]> => {
    const outcome: string[] = [];
    const message: QueueMessage<ThumbnailMessage> = {
      attempts, body: { assetId: "slow", sourceKey, contentType: "image/png", size: image.byteLength },
      ack: () => void outcome.push("ack"),
      retry: () => void outcome.push("retry"),
    };
    await handleThumbnail(message, { deps, thread, maxPixels: 1_000_000 });
    return outcome;
  };
  expect(await outcomeOf(1)).toEqual(["retry"]);
  expect(await outcomeOf(2)).toEqual(["ack"]);
});

test.each(["-1", "31", "2.5", "many"])("THUMBNAIL_MAX_MEGAPIXELS=%s is refused", (value) => {
  expect(() => buildNodeRuntime({ THUMBNAIL_MAX_MEGAPIXELS: value })).toThrow(/THUMBNAIL_MAX_MEGAPIXELS/);
});
