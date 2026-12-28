import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { samplePayload } from "../core/event/model";
import type { EventListResponse } from "../shared/events";
import type { EventItem } from "./event";
import { registerEventCommands } from "./event";
import { registerWebhookCommands } from "./webhook";
import { forward, localReceiver } from "./webhook-forward";
import { listen } from "./webhook-listen";

// Before the import of `config.ts` reads it: a test must never see, or send, the login of whoever runs it.
vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  process.env.REEARTH_SERVE_CONFIG_DIR = mkdtempSync(`${tmpdir()}/serve-webhook-config-`);
});

type Got = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };
const servers: Server[] = [];

async function serve(answer: (got: Got) => { status: number; body?: unknown; headers?: Record<string, string> }) {
  const got: Got[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body };
      got.push(request);
      const { status, body: reply, headers } = answer(request);
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(reply === undefined ? undefined : JSON.stringify(reply));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, got };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  for (const server of servers.splice(0)) server.close();
});

async function run(endpoint: string, ...args: string[]): Promise<string> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => { lines.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation((line) => { lines.push(String(line)); });
  const program = new Command().exitOverride().option("--endpoint <url>", "", endpoint).option("--json", "", false);
  registerEventCommands(program, program.command("event"));
  registerWebhookCommands(program, program.command("webhook"));
  await program.parseAsync(["node", "cli", ...args]);
  return lines.join("\n");
}

const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;

function event(id: string, type: "asset.created" | "asset.deleted" = "asset.created"): EventItem {
  return { ...samplePayload(type, { id, projectId: "p1", timestamp: 0 }), actor: { type: "user", id: "act_1", userId: "user-1" } };
}

function expectSigned({ headers, body }: Got) {
  const id = String(headers["webhook-id"]);
  const expected = createHmac("sha256", Buffer.alloc(32, 7)).update(`${id}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
  expect(headers["webhook-signature"]).toBe(`v1,${expected}`);
}

describe("forward", () => {
  it("signs the event the way Serve does", async () => {
    const receiver = await serve(() => ({ status: 204 }));
    const forwarded = await forward(localReceiver(receiver.url, SECRET), samplePayload("asset.created", { id: "evt_1", projectId: "p1", timestamp: 0 }));
    expect(forwarded).toMatchObject({ ok: true, result: "204" });
    expectSigned(receiver.got[0]);
  });

  it("does not follow a redirect", async () => {
    const other = await serve(() => ({ status: 200 }));
    const receiver = await serve(() => ({ status: 302, headers: { location: other.url } }));
    const forwarded = await forward(localReceiver(receiver.url), samplePayload("asset.created", { id: "evt_1", projectId: "p1", timestamp: 0 }));
    expect(forwarded).toMatchObject({ ok: false, result: "302" });
    expect(other.got).toHaveLength(0);
  });

  it.each(["file:///etc/hosts", "localhost:3000", "nonsense"])("refuses %s", (url) => {
    expect(() => localReceiver(url)).toThrow("--forward-to");
  });

  it.each(["whsec_c2hvcnQ=", "plain", "whsec_"])("refuses the secret %s", (secret) => {
    expect(() => localReceiver("http://localhost", secret)).toThrow("24 to 64 bytes");
  });
});

describe("listen", () => {
  it("starts at the end of the log, forwards matching events in order, and leaves the user out", async () => {
    const stop = new AbortController();
    const pages: Record<string, EventListResponse> = {
      latest: { events: [], cursor: "c1" },
      c1: { events: [event("evt_1"), event("evt_2", "asset.deleted"), event("evt_3")], cursor: "c2" },
    };
    const sent: string[] = [];
    await listen(["asset.created"], {
      page: async (cursor) => {
        if (cursor === "c2") stop.abort();
        return pages[cursor] ?? { events: [], cursor };
      },
      forward: async (payload) => {
        expect(JSON.stringify(payload)).not.toContain("user-1");
        sent.push(payload.id);
        return { ok: true, result: "200", durationMs: 1 };
      },
      report: () => {}, warn: () => {}, signal: stop.signal, pollMs: 1,
    });
    expect(sent).toEqual(["evt_1", "evt_3"]);
  });

  it("forwards each asset change once when several filters match", async () => {
    const stop = new AbortController();
    const sent: string[] = [];
    await listen(["asset.access_changed", "asset.active_version_changed", "asset.*"], {
      page: async (cursor) => {
        if (cursor === "end") stop.abort();
        return { cursor: "end", events: [
          { ...event("a"), type: "asset.access_changed" },
          { ...event("b"), type: "asset.active_version_changed" },
          { ...event("c"), type: "webhook.created" },
        ] };
      },
      forward: async ({ id }) => {
        sent.push(id);
        return { ok: true, result: "200", durationMs: 1 };
      },
      report: () => {}, warn: () => {}, signal: stop.signal,
    });
    expect(sent).toEqual(["a", "b"]);
  });

  it("goes on from the same place after the server failed, and stops when it is refused", async () => {
    const answers: (EventListResponse | Error)[] = [
      { events: [], cursor: "c1" }, new Error("503: service\n  down\t\u001b"), new TypeError("fetch failed"), new Error("429: slow down"), new Error("403: Forbidden"),
    ];
    const asked: string[] = [];
    const warnings: string[] = [];
    await expect(listen(["*"], {
      page: async (cursor) => {
        asked.push(cursor);
        const answer = answers.shift();
        if (!answer || answer instanceof Error) throw answer;
        return answer;
      },
      forward: async () => ({ ok: true, result: "200", durationMs: 1 }),
      report: () => {}, warn: (message) => { warnings.push(message); }, signal: new AbortController().signal, pollMs: 1,
    })).rejects.toThrow("403");
    expect(asked).toEqual(["latest", "c1", "c1", "c1", "c1"]);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toBe("Reading events failed, trying again: 503: service down");
  });
});

describe("commands", () => {
  const webhook = {
    id: "wh_1", projectId: "p1", url: "https://hooks.example.com/", description: null, events: ["asset.*"], enabled: true, disabledReason: null,
    consecutiveFailures: 0, failingSince: null, previousSecretUntil: null, createdAt: 0, updatedAt: 0,
  };

  it("creates a webhook and prints the secret", async () => {
    const api = await serve(() => ({ status: 201, body: { webhook, secret: SECRET } }));
    const text = await run(api.url, "webhook", "create", "--project", "p1", "--url", webhook.url, "--events", "asset.*, webhook.disabled");
    expect(api.got[0]).toMatchObject({ method: "POST", url: "/api/v1/projects/p1/webhooks" });
    expect(api.got[0].headers.authorization).toBeUndefined();
    expect(JSON.parse(api.got[0].body)).toEqual({ url: webhook.url, events: ["asset.*", "webhook.disabled"] });
    expect(text).toContain(SECRET);
  });

  it("refuses an unknown event type before it asks the server", async () => {
    const api = await serve(() => ({ status: 500 }));
    await expect(run(api.url, "webhook", "create", "--project", "p1", "--url", webhook.url, "--events", "asset.dirty")).rejects.toThrow("Unknown event type: asset.dirty");
    expect(api.got).toHaveLength(0);
  });

  it("replays by ID, or everything that failed since a time", async () => {
    const api = await serve(() => ({ status: 202, body: { deliveries: [] } }));
    await run(api.url, "webhook", "replay", "evt_1", "evt_2", "--to", "wh_1", "--project", "p1");
    await run(api.url, "webhook", "replay", "--failed", "--after", "1970-01-01T00:00:01Z", "--to", "wh_1", "--project", "p1");
    expect(api.got.map(({ url, body }) => [url, JSON.parse(body)])).toEqual([
      ["/api/v1/projects/p1/webhooks/wh_1/replay", { eventIds: ["evt_1", "evt_2"] }],
      ["/api/v1/projects/p1/webhooks/wh_1/replay", { filter: { status: "failed", after: 1000 } }],
    ]);
    await expect(run(api.url, "webhook", "replay", "--to", "wh_1", "--project", "p1")).rejects.toThrow("either event IDs or --failed");
    await expect(run(api.url, "webhook", "replay", "evt_1", "--failed", "--to", "wh_1", "--project", "p1")).rejects.toThrow("either");
  });

  it("triggers through Serve, or straight to a local receiver without asking Serve", async () => {
    vi.stubEnv("REEARTH_SERVE_WEBHOOK_SECRET", SECRET);
    const api = await serve(() => ({ status: 202, body: { delivery: { id: "whd_1" } } }));
    const receiver = await serve(() => ({ status: 200 }));
    await run(api.url, "webhook", "trigger", "asset.deleted", "--to", "wh_1", "--project", "p1");
    await run(api.url, "webhook", "trigger", "asset.deleted", "--forward-to", receiver.url);
    expect(api.got.map(({ url, body }) => [url, body])).toEqual([["/api/v1/projects/p1/webhooks/wh_1/test", '{"type":"asset.deleted"}']]);
    expect(JSON.parse(receiver.got[0].body)).toMatchObject({ type: "asset.deleted", test: true });
    expectSigned(receiver.got[0]);
  });

  it("lists events with the filters it was given", async () => {
    const api = await serve(() => ({ status: 200, body: { events: [event("evt_1")], cursor: "next" } }));
    const text = await run(api.url, "event", "list", "--project", "p1", "--type", "asset.*", "--asset", "a1");
    expect(api.got[0].url).toBe("/api/v1/projects/p1/events?assetId=a1&type=asset.*");
    expect(text).toContain("user:user-1");
    expect(text).toContain("--cursor next");
  });
});
