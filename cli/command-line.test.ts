import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

let configDir: string;
let server: Server;
let origin: string;
let requests: (string | undefined)[];
let reply: { status: number; body: string };

beforeEach(async () => {
  configDir = mkdtempSync(join(tmpdir(), "serve-cli-"));
  requests = [];
  reply = { status: 404, body: "" };
  server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(reply.status).end(reply.body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.close();
  rmSync(configDir, { recursive: true, force: true });
});

/** Run the CLI the way the README documents it. */
function cli(...args: string[]): Promise<{ code: unknown; stderr: string }> {
  const env = { ...process.env, REEARTH_SERVE_CONFIG_DIR: configDir };
  return new Promise((done) => {
    execFile("npm", ["run", "--silent", "cli", "--", ...args], { env }, (error, _stdout, stderr) =>
      done({ code: error?.code ?? 0, stderr }));
  });
}

test("`npm run cli -- <command> --option` passes the options to the CLI", { timeout: 60_000 }, async () => {
  const { stderr } = await cli("login", "--issuer", origin, "--client-id", "cli", "--audience", "api");

  expect(stderr).toContain(`Failed to fetch OIDC configuration from ${origin}`);
  expect(requests).toEqual(["/.well-known/openid-configuration"]);
});

test("an API error is one line and a failed exit", { timeout: 60_000 }, async () => {
  reply = { status: 404, body: JSON.stringify({ error: "Project not found" }) };
  expect(await cli("--endpoint", origin, "project", "show", "p1")).toEqual({
    code: 1,
    stderr: "Error: 404: Project not found\n",
  });

  reply = { status: 502, body: "<html>\n<h1>Bad\u001b[2J gateway</h1>\n</html>" };
  expect(await cli("--endpoint", origin, "project", "show", "p1")).toEqual({
    code: 1,
    stderr: "Error: 502: <html> <h1>Bad [2J gateway</h1> </html>\n",
  });
});
