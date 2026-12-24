import { expect, test, vi } from "vitest";
import type { ContainerLauncher, ThumbnailGeneratorParams } from "../../core/container/port";
import { runCron } from "./cron";
import { buildNodeRuntime } from "./deps";

vi.mock("../../core/thumbnail/handler", () => {
  throw new Error("no wasm here");
});

const message = (assetId: string) => ({ assetId, sourceKey: `assets/${assetId}/photo.png`, contentType: "image/png" });

test("without the codecs, every image goes to a container, and one that fails is tried again later", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const runtime = buildNodeRuntime({});
  await runtime.thumbnailQueue.send({ ...message("a1"), size: 1 });
  await runtime.thumbnailQueue.send({ ...message("a2"), size: 1 });

  expect(await runCron(runtime)).toMatchObject({ thumbnail: 0, skipped: ["thumbnail"] });

  const asked: ThumbnailGeneratorParams[] = [];
  const launcher: ContainerLauncher = {
    archiveExtractorAvailable: false,
    thumbnailGeneratorAvailable: true,
    integrityVerifierAvailable: false,
    launchArchiveExtractor: async () => {},
    verifyIntegrity: async () => ({ started: true }),
    generateThumbnails: async (params) => {
      asked.push(params);
      if (params.assetId === "a1") throw new Error("ended with status 1");
    },
  };
  runtime.deps.containers = launcher;
  expect(await runCron(runtime)).toEqual({ extraction: 0, thumbnail: 2, kvSwept: 0 });
  expect(asked).toEqual([message("a1"), message("a2")]);

  expect((await runCron(runtime)).thumbnail).toBe(0);
  vi.useFakeTimers({ now: Date.now() + 24 * 60 * 60 * 1000 });
  expect((await runCron(runtime)).thumbnail).toBe(1);
  expect(asked.at(-1)).toEqual(message("a1"));
  vi.useRealTimers();
});
