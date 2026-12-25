import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RunGrantCodec } from "../../core/container/grant";
import { PermanentThumbnailFailure, ThumbnailTimeout } from "../../core/thumbnail/port";
import { RunEnvironments } from "../container/run-env";
import { MemoryFileStorage } from "../memory/storage";
import { DockerEngine } from "./engine";
import { fakeDocker, type FakeDocker } from "./fake-docker";
import { DockerContainerLauncher } from "./launcher";
import type { DockerLauncherConfig } from "./config";

const NOW = Date.UTC(2026, 11, 24);
const HOUR = 60 * 60 * 1000;
const MODE = "com.docker.network.bridge.gateway_mode";
const extraction = { jobId: "job1", assetId: "a1", archiveKey: "assets/a1/data.zip", archiveFilename: "data.zip", archiveFormat: "zip" } as const;
const image = { assetId: "a1", versionId: "v1", sourceKey: "assets/a1/v/v1/photo.jpg", contentType: "image/jpeg" };

let docker: FakeDocker;
let now: number;
let storage: MemoryFileStorage;
let over: Set<string>;

beforeEach(async () => {
  docker = await fakeDocker();
  now = NOW;
  storage = new MemoryFileStorage();
  over = new Set();
  docker.now = () => now;
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  await docker.close();
});

function launcher(overrides: Partial<DockerLauncherConfig> = {}): DockerContainerLauncher {
  return new DockerContainerLauncher({
    config: {
      kind: "docker", host: docker.host, network: "jobs", maxRunning: 2,
      extractor: { image: "extractor", memoryMiB: 512, cpus: 1.5 },
      thumbnail: { image: "thumbnail", memoryMiB: 256, cpus: 1, timeoutSeconds: 10 },
      ...overrides,
    },
    engine: new DockerEngine(docker.host),
    environments: new RunEnvironments({ grants: new RunGrantCodec("internal-secret"), callbackUrl: "http://serve:8788", archiveIndex: false, now: () => now }),
    storage,
    phaseOf: async (jobId) => (over.has(jobId) ? "over" : "running"),
    now: () => now,
  });
}

const names = () => docker.containers.map(({ name, state }) => `${name} ${state}`);

describe("an extraction", () => {
  test("runs in a container that can do nothing but its job", async () => {
    await launcher().launchArchiveExtractor(extraction);
    expect(names()).toEqual(["serve-extract-job1 running"]);
    const { Env, ...rest } = docker.containers[0].spec;
    expect(rest).toEqual({
      Image: "extractor",
      User: "65532:65532",
      Labels: { "reearth-serve.run": "extract", "reearth-serve.network": "jobs" },
      HostConfig: {
        NetworkMode: "jobs",
        ReadonlyRootfs: true,
        Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=64m" },
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        Privileged: false,
        IpcMode: "private",
        Memory: 512 * 1024 * 1024,
        MemorySwap: 512 * 1024 * 1024,
        NanoCpus: 1_500_000_000,
        PidsLimit: 256,
        LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "1" } },
        RestartPolicy: { Name: "no" },
      },
    });
    expect(Env).toContain("JOB_ID=job1");
    expect(String(Env)).not.toContain("internal-secret");
  });

  test("that already runs is not started again, also when asked twice at once", async () => {
    const one = launcher();
    await Promise.all([one.launchArchiveExtractor(extraction), one.launchArchiveExtractor(extraction)]);
    await launcher().launchArchiveExtractor(extraction);
    expect(names()).toEqual(["serve-extract-job1 running"]);
    expect(docker.calls.filter((call) => call === "POST /containers/create")).toHaveLength(1);
  });

  test("whose name another server took in between is left to that server", async () => {
    docker.override = (call, res) => call === "POST /containers/create" && (res.writeHead(409).end('{"message":"in use"}'), true);
    await launcher().launchArchiveExtractor(extraction);
    expect(docker.calls).not.toContain("POST /containers/c1/start");
  });

  test("that ended before is replaced", async () => {
    await launcher().launchArchiveExtractor(extraction);
    docker.containers[0].state = "exited";
    await launcher().launchArchiveExtractor(extraction);
    expect(docker.containers.map(({ id, state }) => [id, state])).toEqual([["c2", "running"]]);
  });

  test("created by a server that stopped is started", async () => {
    await launcher().launchArchiveExtractor(extraction);
    docker.containers[0].state = "created";
    await launcher().launchArchiveExtractor(extraction);
    expect(docker.containers.map(({ id, state }) => [id, state])).toEqual([["c1", "running"]]);
  });

  test("waits for its turn when the limit is reached, and ended containers do not count", async () => {
    const one = launcher();
    const start = (jobId: string) => one.launchArchiveExtractor({ ...extraction, jobId });
    const results = await Promise.allSettled([start("j1"), start("j2"), start("j3")]);
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "fulfilled", "rejected"]);
    await expect(start("j4")).rejects.toThrow("no capacity: 2 containers are running");
    docker.containers[0].state = "exited";
    await start("j4");
    expect(names()).toContain("serve-extract-j4 running");
  });

  test.each([
    ["is missing", {}, "does not exist"],
    ["reaches outside", { jobs: { Internal: false } }, "is not internal"],
    ["reaches the host", { jobs: { Internal: true } }, "gateway_mode_ipv4=isolated"],
    ["reaches the host over IPv6", { jobs: { Internal: true, EnableIPv6: true, Options: { [`${MODE}_ipv4`]: "isolated" } } }, "gateway_mode_ipv6=isolated"],
  ])("does not start when the network %s", async (_, networks, message) => {
    docker.networks = networks;
    await expect(launcher().launchArchiveExtractor(extraction)).rejects.toThrow(message);
    expect(docker.containers).toEqual([]);
  });

  test("starts in a network with IPv6 that is closed to the host both ways", async () => {
    docker.networks = { jobs: { Internal: true, EnableIPv6: true, Options: { [`${MODE}_ipv4`]: "isolated", [`${MODE}_ipv6`]: "isolated" } } };
    await launcher().launchArchiveExtractor(extraction);
    expect(names()).toEqual(["serve-extract-job1 running"]);
  });

  test("is stopped once its job is over, although it still runs", async () => {
    const one = launcher();
    await one.launchArchiveExtractor(extraction);
    await one.launchArchiveExtractor({ ...extraction, jobId: "job2" });
    over.add("job1");
    await one.sweep();
    expect(names()).toEqual(["serve-extract-job2 running"]);
  });

  test("connects from the addresses of its network", async () => {
    docker.networks.jobs.IPAM = { Config: [{ Subnet: "172.30.0.0/16" }, { Subnet: "fd00:1::/64" }] };
    const list = await launcher().addressesOfJobs();
    expect([list.check("172.30.9.1"), list.check("172.31.0.1"), list.check("fd00:1::5", "ipv6")]).toEqual([true, false, true]);
    docker.networks.jobs.IPAM = { Config: [] };
    await expect(launcher().addressesOfJobs()).rejects.toThrow("which addresses");
  });

  test("that cannot start leaves nothing behind", async () => {
    docker.override = (call, res) => call.endsWith("/start") && (res.writeHead(500).end('{"message":"no such file"}'), true);
    await expect(launcher().launchArchiveExtractor(extraction)).rejects.toThrow("docker start failed (500): no such file");
    expect(docker.containers).toEqual([]);
  });

  test("an error of Docker does not repeat the credentials", async () => {
    let quoted = "";
    docker.override = (call, res) => {
      if (!call.endsWith("/start")) return false;
      quoted = String(docker.containers[0].spec.Env);
      res.writeHead(400).end(JSON.stringify({ message: `bad request: ${quoted}` }));
      return true;
    };
    const error = await launcher().launchArchiveExtractor(extraction).catch(String);
    expect(error).toContain("JOB_ID=job1");
    expect(error).toContain("INTERNAL_API_SECRET=[redacted]");
    const secrets = /INTERNAL_API_SECRET=([^,]+)|SECRET_ACCESS_KEY=([^,]+)|ACCESS_KEY_ID=([^,]+)/g;
    for (const [, ...values] of quoted.matchAll(secrets)) for (const value of values) if (value) expect(error).not.toContain(value);
  });
});

describe("thumbnails", () => {
  test("wait for the container and remove it", async () => {
    await storage.put("assets/a1/v/v1/_thumbs/xs.webp", new Blob(["webp"]).stream(), "image/webp", 4);
    expect(await launcher().generateThumbnails(image)).toEqual({ sizes: ["xs"] });
    expect(docker.calls.slice(-2)).toEqual(["POST /containers/c1/wait", "DELETE /containers/c1"]);
    expect(docker.containers).toEqual([]);
  });

  test("a failure tells the end of the log and removes the container", async () => {
    docker.exitStatus = 1;
    docker.log = "generate failed: not an image\n";
    await expect(launcher().generateThumbnails(image)).rejects.toThrow("ended with status 1: generate failed: not an image");
    expect(docker.containers).toEqual([]);
  });

  test("an image that the container refuses is not tried again", async () => {
    docker.exitStatus = 65;
    docker.log = "generate failed: not an image\n";
    await expect(launcher().generateThumbnails(image)).rejects.toThrow(new PermanentThumbnailFailure("generate failed: not an image"));
    expect(docker.containers).toEqual([]);
  });

  test("a run that takes too long is stopped", async () => {
    docker.exitStatus = null;
    const slow = launcher({ thumbnail: { image: "thumbnail", memoryMiB: 256, cpus: 1, timeoutSeconds: 0.05 } });
    await expect(slow.generateThumbnails(image)).rejects.toThrow(ThumbnailTimeout);
    expect(docker.containers).toEqual([]);
  });

  test("a second run of the same image leaves the first alone", async () => {
    docker.exitStatus = null;
    const first = launcher({ thumbnail: { image: "thumbnail", memoryMiB: 256, cpus: 1, timeoutSeconds: 0.5 } }).generateThumbnails(image);
    const ended = expect(first).rejects.toThrow(ThumbnailTimeout);
    await vi.waitFor(() => expect(docker.calls).toContain("POST /containers/c1/wait"));
    await expect(launcher().generateThumbnails(image)).rejects.toThrow("another run");
    expect(names()).toEqual(["serve-thumbnail-a1-v1 running"]);
    await ended;
  });

  test("without an image there are none", async () => {
    const none = launcher({ thumbnail: null });
    expect(none.thumbnailGeneratorAvailable).toBe(false);
    await expect(none.generateThumbnails(image)).rejects.toThrow("no thumbnail image");
  });
});

test("a hash is computed in this process, without a container", async () => {
  await storage.put("blobs/ab/cd", new Blob(["abc"]).stream(), "text/plain", 3);
  expect(await launcher().verifyIntegrity({ jobId: "j1", assetId: "a1", objectKey: "blobs/ab/cd" }))
    .toEqual({ sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" });
  await expect(launcher().verifyIntegrity({ jobId: "j1", assetId: "a1", objectKey: "gone" })).rejects.toThrow("not found");
  expect(docker.calls).toEqual([]);
});

describe("sweep", () => {
  test("removes what ended and what ran for a day, and nothing else", async () => {
    const one = launcher({ maxRunning: 10 });
    const start = (jobId: string) => one.launchArchiveExtractor({ ...extraction, jobId });
    await start("old");
    now += 23 * HOUR;
    await start("ended");
    await start("stuck");
    await start("young");
    docker.containers[1].state = "exited";
    docker.containers[2].state = "created";
    docker.containers.push({ id: "x", name: "database", state: "exited", created: 0, labels: {}, spec: {} });

    await one.sweep();
    expect(names()).toEqual(["serve-extract-old running", "serve-extract-stuck created", "serve-extract-young running", "database exited"]);

    now += HOUR + 1000;
    await one.sweep();
    expect(names()).toEqual(["serve-extract-young running", "database exited"]);
  });

  test("goes on after a container that cannot be removed", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const one = launcher({ maxRunning: 10 });
    for (const jobId of ["first", "second"]) await one.launchArchiveExtractor({ ...extraction, jobId });
    for (const container of docker.containers) container.state = "exited";
    docker.override = (call, res) => call.startsWith("DELETE /containers/c1") && (res.writeHead(500).end('{"message":"busy"}'), true);
    await one.sweep();
    expect(names()).toEqual(["serve-extract-first exited"]);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  test("leaves a thumbnail run to the server that waits for it, unless that server is gone", async () => {
    docker.exitStatus = null;
    const waiting = launcher({ thumbnail: { image: "thumbnail", memoryMiB: 256, cpus: 1, timeoutSeconds: 0.5 } }).generateThumbnails(image);
    const ended = expect(waiting).rejects.toThrow(ThumbnailTimeout);
    await vi.waitFor(() => expect(docker.calls).toContain("POST /containers/c1/wait"));
    docker.containers[0].state = "exited";
    await launcher().sweep();
    expect(docker.containers).toHaveLength(1);
    now += HOUR;
    await launcher().sweep();
    expect(docker.containers).toEqual([]);
    await ended;
  });
});
