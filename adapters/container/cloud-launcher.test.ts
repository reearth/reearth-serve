import { beforeEach, expect, test, vi } from "vitest";
import { RunGrantCodec } from "../../core/container/grant";
import { PermanentThumbnailFailure } from "../../core/thumbnail/port";
import type { JobPhase } from "../object-gateway/runs";
import { MemoryFileStorage } from "../memory/storage";
import { CloudContainerLauncher, type ActiveRun, type CloudLauncherOptions, type RunKind, type RunService } from "./cloud-launcher";
import { RunEnvironments, type RunEnvironment } from "./run-env";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const archive = (jobId: string) => ({ jobId, assetId: "a1", archiveKey: "assets/a1/data.zip", archiveFilename: "data.zip", archiveFormat: "zip" as const });
const image = { assetId: "a1", versionId: "v1", sourceKey: "assets/a1/v/v1/photo.png", contentType: "image/png" };

class FakeCloud implements RunService {
  readonly runs = new Map<string, ActiveRun & { kind: RunKind; env: RunEnvironment }>();
  readonly stopped: string[] = [];
  /** Answers to `exitStatus`, the last one repeated. */
  statuses: (number | null)[] = [0];
  now = 0;
  /** As Cloud Run does for a moment. */
  listsStopped = false;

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
    if (!this.listsStopped) this.runs.delete(id);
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
    service: cloud, environments, storage, phaseOf: async () => "running",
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

test("a run that cannot be stopped does not keep the sweep from the others", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const cloudLauncher = launcher({ phaseOf: async (jobId) => (jobId === "unknown" ? Promise.reject(new Error("the database is away")) : "running") });
  await cloudLauncher.launchArchiveExtractor(archive("stuck"));
  await cloudLauncher.launchArchiveExtractor(archive("old"));
  await cloud.start("extract", "unknown", {});
  await cloud.start("thumbnail", "a2", {});
  cloud.runs.get("run-3")!.createdAt = 25 * HOUR;
  cloud.now = 25 * HOUR;
  const stop = cloud.stop.bind(cloud);
  vi.spyOn(cloud, "stop").mockImplementation(async (id) => (id === "run-1" ? Promise.reject(new Error("throttled")) : stop(id)));
  await cloudLauncher.sweep();
  expect(cloud.stopped).toEqual(["run-2", "run-4"]);
});

test("extractions leave the places for thumbnails free", async () => {
  const cloudLauncher = launcher();
  await cloudLauncher.launchArchiveExtractor(archive("j1"));
  await cloudLauncher.launchArchiveExtractor(archive("j2"));
  await storage.put("assets/a1/v/v1/_thumbs/xs.webp", new Blob(["x"]).stream(), "image/webp", 1);
  cloud.statuses = [0];
  expect(await cloudLauncher.generateThumbnails(image)).toEqual({ sizes: ["xs"] });
});

test("the sweep stops the run of a job that is over", async () => {
  const cloudLauncher = launcher({ phaseOf: async (jobId) => (jobId === "done" ? "over" : "running") });
  await cloudLauncher.launchArchiveExtractor(archive("done"));
  await cloudLauncher.launchArchiveExtractor(archive("busy"));
  await cloudLauncher.sweep();
  expect(cloud.stopped).toEqual(["run-1"]);
});

test("a silent run gets time to report before it is stopped, and its job is not started next to it", async () => {
  let phase: JobPhase = "pending";
  const cloudLauncher = launcher({ phaseOf: async () => phase });
  const launch = () => cloudLauncher.launchArchiveExtractor(archive("j1"));
  await launch();
  cloud.now = 31 * MINUTE;
  await cloudLauncher.sweep();
  await expect(launch()).rejects.toThrow("not reported or not ended");

  // It reports after all, and is silent again much later.
  phase = "running";
  cloud.now = 33 * MINUTE;
  await cloudLauncher.sweep();
  await launch();
  phase = "pending";
  cloud.now = 90 * MINUTE;
  await cloudLauncher.sweep();
  expect(cloud.stopped).toEqual([]);

  cloud.now = 96 * MINUTE;
  cloud.listsStopped = true;
  await cloudLauncher.sweep();
  expect(cloud.stopped).toEqual(["run-1"]);
  await expect(launch()).rejects.toThrow("not reported or not ended");

  cloud.runs.clear();
  await launch();
  expect(cloud.runs.size).toBe(1);
});

test("a job whose last run is still listed after it failed is launched again later", async () => {
  let phase: JobPhase = "running";
  const cloudLauncher = launcher({ phaseOf: async () => phase });
  await cloudLauncher.launchArchiveExtractor(archive("j1"));
  cloud.now = 10 * MINUTE;
  phase = "pending";
  await expect(cloudLauncher.launchArchiveExtractor(archive("j1"))).rejects.toThrow("not reported or not ended");
  cloud.runs.clear();
  await cloudLauncher.launchArchiveExtractor(archive("j1"));
  expect(cloud.runs.size).toBe(1);
});

test("without a container for thumbnails, large images are not taken", async () => {
  const cloudLauncher = launcher({ thumbnailTimeoutSeconds: null });
  expect(cloudLauncher.thumbnailGeneratorAvailable).toBe(false);
  await expect(cloudLauncher.generateThumbnails(image)).rejects.toThrow(/no container for thumbnails/);
});
