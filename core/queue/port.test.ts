import { describe, expect, test, vi } from "vitest";

import { MemoryJobQueue } from "../../adapters/memory/memory-queue";
import { handleQueue, type ExtractionMessage } from "../extraction/handler";
import { enqueueThumbnail, type ThumbnailMessage } from "../thumbnail/queue";
import { retryDelaySeconds } from "../extraction/backoff";
import type { Deps } from "../types";
import type { ContainerLauncher } from "../container/port";
import type { Job } from "../job/model";

// The consumers below only ever touch `containers`, `jobs` and the archives' rows;
// everything else stays absent on purpose, so a handler that starts reaching
// for another dependency fails here instead of in production.
function deps(partial: Partial<Deps>): Deps {
  const archive = { filename: "x.zip", archiveFormat: "zip" };
  return {
    metadata: { find: async (id: string) => ({ ...archive, id }) },
    versions: { find: async (id: string) => ({ ...archive, id, assetId: "a1" }) },
    ...partial,
  } as unknown as Deps;
}

function launcher(overrides: Partial<ContainerLauncher> = {}): ContainerLauncher {
  return {
    archiveExtractorAvailable: true,
    thumbnailGeneratorAvailable: true,
    launchArchiveExtractor: async () => {},
    integrityVerifierAvailable: true,
    verifyIntegrity: async () => ({ started: true }),
    generateThumbnails: async () => ({ sizes: [] }),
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

const jobsWith = (status: Job["status"] | null, fields: Partial<Job> = {}) =>
  ({ find: async (id: string) => status && { id, assetId: "a1", type: "archive-extraction", status, ...fields } }) as unknown as Deps["jobs"];

describe("handleQueue (extraction consumer)", () => {
  test.each([
    ["completed", jobsWith("completed")],
    ["missing", jobsWith(null)],
    ["out of retries", jobsWith("failed", { retryCount: 6 })],
    ["a hash check", jobsWith("pending", { type: "integrity-verification" })],
  ] as const)("acks a message without a launch when its job is %s", async (_, jobs) => {
    const queue = new MemoryJobQueue<ExtractionMessage>();
    await queue.send(extraction);
    const launchArchiveExtractor = vi.fn(async () => {});
    const [message] = queue.receive();
    const ack = vi.spyOn(message, "ack");
    await handleQueue([message], deps({ containers: launcher({ launchArchiveExtractor }), jobs }));
    expect(ack).toHaveBeenCalledOnce();
    expect(launchArchiveExtractor).not.toHaveBeenCalled();
    expect(queue.size).toBe(0);
  });

  test.each([
    ["asset", undefined, null],
    ["version", "v1", null],
    ["asset's original file", undefined, { archiveFormat: "zip", originalDeleted: true }],
  ])("acks a message without a launch when the %s is gone", async (_, versionId, row) => {
    const queue = new MemoryJobQueue<ExtractionMessage>();
    await queue.send({ ...extraction, jobId: "j1", versionId });
    const launchArchiveExtractor = vi.fn(async () => {});
    const store = { find: async () => row } as never;
    await handleQueue(queue.receive(), deps({
      containers: launcher({ launchArchiveExtractor }),
      jobs: jobsWith("pending", { versionId }),
      ...(versionId ? { versions: store } : { metadata: store }),
    }));
    expect(launchArchiveExtractor).not.toHaveBeenCalled();
    expect(queue.size).toBe(0);
  });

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
        jobs: jobsWith("pending"),
      }),
    );

    expect(launched).toHaveLength(1);
    expect(queue.receive()).toEqual([]);
    expect(queue.size).toBe(0);
  });

  test.each([
    ["a version's job, not named in the message", { jobId: "j1" }, "v1", { jobId: "j1", versionId: "v1", archiveKey: "assets/a1/v/v1/x.zip" }],
    ["an asset's own job, with a version in the message", { versionId: "v1", archiveKey: "assets/a1/v/v1/x.zip" }, undefined, { jobId: "a1", archiveKey: "assets/a1/x.zip" }],
  ])("launches what the job names: %s", async (_, body, versionId, launched) => {
    const queue = new MemoryJobQueue<ExtractionMessage>();
    await queue.send({ ...extraction, ...body });
    const launchArchiveExtractor = vi.fn(async () => {});
    await handleQueue(queue.receive(), deps({
      containers: launcher({ launchArchiveExtractor }),
      jobs: jobsWith("pending", { versionId }),
    }));
    expect(launchArchiveExtractor.mock.calls).toEqual([[{ assetId: "a1", archiveFilename: "x.zip", archiveFormat: "zip", ...launched }]]);
  });

  test("retries with the backoff schedule and touches the pending job", async () => {
    let now = 0;
    const queue = new MemoryJobQueue<ExtractionMessage>({ now: () => now });
    await queue.send(extraction);

    const job = { id: "j1", assetId: "a1", type: "archive-extraction", status: "pending", updatedAt: 0 } as Job;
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
      ["a1", { id: "a1", assetId: "a1", type: "archive-extraction", status: "pending", updatedAt: 0 } as Job],
      ["j1", { id: "j1", assetId: "a1", versionId: "v1", type: "archive-extraction", status: "pending", updatedAt: 0 } as Job],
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
        jobs: jobsWith("pending"),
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
