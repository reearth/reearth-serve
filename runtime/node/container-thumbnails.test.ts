import { expect, test, vi } from "vitest";
import type { ContainerLauncher, ThumbnailGeneratorParams } from "../../core/container/port";
import { runCron } from "./cron";
import { buildNodeRuntime } from "./deps";

vi.mock("../../core/thumbnail/handler", () => {
  throw new Error("no wasm here");
});

const image = (assetId: string) => ({ assetId, sourceKey: `assets/${assetId}/photo.png`, contentType: "image/png" });

test("without the codecs, every image goes to a container, and one that fails is tried again later", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { deps, ...runtime } = buildNodeRuntime({});
  for (const id of ["a1", "a2"]) {
    await deps.metadata.save({ id, filename: "photo.png", contentType: "image/png", size: 1, createdAt: 1, expiresAt: 0 }, 0);
    await runtime.thumbnailQueue.send({ ...image(id), size: 1 });
  }

  expect(await runCron({ ...runtime, deps })).toMatchObject({ thumbnail: 0, skipped: ["thumbnail"] });

  const asked: ThumbnailGeneratorParams[] = [];
  const containers: ContainerLauncher = {
    archiveExtractorAvailable: false,
    thumbnailGeneratorAvailable: true,
    integrityVerifierAvailable: false,
    launchArchiveExtractor: async () => {},
    verifyIntegrity: async () => ({ started: true }),
    generateThumbnails: async (params) => {
      asked.push(params);
      if (params.assetId === "a1") throw new Error("ended with status 1");
      return { sizes: ["xs", "sm"] };
    },
  };
  const withContainers = {
    ...runtime,
    deps: { ...deps, containers, thumbnails: { ...deps.thumbnails, generators: { inline: null, container: true } } },
  };
  expect(await runCron(withContainers)).toEqual({ extraction: 0, thumbnail: 2, kvSwept: 0 });
  expect(asked).toEqual([image("a1"), image("a2")]);
  expect((await deps.metadata.find("a2"))?.thumbnails?.sizes).toEqual(["xs", "sm"]);

  expect((await runCron(withContainers)).thumbnail).toBe(0);
  vi.useFakeTimers({ now: Date.now() + 24 * 60 * 60 * 1000 });
  expect((await runCron(withContainers)).thumbnail).toBe(1);
  expect(asked.at(-1)).toEqual(image("a1"));
  vi.useRealTimers();
});
