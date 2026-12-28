import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { BASE, EVENT_ERASURE_SECRET, ORIGINAL_VERSIONS, internalHeaders, signToken } from "./helpers";

async function api(token: string, method: string, path: string, body?: unknown) {
  return fetch(`${BASE}/api/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function projectWithAnAsset() {
  const user = `events-owner-${crypto.randomUUID().slice(0, 8)}`;
  const viewerId = `events-viewer-${crypto.randomUUID().slice(0, 8)}`;
  const owner = await signToken({ sub: user });
  const { workspace } = await (await api(owner, "POST", "/workspaces", { name: user })).json() as { workspace: { id: string } };
  await api(owner, "POST", `/workspaces/${workspace.id}/members`, { userId: viewerId, role: "viewer" });
  const { project } = await (await api(owner, "POST", "/projects", { name: "events", workspaceId: workspace.id })).json() as { project: { id: string } };
  const res = await fetch(`${BASE}/api/v1/assets`, {
    method: "POST", body: "hello",
    headers: { Authorization: `Bearer ${owner}`, "Content-Type": "text/plain", "Content-Length": "5", "X-Filename": "private-name.txt", "X-Project-Id": project.id },
  });
  expect(res.status).toBe(201);
  const { asset } = await res.json() as { asset: { id: string } };
  return { user, owner, viewer: await signToken({ sub: viewerId }), project: project.id, asset: asset.id };
}

type Page = { events: { id: string; type: string; actor: { userId?: string } }[]; cursor?: string };

describe("event log", () => {
  const uploadEvents = ORIGINAL_VERSIONS ? ["asset.version.created", "asset.created"] : ["asset.created"];

  test("an upload and a change are in the project's log, with who made them, for an admin only", async () => {
    const p = await projectWithAnAsset();
    expect((await api(p.owner, "PATCH", `/assets/${p.asset}`, { description: "private words" })).status).toBe(200);
    const res = await api(p.owner, "GET", `/projects/${p.project}/events?assetId=${p.asset}`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("private");
    const { events } = JSON.parse(text) as Page;
    expect(events.map(({ type }) => type)).toEqual(["asset.updated", ...uploadEvents]);
    if (ORIGINAL_VERSIONS) expect(events[1]).toMatchObject({ data: { version: 0 } });
    for (const event of events) expect(event.actor.userId).toBe(p.user);
    expect((await api(p.viewer, "GET", `/projects/${p.project}/events`)).status).toBe(403);
  });

  test("an access change is listed only under its current name", async () => {
    const p = await projectWithAnAsset();
    expect((await api(p.owner, "PATCH", `/assets/${p.asset}`, { access: "restricted" })).status).toBe(200);
    const path = `/projects/${p.project}/events?type=`;
    const res = await api(p.owner, "GET", path + "asset.access_changed");
    expect(res.status).toBe(200);
    expect((await res.json() as Page).events).toMatchObject([{ type: "asset.access_changed" }]);
    for (const type of ["asset.access.changed", "asset.access.*", "asset.active_version.changed", "asset.active_version.*"]) {
      expect((await api(p.owner, "GET", path + type)).status).toBe(400);
    }
  });

  test("a follower sees only what comes after its cursor", async () => {
    const p = await projectWithAnAsset();
    const follow = async (cursor: string) => await (await api(p.owner, "GET", `/projects/${p.project}/events?order=asc&cursor=${cursor}`)).json() as Page;
    const start = await follow("latest");
    expect(start.events).toEqual([]);
    await api(p.owner, "DELETE", `/assets/${p.asset}`);
    const next = await follow(start.cursor ?? "");
    expect(next.events.map(({ type }) => type)).toEqual(["asset.deleted"]);
    expect((await follow(next.cursor ?? "")).events).toEqual([]);
  });

  test("an erasure needs its own secret and takes the person out of the log", async () => {
    const p = await projectWithAnAsset();
    const erase = (headers: Record<string, string>) => fetch(`${BASE}/api/internal/events/erasures`, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ userId: p.user }),
    });
    expect((await erase({})).status).toBe(401);
    expect((await erase(internalHeaders())).status).toBe(401);
    const erased = await erase({ Authorization: `Bearer ${EVENT_ERASURE_SECRET}` });
    expect(erased.status).toBe(200);
    expect(await erased.json()).toEqual({ changed: 1, complete: true });
    const { events } = await (await api(p.owner, "GET", `/projects/${p.project}/events`)).json() as Page;
    expect(events.map(({ type }) => type)).toEqual(uploadEvents);
    for (const event of events) expect(event.actor.userId).toBeUndefined();
  });

  test("the CLI lists events", async () => {
    const p = await projectWithAnAsset();
    const config = mkdtempSync(join(tmpdir(), "serve-e2e-events-"));
    writeFileSync(join(config, "credentials.json"), JSON.stringify({ accessToken: p.owner, expiresAt: Date.now() + 3600_000 }), { mode: 0o600 });
    const out = execFileSync("npx", ["tsx", "cli/index.ts", "--endpoint", BASE, "event", "list", "--project", p.project, "--type", "asset.*"], {
      encoding: "utf-8", env: { ...process.env, REEARTH_SERVE_CONFIG_DIR: config },
    });
    expect(out).toContain("asset.created");
    expect(out).toContain(p.asset);
  });
});

describe("webhooks", () => {
  // None of these gets as far as a DNS lookup.
  test.each([
    "http://hooks.example.com/", "https://localhost/", "https://127.0.0.1/", "https://0x7f000001/", "https://[::1]/", "https://[::ffff:10.0.0.1]/",
    "https://169.254.169.254/latest", "https://metadata.google.internal/", "https://user@hooks.example.com/", "https://hooks.example.com:8443/",
  ])("%s is refused", async (url) => {
    const p = await projectWithAnAsset();
    const res = await api(p.owner, "POST", `/projects/${p.project}/webhooks`, { url, events: ["*"] });
    expect(res.status).toBe(400);
    const list = await api(p.owner, "GET", `/projects/${p.project}/webhooks`);
    expect(await list.json()).toEqual({ webhooks: [] });
  });

  test("a viewer cannot list them", async () => {
    const p = await projectWithAnAsset();
    expect((await api(p.viewer, "GET", `/projects/${p.project}/webhooks`)).status).toBe(403);
  });
});
