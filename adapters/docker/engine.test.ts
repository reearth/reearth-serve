import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DockerEngine, DockerError } from "./engine";
import { fakeDocker, type FakeDocker } from "./fake-docker";

let docker: FakeDocker;
let engine: DockerEngine;

beforeEach(async () => {
  docker = await fakeDocker();
  engine = new DockerEngine(docker.host);
});
afterEach(() => docker.close());

describe("DockerEngine", () => {
  test("a network that does not exist is null", async () => {
    expect(await engine.network("jobs")).toMatchObject({ Name: "jobs", Internal: true });
    expect(await engine.network("other")).toBeNull();
  });

  test("creates, starts, waits, reads the log and removes", async () => {
    docker.exitStatus = 3;
    docker.log = "a line\nänother\n";
    const id = await engine.create("one", { Labels: {} });
    expect(id).toBe("c1");
    expect(await engine.create("one", { Labels: {} })).toBeNull();
    await engine.start("c1");
    expect(await engine.wait("c1", 1000)).toBe(3);
    expect(await engine.logTail("c1", 5)).toBe("a line\nänother\n");
    await engine.remove("c1");
    await engine.remove("c1");
    expect(docker.containers).toEqual([]);
  });

  test("an error carries the status and the reason Docker gives", async () => {
    docker.override = (_, res) => (res.writeHead(404).end('{"message":"No such image: x"}'), true);
    const error = await engine.create("one", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DockerError);
    expect(error).toMatchObject({ status: 404, message: "docker create failed (404): No such image: x" });
  });

  test("a page that is not Docker's is not quoted", async () => {
    docker.override = (_, res) => (res.writeHead(502).end("<html>proxy</html>"), true);
    await expect(engine.list([])).rejects.toThrow("docker list failed (502): no reason given");
  });

  test("a daemon that does not answer in time", async () => {
    docker.exitStatus = null;
    await engine.create("one", { Labels: {} });
    await expect(engine.wait("c1", 50)).rejects.toMatchObject({ status: null, message: "docker wait failed (no answer): timed out" });
  });

  test("an answer that stops half way is an error, not a short answer", async () => {
    docker.override = (_, res) => (res.writeHead(200, { "Content-Length": 100 }).write("[]"), setTimeout(() => res.destroy(), 20), true);
    await expect(engine.list([])).rejects.toBeInstanceOf(DockerError);
  });

  test("an answer without end is cut off", async () => {
    docker.override = (_, res) => {
      const more = () => { while (!res.destroyed && res.write(Buffer.alloc(1 << 20))); };
      res.on("drain", more);
      more();
      return true;
    };
    await expect(engine.logTail("c1", 1)).rejects.toThrow("too large");
  });

  test("no daemon at all", async () => {
    await expect(new DockerEngine({ socketPath: "/nonexistent/docker.sock" }).list([])).rejects.toThrow("docker list failed (no answer): ENOENT");
  });
});
