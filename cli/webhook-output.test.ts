import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { registerWebhookCommands } from "./webhook";

vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  process.env.REEARTH_SERVE_CONFIG_DIR = mkdtempSync(`${tmpdir()}/serve-webhook-config-`);
});

const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
let server: Server;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  server.close();
});

async function run(status: number, body: unknown, ...args: string[]): Promise<string> {
  server = createServer((_req, res) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => { lines.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation((line) => { lines.push(String(line)); });
  const program = new Command().exitOverride().option("--endpoint <url>", "", `http://127.0.0.1:${(server.address() as AddressInfo).port}`).option("--json", "", false);
  registerWebhookCommands(program, program.command("webhook"));
  await program.parseAsync(["node", "cli", ...args]).catch((e: Error) => lines.push(e.message));
  return lines.join("\n");
}

it("a description cannot send control sequences to the terminal", async () => {
  const webhook = {
    id: "wh_1", projectId: "p1", url: "https://hooks.example.com/", description: "x\u001b]52;c;cm0gLXJmIH4=\u0007\u001b[2J\n\u202eEnabled:     yes", events: ["*"],
    enabled: false, disabledReason: "gone", consecutiveFailures: 0, failingSince: null, previousSecretUntil: null, createdAt: 0, updatedAt: 0,
  };
  expect(await run(200, { webhooks: [webhook] }, "webhook", "list", "--project", "p1")).not.toMatch(/[\u001b\u202e]/);
});

it("listen does not print a secret that came from the environment", async () => {
  vi.stubEnv("REEARTH_SERVE_WEBHOOK_SECRET", SECRET);
  expect(await run(403, { error: "Forbidden" }, "webhook", "listen", "--project", "p1", "--forward-to", "http://127.0.0.1:9/")).not.toContain(SECRET);
});
