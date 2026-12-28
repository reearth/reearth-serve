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

it.each([undefined, null, 0, 1000])("webhook dates at %s", async (at) => {
  const webhook = {
    id: "wh", events: ["*"], enabled: true, url: "https://example.com", createdAt: 1000,
    failingSince: at, previousSecretUntil: at, consecutiveFailures: 2,
  };
  const text = at === null || at === 0
    ? await run(200, { webhook }, "webhook", "get", "wh", "--project", "p1")
    : await run(200, { webhooks: [webhook] }, "webhook", "list", "--project", "p1");
  expect(text).toContain("ID:          wh");
  if (at == null) expect(text).not.toMatch(/Failing:|Old secret:/);
  else {
    expect(text).toContain("2 in a row since " + new Date(at).toISOString());
    expect(text).toContain("also signs until " + new Date(at).toISOString());
  }
});

it("deliveries print only the result fields and retry dates that are present", async () => {
  const base = { eventType: "asset.created", eventId: "e", status: "pending", attempts: 1, createdAt: 0, updatedAt: 0 };
  const deliveries = [
    base, { ...base, httpStatus: null, error: null, nextAttemptAt: null },
    { ...base, httpStatus: 0, nextAttemptAt: 0 }, { ...base, error: "timeout", nextAttemptAt: 1000 },
    { ...base, httpStatus: 503, error: "http_status" }, { ...base, error: 0 },
    { ...base, leftOut: 1 }, { ...base, leftOut: 1, error: null }, { ...base, leftOut: 1, error: "project_limit" },
  ];
  const lines = (await run(200, { deliveries }, "webhook", "deliveries", "wh", "--project", "p1")).split("\n");
  const prefix = "1970-01-01T00:00:00.000Z  asset.created  e  pending";
  const omitted = "1970-01-01T00:00:00.000Z  1 deliveries left out until 1970-01-01T00:00:00.000Z, from e on";
  expect(lines).toEqual([
    prefix + "  attempts 1", prefix + "  attempts 1",
    prefix + " (0)  attempts 1  next 1970-01-01T00:00:00.000Z",
    prefix + " (timeout)  attempts 1  next 1970-01-01T00:00:01.000Z",
    prefix + " (503 http_status)  attempts 1", prefix + " (0)  attempts 1", omitted, omitted, omitted + " (project_limit)",
  ]);
});
