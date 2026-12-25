import { describe, expect, test } from "vitest";
import { parseDockerHost, parseDockerLauncherConfig } from "./config";

const NEEDED = { CONTAINER_NETWORK: "serve-jobs", CONTAINER_EXTRACTOR_IMAGE: "example/extractor:1" };

describe("parseDockerLauncherConfig", () => {
  test("the defaults, with thumbnails left to the server", () => {
    expect(parseDockerLauncherConfig(NEEDED)).toEqual({
      kind: "docker",
      host: { socketPath: "/var/run/docker.sock" },
      network: "serve-jobs",
      extractor: { image: "example/extractor:1", memoryMiB: 1024, cpus: 1 },
      thumbnail: null,
      maxRunning: 4,
    });
  });

  test("every setting", () => {
    expect(parseDockerLauncherConfig({
      ...NEEDED,
      DOCKER_HOST: "tcp://socket-proxy:2375",
      CONTAINER_EXTRACTOR_MEMORY_MB: "2048",
      CONTAINER_EXTRACTOR_CPUS: "1.5",
      CONTAINER_THUMBNAIL_IMAGE: "example/thumbnail@sha256:abc",
      CONTAINER_THUMBNAIL_MEMORY_MB: "512",
      CONTAINER_THUMBNAIL_CPUS: "0.5",
      CONTAINER_THUMBNAIL_TIMEOUT_SECONDS: "60",
      CONTAINER_MAX_RUNNING: "8",
    })).toEqual({
      kind: "docker",
      host: { host: "socket-proxy", port: 2375 },
      network: "serve-jobs",
      extractor: { image: "example/extractor:1", memoryMiB: 2048, cpus: 1.5 },
      thumbnail: { image: "example/thumbnail@sha256:abc", memoryMiB: 512, cpus: 0.5, timeoutSeconds: 60 },
      maxRunning: 8,
    });
  });

  test("names every missing setting at once", () => {
    expect(() => parseDockerLauncherConfig({})).toThrow("CONTAINER_NETWORK and CONTAINER_EXTRACTOR_IMAGE");
  });

  test.each(["host", "bridge", "default", "none", "Host", "container:abc", "a/b", "-x", "a b"])("the network %j is refused", (name) => {
    expect(() => parseDockerLauncherConfig({ ...NEEDED, CONTAINER_NETWORK: name })).toThrow("CONTAINER_NETWORK must be the name of a network made for these containers");
  });

  test.each([
    ["CONTAINER_EXTRACTOR_MEMORY_MB", "1g"],
    ["CONTAINER_EXTRACTOR_MEMORY_MB", "100"],
    ["CONTAINER_EXTRACTOR_CPUS", "0"],
    ["CONTAINER_EXTRACTOR_CPUS", "1e3"],
    ["CONTAINER_MAX_RUNNING", "0"],
    ["CONTAINER_MAX_RUNNING", "-1"],
    ["CONTAINER_MAX_RUNNING", "2.5"],
    ["CONTAINER_EXTRACTOR_IMAGE", "--privileged"],
    ["CONTAINER_EXTRACTOR_IMAGE", "a b"],
  ])("%s=%j is refused", (name, value) => {
    expect(() => parseDockerLauncherConfig({ ...NEEDED, [name]: value })).toThrow(name);
  });

  test("a thumbnail run may not outlast its credentials", () => {
    expect(() => parseDockerLauncherConfig({ ...NEEDED, CONTAINER_THUMBNAIL_IMAGE: "t", CONTAINER_THUMBNAIL_TIMEOUT_SECONDS: "1800" }))
      .toThrow("CONTAINER_THUMBNAIL_TIMEOUT_SECONDS");
  });
});

describe("parseDockerHost", () => {
  test.each([
    ["unix:///run/user/1000/docker.sock", { socketPath: "/run/user/1000/docker.sock" }],
    ["tcp://127.0.0.1:2375", { host: "127.0.0.1", port: 2375 }],
    ["tcp://localhost:2375", { host: "localhost", port: 2375 }],
    ["tcp://10.1.2.3:2375", { host: "10.1.2.3", port: 2375 }],
    ["tcp://172.31.0.1:2375", { host: "172.31.0.1", port: 2375 }],
    ["tcp://[::1]:2375", { host: "::1", port: 2375 }],
    ["tcp://[fd00::1]:2375", { host: "fd00::1", port: 2375 }],
  ])("%s", (value, expected) => {
    expect(parseDockerHost(value)).toEqual(expected);
  });

  test.each([
    "tcp://203.0.113.5:2375", "tcp://172.32.0.1:2375", "tcp://docker.example.com:2375", "tcp://10.example.com:2375",
    "tcp://0.0.0.0:2375", "tcp://[2001:db8::1]:2375", "tcp://169.254.169.254:80",
  ])("%s could be reached by others", (value) => {
    expect(() => parseDockerHost(value)).toThrow("full control");
  });

  test.each(["", "/var/run/docker.sock", "unix://docker.sock", "http://localhost:2375", "tcp://localhost", "tcp://localhost:0", "tcp://localhost:70000", "tcp://u:p@localhost:2375", "ssh://host"])(
    "%j is no Docker address", (value) => {
      expect(() => parseDockerHost(value)).toThrow("DOCKER_HOST must be");
    });
});
