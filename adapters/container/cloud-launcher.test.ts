import { beforeEach, expect, test, vi } from "vitest";
import { RunGrantCodec } from "../../core/container/grant";
import { PermanentThumbnailFailure } from "../../core/thumbnail/port";
import { MemoryFileStorage } from "../memory/storage";
import { CloudContainerLauncher, type ActiveRun, type CloudLauncherOptions, type RunKind, type RunService } from "./cloud-launcher";
import { RunEnvironments, type RunEnvironment } from "./run-env";

const HOUR = 60 * 60 * 1000;
const archive = (jobId: string) => ({ jobId, assetId: "a1", archiveKey: "assets/a1/data.zip", archiveFilename: "data.zip", archiveFormat: "zip" as const });
const image = { assetId: "a1", versionId: "v1", sourceKey: "assets/a1/v/v1/photo.png", contentType: "image/png" };

class FakeCloud implements RunService {
  readonly runs = new Map<string, ActiveRun & { kind: RunKind; env: RunEnvironment }>();
  readonly stopped: string[] = [];
  /** Answers to `exitStatus`, the last one repeated. */
  statuses: (number | null)[] = [0];
  now = 0;

  async active(kind: RunKind) {
    return [...this.runs.values()].filter((run) => run.kind === kind);
  }
  async start(kind: RunKind, subject: string, env: RunEnvironment) {
    const id = `run-${this.runs.size + 1}`;
    this.runs.set(id, { id, kind, subject, env, createdAt: this.now });
    return id;
  }
  async exitStatus() {
    this.now += 1000;
    return this.statuses.length > 1 ? this.statuses.shift()! : this.statuses[0];
  }
  async stop(id: string) {
    this.stopped.push(id);
    this.runs.delete(id);
  }
}

let cloud: FakeCloud;
let storage: MemoryFileStorage;
beforeEach(() => {
  cloud = new FakeCloud();
  storage = new MemoryFileStorage();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

function launcher(options: Partial<CloudLauncherOptions> = {}): CloudContainerLauncher {
  const environments = new RunEnvironments({ grants: new RunGrantCodec("x".repeat(32)), callbackUrl: "http://serve:8788", archiveIndex: false });
  return new CloudContainerLauncher({
    service: cloud, environments, storage,
    extractorMemoryMiB: 2048, maxRunning: 2, thumbnailTimeoutSeconds: 10, now: () => cloud.now, pollMs: 0, ...options,
  });
}

test("a job gets one run, however often and however fast it is launched", async () => {
  const cloudLauncher = launcher();
  await Promise.all([cloudLauncher.launchArchiveExtractor(archive("j1")), cloudLauncher.launchArchiveExtractor(archive("j1"))]);
  expect([...cloud.runs.values()].map(({ kind, subject }) => [kind, subject])).toEqual([["extract", "j1"]]);
  expect([...cloud.runs.values()][0].env).toMatchObject({ JOB_ID: "j1", OBJECT_STORE_ENDPOINT: "http://serve:8788/internal/object-store" });
});

test("no more runs start than are allowed at once", async () => {
  const cloudLauncher = launcher();
  await cloudLauncher.launchArchiveExtractor(archive("j1"));
  await cloudLauncher.launchArchiveExtractor(archive("j2"));
  await expect(cloudLauncher.launchArchiveExtractor(archive("j3"))).rejects.toThrow("no capacity: 2 containers are running");
});

test("a thumbnail run is waited for, and its failure is reported", async () => {
  cloud.statuses = [null, null, 0];
  await storage.put("assets/a1/v/v1/_thumbs/xs.webp", new Blob(["x"]).stream(), "image/webp", 1);
  expect(await launcher().generateThumbnails(image)).toEqual({ sizes: ["xs"] });
  expect([...cloud.runs.values()][0]).toMatchObject({ kind: "thumbnail", subject: "a1/v1" });

  cloud.runs.clear();
  cloud.statuses = [null, 1];
  await expect(launcher().generateThumbnails(image)).rejects.toThrow("ended with status 1: see the log of run run-1");

  cloud.runs.clear();
  cloud.statuses = [65];
  await expect(launcher().generateThumbnails(image)).rejects.toThrow(PermanentThumbnailFailure);
});

test("a thumbnail run that does not end is stopped", async () => {
  cloud.statuses = [null];
  await expect(launcher().generateThumbnails(image)).rejects.toThrow("not done after 10 seconds");
  expect(cloud.stopped).toEqual(["run-1"]);
});

test("the sweep stops only runs that took too long", async () => {
  const cloudLauncher = launcher();
  await cloudLauncher.launchArchiveExtractor(archive("old"));
  await cloud.start("thumbnail", "a2", {});
  cloud.now = 23 * HOUR;
  await cloudLauncher.sweep();
  expect(cloud.stopped).toEqual(["run-2"]);
  cloud.now = 25 * HOUR;
  await cloudLauncher.sweep();
  expect(cloud.stopped).toEqual(["run-2", "run-1"]);
});

test("without a container for thumbnails, large images are not taken", async () => {
  const cloudLauncher = launcher({ thumbnailTimeoutSeconds: null });
  expect(cloudLauncher.thumbnailGeneratorAvailable).toBe(false);
  await expect(cloudLauncher.generateThumbnails(image)).rejects.toThrow(/no container for thumbnails/);
});
