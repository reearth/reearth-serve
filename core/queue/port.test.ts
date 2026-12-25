import { describe, expect, test, vi } from "vitest";

// The in-Worker generator pulls in @jsquash's wasm codecs, which cannot load
// in the plain node vitest environment. The consumer tests below only exercise
// the container path, so the codec module is replaced wholesale.
vi.mock("../thumbnail/generator", () => ({
  generateThumbnails: async () => {
    throw new Error("in-Worker generation is not exercised here");
  },
}));

import { MemoryJobQueue } from "../../adapters/memory/memory-queue";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { handleQueue, type ExtractionMessage } from "../extraction/handler";
import { handleThumbnailQueue } from "../thumbnail/handler";
import { enqueueThumbnail, type ThumbnailMessage } from "../thumbnail/queue";
import { retryDelaySeconds } from "../extraction/backoff";
import type { Deps } from "../types";
import type { ContainerLauncher } from "../container/port";
import type { Job } from "../job/model";

// The consumers below only ever touch `containers`, `jobs` and `storage`;
// everything else stays absent on purpose, so a handler that starts reaching
// for another dependency fails here instead of in production.
function deps(partial: Partial<Deps>): Deps {
  return { metadata: { find: async () => null }, ...partial } as Deps;
}

function launcher(overrides: Partial<ContainerLauncher> = {}): ContainerLauncher {
  return {
    archiveExtractorAvailable: true,
    thumbnailGeneratorAvailable: true,
    launchArchiveExtractor: async () => {},
    generateThumbnails: async () => {},
    integrityVerifierAvailable: true,
    verifyIntegrity: async () => ({ started: true }),
    ...overrides,
  };
}

const extraction: ExtractionMessage = {
  jobId: "a1",
  assetId: "a1",
  archiveKey: "assets/a1/x.zip",
  archiveFilename: "x.zip",
  archiveFormat: "zip",
};

describe("MemoryJobQueue", () => {
  test("delivers what was sent, once", async () => {
    const queue = new MemoryJobQueue<ExtractionMessage>();
    await queue.send(extraction);

    const first = queue.receive();
    expect(first.map((m) => m.body)).toEqual([extraction]);
    expect(first[0].attempts).toBe(1);

    first[0].ack();
    expect(queue.receive()).toEqual([]);
    expect(queue.size).toBe(0);
  });

  test("a delayed send stays invisible until the clock passes it", async () => {
    let now = 1_000;
    const queue = new MemoryJobQueue<ExtractionMessage>({ now: () => now });

    await queue.send(extraction, { delaySeconds: 30 });
    expect(queue.receive()).toEqual([]);
    expect(queue.size).toBe(1);

    now += 29_999;
    expect(queue.receive()).toEqual([]);

    now += 1;
    expect(queue.receive()).toHaveLength(1);
  });

  test("retry redelivers with the delay applied and the attempt count raised", async () => {
    let now = 0;
    const queue = new MemoryJobQueue<ExtractionMessage>({ now: () => now });
    await queue.send(extraction);

    queue.receive()[0].retry({ delaySeconds: 10 });
    expect(queue.receive()).toEqual([]);

    now += 10_000;
    const redelivered = queue.receive();
    expect(redelivered).toHaveLength(1);
    expect(redelivered[0].attempts).toBe(2);
  });

  test("a message that exhausts its attempts is dead-lettered instead of looping", async () => {
    const queue = new MemoryJobQueue<ExtractionMessage>({ maxAttempts: 3 });
    await queue.send(extraction);

    for (let i = 1; i <= 3; i++) {
      const messages = queue.receive();
      expect(messages).toHaveLength(1);
      expect(messages[0].attempts).toBe(i);
      messages[0].retry();
    }

    expect(queue.receive()).toEqual([]);
    expect(queue.dead).toEqual([extraction]);
  });

  test("settling a message twice is a programming error", async () => {
    const queue = new MemoryJobQueue<ExtractionMessage>();
    await queue.send(extraction);
    const message = queue.receive()[0];
    message.ack();
    expect(() => message.retry()).toThrow(/settled twice/);
  });
});

describe("enqueueThumbnail over a JobQueue", () => {
  const thumbnail: ThumbnailMessage = {
    assetId: "a1",
    sourceKey: "assets/a1/p.png",
    contentType: "image/png",
    size: 1234,
  };

  test("sends thumbnailable content", async () => {
    const queue = new MemoryJobQueue<ThumbnailMessage>();
    await enqueueThumbnail(queue, thumbnail);
    expect(queue.bodies).toEqual([thumbnail]);
  });

  test("skips non-thumbnailable content and a missing queue", async () => {
    const queue = new MemoryJobQueue<ThumbnailMessage>();
    await enqueueThumbnail(queue, { ...thumbnail, contentType: "application/zip" });
    expect(queue.bodies).toEqual([]);
    await expect(enqueueThumbnail(null, thumbnail)).resolves.toBeUndefined();
  });
});

describe("handleQueue (extraction consumer)", () => {
  test("acks a message whose extractor launched", async () => {
    const queue = new MemoryJobQueue<ExtractionMessage>();
    await queue.send(extraction);
    const launched: ExtractionMessage[] = [];

    await handleQueue(
      queue.receive(),
      deps({
        containers: launcher({
          launchArchiveExtractor: async (params) => {
            launched.push(params as ExtractionMessage);
          },
        }),
      }),
    );

    expect(launched).toHaveLength(1);
    expect(queue.receive()).toEqual([]);
    expect(queue.size).toBe(0);
  });

  test("retries with the backoff schedule and touches the pending job", async () => {
    let now = 0;
    const queue = new MemoryJobQueue<ExtractionMessage>({ now: () => now });
    await queue.send(extraction);

    const job = { id: "j1", assetId: "a1", status: "pending", updatedAt: 0 } as Job;
    const saved: Job[] = [];
    const failing = deps({
      containers: launcher({
        launchArchiveExtractor: async () => {
          throw new Error("no capacity");
        },
      }),
      jobs: {
        find: async () => job,
        replace: async (_seen: Job, j: Job) => {
          saved.push(j);
          return true;
        },
      } as unknown as Deps["jobs"],
    });

    vi.spyOn(console, "error").mockImplementation(() => {});

    // Two consecutive failures: each retry must land exactly on the backoff
    // delay for the attempt that failed.
    for (const attempt of [1, 2]) {
      const delivered = queue.receive();
      expect(delivered).toHaveLength(1);
      expect(delivered[0].attempts).toBe(attempt);

      await handleQueue(delivered, failing);

      now += retryDelaySeconds(attempt) * 1000 - 1;
      expect(queue.receive()).toEqual([]); // still invisible one ms early
      now += 1;
    }

    expect(saved).toHaveLength(2);
    expect(saved.every((j) => j.updatedAt > 0)).toBe(true);

    vi.restoreAllMocks();
  });

  test("touches a version's own job, not the asset's, when the launch fails", async () => {
    const queue = new MemoryJobQueue<ExtractionMessage>();
    await queue.send({ ...extraction, jobId: "j1", versionId: "v1" });

    const jobs = new Map<string, Job>([
      ["a1", { id: "a1", assetId: "a1", status: "pending", updatedAt: 0 } as Job],
      ["j1", { id: "j1", assetId: "a1", versionId: "v1", status: "pending", updatedAt: 0 } as Job],
    ]);
    vi.spyOn(console, "error").mockImplementation(() => {});

    await handleQueue(
      queue.receive(),
      deps({
        containers: launcher({
          launchArchiveExtractor: async () => {
            throw new Error("no capacity");
          },
        }),
        jobs: {
          find: async (id: string) => jobs.get(id) ?? null,
          replace: async (_seen: Job, j: Job) => {
            jobs.set(j.id, j);
            return true;
          },
        } as unknown as Deps["jobs"],
      }),
    );

    expect(jobs.get("j1")!.updatedAt).toBeGreaterThan(0);
    expect(jobs.get("a1")!.updatedAt).toBe(0);

    vi.restoreAllMocks();
  });

  test("launches a message from before jobId existed as the asset's own job", async () => {
    const queue = new MemoryJobQueue<ExtractionMessage>();
    const { jobId: _, ...legacy } = extraction;
    await queue.send(legacy as ExtractionMessage);
    const launched: string[] = [];

    await handleQueue(
      queue.receive(),
      deps({
        containers: launcher({
          launchArchiveExtractor: async (params) => {
            launched.push(params.jobId);
          },
        }),
      }),
    );

    expect(launched).toEqual(["a1"]);
  });

  test("retries every message when the extractor is not configured at all", async () => {
    let now = 0;
    const queue = new MemoryJobQueue<ExtractionMessage>({ now: () => now });
    await queue.send(extraction);
    await queue.send({ ...extraction, assetId: "a2" });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await handleQueue(
      queue.receive(),
      deps({ containers: launcher({ archiveExtractorAvailable: false }) }),
    );

    // Nothing launched, nothing acked, and the whole batch is held for the
    // misconfiguration delay rather than burning its retry budget at once.
    expect(queue.receive()).toEqual([]);
    now += 300_000;
    expect(queue.receive()).toHaveLength(2);

    vi.restoreAllMocks();
  });
});

describe("handleThumbnailQueue (thumbnail consumer)", () => {
  const big: ThumbnailMessage = {
    assetId: "a1",
    versionId: "v1",
    sourceKey: "assets/a1/big.png",
    contentType: "image/png",
    size: 64 * 1024 * 1024,
  };

  test("acks after the container generated the thumbnails", async () => {
    const queue = new MemoryJobQueue<ThumbnailMessage>();
    await queue.send(big);
    const calls: unknown[] = [];

    await handleThumbnailQueue(
      queue.receive(),
      deps({
        containers: launcher({
          generateThumbnails: async (params) => {
            calls.push(params);
          },
        }),
      }),
    );

    expect(calls).toEqual([
      { assetId: "a1", versionId: "v1", sourceKey: big.sourceKey, contentType: "image/png" },
    ]);
    expect(queue.size).toBe(0);
  });

  test("retries a failing message after a delay", async () => {
    let now = 0;
    const queue = new MemoryJobQueue<ThumbnailMessage>({ now: () => now });
    await queue.send(big);
    vi.spyOn(console, "error").mockImplementation(() => {});

    await handleThumbnailQueue(
      queue.receive(),
      deps({
        containers: launcher({
          generateThumbnails: async () => {
            throw new Error("container unavailable");
          },
        }),
      }),
    );

    expect(queue.receive()).toEqual([]);
    now += retryDelaySeconds(1) * 1000;
    const redelivered = queue.receive();
    expect(redelivered).toHaveLength(1);
    expect(redelivered[0].attempts).toBe(2);

    vi.restoreAllMocks();
  });

  test("keeps a file of exactly 4 MiB in the Worker", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const size = 4 * 1024 * 1024;
    const png = new Uint8Array(size);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 16, 0, 0, 0, 16]);
    const storage = new MemoryFileStorage();
    await storage.put("assets/a1/photo.png", new Response(png).body!, "image/png", size);
    const queue = new MemoryJobQueue<ThumbnailMessage>();
    await queue.send({ ...big, sourceKey: "assets/a1/photo.png", size });
    const calls: unknown[] = [];

    await handleThumbnailQueue(
      queue.receive(),
      deps({ storage, containers: launcher({ generateThumbnails: async (params) => { calls.push(params); } }) }),
    );

    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("a1"),
      expect.objectContaining({ message: "in-Worker generation is not exercised here" }),
    );
    expect(calls).toHaveLength(0);
    vi.restoreAllMocks();
  });

  test.each([
    ["the upload says so", 4 * 1024 * 1024 + 1],
    ["only the stored object is that large", 100],
  ])("sends a file over 4 MiB to the container when %s", async (_, size) => {
    const png = new Uint8Array(4 * 1024 * 1024 + 1);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 16, 0, 0, 0, 16]);
    const storage = new MemoryFileStorage();
    await storage.put("assets/a1/photo.png", new Response(png).body!, "image/png", png.byteLength);
    const queue = new MemoryJobQueue<ThumbnailMessage>();
    await queue.send({ ...big, sourceKey: "assets/a1/photo.png", size });
    const calls: unknown[] = [];

    await handleThumbnailQueue(
      queue.receive(),
      deps({ storage, containers: launcher({ generateThumbnails: async (params) => { calls.push(params); } }) }),
    );

    expect(calls).toHaveLength(1);
    expect(queue.size).toBe(0);
  });

  test("sends a small file with a large pixel count to the container", async () => {
    // A 4000x3000 PNG header: a few bytes on disk, 48 MB of RGBA once decoded.
    const header = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      0, 0, 0x0f, 0xa0, 0, 0, 0x0b, 0xb8,
    ]);
    const storage = new MemoryFileStorage();
    await storage.put("assets/a1/photo.png", new Response(header).body!, "image/png", header.byteLength);
    const small: ThumbnailMessage = { ...big, sourceKey: "assets/a1/photo.png", size: header.byteLength };
    const queue = new MemoryJobQueue<ThumbnailMessage>();
    await queue.send(small);
    const calls: unknown[] = [];

    await handleThumbnailQueue(
      queue.receive(),
      deps({
        storage,
        containers: launcher({ generateThumbnails: async (params) => { calls.push(params); } }),
      }),
    );

    expect(calls).toHaveLength(1);
    expect(queue.size).toBe(0);
  });

  test.each([true, false])("refuses a JPEG with too many scans for good, with a container or without one: %s", async (thumbnailGeneratorAvailable) => {
    const scan = [0xff, 0xda, 0x00, 0x02];
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc2, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00,
      ...Array.from({ length: 101 }, () => scan).flat(),
    ]);
    const storage = new MemoryFileStorage();
    await storage.put("assets/a1/photo.jpg", new Response(jpeg).body!, "image/jpeg", jpeg.byteLength);
    const queue = new MemoryJobQueue<ThumbnailMessage>();
    await queue.send({ ...big, contentType: "image/jpeg", sourceKey: "assets/a1/photo.jpg", size: jpeg.byteLength });
    const calls: unknown[] = [];
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});

    await handleThumbnailQueue(
      queue.receive(),
      deps({
        storage,
        containers: launcher({ thumbnailGeneratorAvailable, generateThumbnails: async (params) => { calls.push(params); } }),
      }),
    );

    expect(warnings).toHaveBeenCalledWith("No thumbnails for a1/v1: the JPEG has more than 100 scans");
    expect(errors).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(queue.size).toBe(0);
    vi.restoreAllMocks();
  });

  test("without a thumbnail container, a large-pixel image stays in-process", async () => {
    const header = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      0, 0, 0x0f, 0xa0, 0, 0, 0x0b, 0xb8,
    ]);
    const storage = new MemoryFileStorage();
    await storage.put("assets/a1/photo.png", new Response(header).body!, "image/png", header.byteLength);
    const queue = new MemoryJobQueue<ThumbnailMessage>();
    await queue.send({ ...big, sourceKey: "assets/a1/photo.png", size: header.byteLength });
    const calls: unknown[] = [];
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await handleThumbnailQueue(
      queue.receive(),
      deps({
        storage,
        containers: launcher({
          thumbnailGeneratorAvailable: false,
          generateThumbnails: async (params) => { calls.push(params); },
        }),
      }),
    );

    expect(calls).toEqual([]);
    expect(String(errors.mock.calls[0]?.[1])).toContain("in-Worker generation");
    errors.mockRestore();
  });
});

