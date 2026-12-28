import { beforeEach, expect, test, vi } from "vitest";
import { RunGrantCodec } from "../../core/container/grant";
import type { SqlClient } from "../../core/sql/port";
import { PermanentThumbnailFailure } from "../../core/thumbnail/port";
import type { JobPhase } from "../object-gateway/runs";
import { createSqliteClient, NODE_MIGRATIONS } from "../memory/sqlite-node";
import { MemoryFileStorage } from "../memory/storage";
import { SqlKeyValue } from "../sql/kv";
import { CloudContainerLauncher, type ActiveRun, type CloudLauncherOptions, type RunKind, type RunService } from "./cloud-launcher";
import { RunEnvironments, type RunEnvironment } from "./run-env";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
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
  /** How long a new run stays out of the list. */
  listedAfter = 0;
  /** How long an answer to `active` takes. */
  listTakes = 0;

  async active(kind: RunKind) {
    const listed = [...this.runs.values()].filter((run) => run.kind === kind && this.now >= run.createdAt + this.listedAfter);
    this.now += this.listTakes;
    await new Promise((resolve) => setTimeout(resolve));
    return listed;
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
let db: SqlClient;
let leases: SqlKeyValue;
beforeEach(() => {
  cloud = new FakeCloud();
  storage = new MemoryFileStorage();
  db = createSqliteClient(":memory:", [NODE_MIGRATIONS]);
  leases = new SqlKeyValue(db, { now: () => cloud.now });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

function launcher(options: Partial<CloudLauncherOptions> = {}): CloudContainerLauncher {
  const environments = new RunEnvironments({ grants: new RunGrantCodec("x".repeat(32)), callbackUrl: "http://serve:8788", archiveIndex: false });
  return new CloudContainerLauncher({
    service: cloud, environments, storage, leases, phaseOf: async () => "running",
    extractorMemoryMiB: 2048, maxRunning: 2, thumbnailTimeoutSeconds: 10, now: () => (cloud.now += 20), pollMs: 0, ...options,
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

const refused = (results: PromiseSettledResult<void>[]) => results.flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : []));

test("servers that share a database do not start more runs together", async () => {
  await launcher().launchArchiveExtractor(archive("j1"));
  const results = await Promise.allSettled(["j2", "j3", "j3"].map((id) => launcher().launchArchiveExtractor(archive(id))));
  expect(cloud.runs.size).toBe(2);
  expect(refused(results).every((reason) => reason.includes("no capacity"))).toBe(true);
});

test("a run that the cloud lists late takes its place before another server counts", async () => {
  cloud.listTakes = SECOND;
  cloud.listedAfter = 4 * SECOND;
  await launcher().launchArchiveExtractor(archive("j1"));
  await launcher().launchArchiveExtractor(archive("j2"));
  await expect(launcher().launchArchiveExtractor(archive("j3"))).rejects.toThrow("no capacity: 2 containers are running");
});

test("a start without an answer counts once the cloud lists its run", async () => {
  cloud.listTakes = SECOND;
  cloud.listedAfter = 4 * SECOND;
  const start = cloud.start.bind(cloud);
  vi.spyOn(cloud, "start").mockImplementationOnce(async (...run) => { await start(...run); throw new Error("no answer"); });
  await expect(launcher({ maxRunning: 1 }).launchArchiveExtractor(archive("j1"))).rejects.toThrow("no answer");
  await expect(launcher({ maxRunning: 1 }).launchArchiveExtractor(archive("j2"))).rejects.toThrow("no capacity: 1 containers are running");
});

test("a launch does not wait long for a list that does not show its run, or fails", async () => {
  cloud.listTakes = SECOND;
  cloud.listedAfter = HOUR;
  await launcher().launchArchiveExtractor(archive("j1"));
  expect(cloud.now).toBeLessThan(10 * SECOND);

  const active = cloud.active.bind(cloud);
  vi.spyOn(cloud, "active").mockImplementationOnce(active).mockImplementation(async (kind) => { await active(kind); throw new Error("throttled"); });
  await launcher().launchArchiveExtractor(archive("j2"));
  expect(cloud.runs.size).toBe(2);
  expect(cloud.now).toBeLessThan(20 * SECOND);
});

test("while another server starts a run of the same kind, a launch waits a moment and is then refused", async () => {
  const slow = () => (cloud.now += SECOND);
  await leases.takeLease("run-start:extract", "another server", 120);
  await expect(launcher({ now: slow }).launchArchiveExtractor(archive("j1"))).rejects.toThrow("no capacity: another server is starting a run");
  expect(cloud.now).toBeLessThan(20 * SECOND);
  expect(cloud.runs.size).toBe(0);

  await storage.put("assets/a1/v/v1/_thumbs/xs.webp", new Blob(["x"]).stream(), "image/webp", 1);
  expect(await launcher().generateThumbnails(image)).toEqual({ sizes: ["xs"] });

  cloud.now = 121 * SECOND;
  await launcher().launchArchiveExtractor(archive("j1"));
  expect(cloud.runs.size).toBe(2);
});

test("a launch goes on once the other server is done", async () => {
  await leases.takeLease("run-start:extract", "another server", 3);
  await launcher({ now: () => (cloud.now += SECOND) }).launchArchiveExtractor(archive("j1"));
  expect(cloud.runs.size).toBe(1);
});

test("a server that counted for too long starts nothing", async () => {
  const active = cloud.active.bind(cloud);
  vi.spyOn(cloud, "active").mockImplementationOnce(async (kind) => {
    const listed = await active(kind);
    cloud.now += 121 * SECOND;
    await launcher().launchArchiveExtractor(archive("j1"));
    return listed;
  });
  await expect(launcher({ maxRunning: 1 }).launchArchiveExtractor(archive("j2"))).rejects.toThrow("no capacity: another server");
  expect([...cloud.runs.values()].map(({ subject }) => subject)).toEqual(["j1"]);
});

test.each([
  [20_000, ["j2"]],
  [20_001, []],
  [121_000, ["j1"]],
])("a server that learns after %i ms that it holds the lease leaves these runs: %j", async (ms, runs) => {
  const extend = leases.extendLease.bind(leases);
  vi.spyOn(leases, "extendLease").mockImplementationOnce(async (...lease) => {
    const extended = await extend(...lease);
    cloud.now += ms;
    if (ms > 120_000) await launcher({ maxRunning: 1 }).launchArchiveExtractor(archive("j1"));
    return extended;
  });
  await launcher({ maxRunning: 1, now: () => cloud.now }).launchArchiveExtractor(archive("j2")).catch(() => {});
  expect([...cloud.runs.values()].map(({ subject }) => subject)).toEqual(runs);
});

test.each([
  ["credentials are fetched again before the start", { extension: 40, start: 27 + 27, listing: 1 }, "j2"],
  ["the cloud lists the run a little later", { extension: 60, start: 29.5, listing: 3 }, "j2"],
  ["each step takes as long as it may", { extension: 20, start: 30 + 4 + 30, listing: 6 }, "j1"],
])("two servers with clocks 30 seconds apart start one run for one place when %s", async (_, seconds, expected) => {
  const ahead = new SqlKeyValue(db, { now: () => cloud.now + 30 * SECOND - 1 });
  let ownClock = 0;
  // It asks for the lease once, because its next look at the clock is after the wait.
  const second = () => launcher({ maxRunning: 1, leases: ahead, now: () => (ownClock += 11 * SECOND) }).launchArchiveExtractor(archive("j2")).catch(() => {});

  const [extend, start, active] = [leases.extendLease.bind(leases), cloud.start.bind(cloud), cloud.active.bind(cloud)];
  vi.spyOn(leases, "extendLease").mockImplementationOnce(async (...lease) => {
    const extended = await extend(...lease);
    cloud.now += seconds.extension * SECOND;
    return extended;
  });
  vi.spyOn(cloud, "start").mockImplementationOnce(async (...run) => {
    cloud.now += seconds.start * SECOND - 1;
    await second();
    cloud.now += 1;
    cloud.listedAfter = seconds.listing * SECOND;
    vi.spyOn(cloud, "active").mockImplementationOnce(async (kind) => {
      cloud.now += cloud.listedAfter - 1;
      await second();
      cloud.now += 1;
      return active(kind);
    });
    return start(...run);
  });
  await launcher({ maxRunning: 1, now: () => cloud.now }).launchArchiveExtractor(archive("j1")).catch(() => {});
  await second();
  expect([...cloud.runs.values()].map(({ subject }) => subject)).toEqual([expected]);
});

test("a launch gives the lease back, whether it starts a run or not", async () => {
  for (const id of ["j1", "j2"]) {
    await launcher({ maxRunning: 1 }).launchArchiveExtractor(archive(id)).catch(() => {});
    expect(await leases.takeLease("run-start:extract", id, 0)).toBe(true);
  }
});

test("a launch succeeds although the lease cannot be given back", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(leases, "releaseLease").mockRejectedValueOnce(new Error("the database is away"));
  await launcher().launchArchiveExtractor(archive("j1"));
  expect(cloud.runs.size).toBe(1);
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
