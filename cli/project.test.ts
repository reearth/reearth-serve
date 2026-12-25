import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { rmSync } from "node:fs";
import { Command } from "commander";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";

const configDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(`${tmpdir()}/serve-cli-project-`);
  process.env.REEARTH_SERVE_CONFIG_DIR = dir;
  return dir;
});

import { saveConfig } from "./config";
import { registerProjectCommands } from "./project";

let server: Server;
let endpoint: string;
let needsWorkspace: boolean;
let created: unknown[];

beforeEach(async () => {
  needsWorkspace = true;
  created = [];
  saveConfig({});
  server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text) as { name: string; workspaceId?: string };
    created.push(body);
    const refused = needsWorkspace && !body.workspaceId;
    res.writeHead(refused ? 400 : 201, { "Content-Type": "application/json" });
    res.end(JSON.stringify(refused
      ? { error: "workspaceId is required" }
      : { project: { id: "p1", name: body.name, ownerId: "u1", createdAt: 0, updatedAt: 0 } }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  server.close();
  vi.restoreAllMocks();
});

afterAll(() => rmSync(configDir, { recursive: true, force: true }));

function project(...args: string[]): Promise<unknown> {
  const program = new Command().option("--endpoint <url>", "", endpoint).option("--json", "", false);
  registerProjectCommands(program, program.command("project"));
  return program.parseAsync(["project", ...args], { from: "user" });
}

test("project create sends the default workspace", async () => {
  saveConfig({ defaultWorkspace: "ws-default" });
  await project("create", "maps");
  expect(created).toEqual([{ name: "maps", workspaceId: "ws-default" }]);
});

test("project create --workspace wins over the default workspace", async () => {
  saveConfig({ defaultWorkspace: "ws-default" });
  await project("create", "maps", "--workspace", "ws-flag");
  expect(created).toEqual([{ name: "maps", workspaceId: "ws-flag" }]);
});

test("project create says how to choose a workspace when the server needs one", async () => {
  await expect(project("create", "maps")).rejects.toThrow(/--workspace <id>.*workspace use <id>/);
});

test("project create works without a workspace where the server allows it", async () => {
  needsWorkspace = false;
  await project("create", "maps");
  expect(created).toEqual([{ name: "maps" }]);
});
