import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DockerHost } from "./config";

export type FakeContainer = {
  id: string;
  name: string;
  state: "created" | "running" | "exited";
  created: number;
  labels: Record<string, string>;
  spec: Record<string, unknown>;
};

export type FakeDocker = {
  host: DockerHost;
  containers: FakeContainer[];
  networks: Record<string, { Internal: boolean; EnableIPv6?: boolean; Options?: Record<string, string>; IPAM?: { Config: { Subnet: string }[] } }>;
  /** `METHOD /path` of every request, without the API version and the query. */
  calls: string[];
  /** Answers a call instead of the fake. Return false to leave it to the fake. */
  override: (call: string, res: http.ServerResponse) => boolean;
  /** Exit status of a container somebody waits for. Null keeps them waiting. */
  exitStatus: number | null;
  log: string;
  now: () => number;
  close: () => Promise<void>;
};

/** A Docker daemon for tests, on a unix socket, with the calls the launcher makes. */
export async function fakeDocker(): Promise<FakeDocker> {
  const directory = await mkdtemp(join(tmpdir(), "docker-"));
  const socketPath = join(directory, "s");
  let nextId = 1;
  const fake: FakeDocker = {
    host: { socketPath }, containers: [], networks: { jobs: { Internal: true, Options: { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" } } }, calls: [], override: () => false, exitStatus: 0, log: "", now: Date.now,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true });
    },
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url ?? "", "http://docker");
      const path = url.pathname.replace(/^\/v1\.\d+/, "");
      const call = `${req.method} ${path}`;
      fake.calls.push(call);
      if (!fake.override(call, res)) answer(call, url, Buffer.concat(chunks), res);
    });
  });

  function answer(call: string, url: URL, body: Buffer, res: http.ServerResponse): void {
    const send = (status: number, value?: unknown) => res.writeHead(status).end(value === undefined ? undefined : JSON.stringify(value));
    const [, id = "", action = ""] = /^\S+ \/(?:containers|networks)\/([^/]+)(?:\/(\w+))?$/.exec(call) ?? [];
    const container = fake.containers.find((one) => one.id === id);
    if (call.startsWith("GET /networks/")) {
      const network = fake.networks[id];
      return network ? void send(200, { Name: id, ...network }) : void send(404, { message: `network ${id} not found` });
    }
    if (call === "GET /containers/json") {
      const wanted: string[] = JSON.parse(url.searchParams.get("filters") ?? "{}").label ?? [];
      const found = fake.containers.filter(({ labels }) => wanted.every((label) => {
        const [name, value] = label.split("=");
        return value === undefined ? name in labels : labels[name] === value;
      }));
      return void send(200, found.map((one) => ({ Id: one.id, Names: [`/${one.name}`], State: one.state, Status: `state ${one.state}`, Created: one.created, Labels: one.labels })));
    }
    if (call === "POST /containers/create") {
      const name = url.searchParams.get("name") ?? "";
      if (fake.containers.some((one) => one.name === name)) return void send(409, { message: "the name is in use" });
      const spec = JSON.parse(body.toString());
      const created: FakeContainer = { id: `c${nextId++}`, name, state: "created", created: Math.floor(fake.now() / 1000), labels: spec.Labels, spec };
      fake.containers.push(created);
      return void send(201, { Id: created.id });
    }
    if (!container) return void send(404, { message: "no such container" });
    if (call.startsWith("DELETE")) {
      fake.containers.splice(fake.containers.indexOf(container), 1);
      return void send(204);
    }
    if (action === "start") {
      container.state = "running";
      return void send(204);
    }
    if (action === "wait") {
      if (fake.exitStatus === null) return;
      container.state = "exited";
      return void send(200, { StatusCode: fake.exitStatus });
    }
    if (action === "logs") {
      const text = Buffer.from(fake.log);
      const header = Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]);
      header.writeUInt32BE(text.length, 4);
      return void res.writeHead(200).end(Buffer.concat([header, text]));
    }
    send(500, { message: `the fake does not know ${call}` });
  }

  server.listen(socketPath);
  await once(server, "listening");
  return fake;
}
