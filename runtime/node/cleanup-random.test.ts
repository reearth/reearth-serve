// Random uploads, deletes, expiries, extractions and cron runs against SQLite
// and in-memory storage (ADR-000): what a row needs is always there, and once
// everything is deleted nothing is left.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import { buildNodeRuntime } from "./deps";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SECRET = "test-secret";

type Extraction = { jobId: string; root: string; assetId: string; written: string[]; state: "running" | "completed" | "dead" };

function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test.each(Array.from({ length: 12 }, (_, i) => i + 1))("seed %i", async (seed) => {
  const next = random(seed);
  const pick = <T>(from: T[]): T | undefined => from[Math.floor(next() * from.length)];
  const { deps } = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" });
  const app = createApp(deps);
  let session: Record<string, string> = {};
  let n = 0;
  const assets = new Set<string>();
  const versions = new Map<string, string>();
  const extractions: Extraction[] = [];

  async function api(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
    const res = await app.fetch(new Request(`http://localhost${path}`, { method, body, headers: { ...session, ...headers } }));
    const id = res.headers.get("X-Session-Id");
    if (id) session = { "X-Session-Id": id };
    return res;
  }
  async function upload(path: string) {
    const body = `archive ${n++}`;
    const res = await api("POST", path, body, { "Content-Type": "application/x-tar", "Content-Length": String(body.length), "X-Filename": "a.tar" });
    expect(res.status).toBe(201);
    return await res.json() as { asset: { id: string }; version?: { id: string; jobId: string } };
  }
  const report = (e: Extraction, status: string) => api("POST", `/api/internal/jobs/${e.jobId}/status`,
    JSON.stringify({ status, fileCount: e.written.length }), { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` });
  const write = async (e: Extraction, name: string) => {
    await deps.storage.put(`${e.root}/${name}`, new Response("x").body!, "text/plain", 1);
    e.written.push(`${e.root}/${name}`);
  };

  /** A working extractor reports often and is stopped after a day, so none is silent for longer than the cron waits. */
  async function pass(ms: number) {
    for (const e of extractions) if (e.state === "running") await report(e, "running");
    vi.setSystemTime(Date.now() + ms);
    if (ms > 24 * HOUR) for (const e of extractions) if (e.state === "running") e.state = "dead";
  }

  const steps: [number, () => Promise<unknown>][] = [
    [3, async () => {
      const { asset } = await upload("/api/v1/assets");
      assets.add(asset.id);
      if (next() < 0.5) await deps.metadata.update(asset.id, { expiresAt: 0 });
      extractions.push({ jobId: asset.id, assetId: asset.id, root: `assets/${asset.id}`, written: [], state: "running" });
    }],
    [3, async () => {
      const assetId = pick([...assets]);
      if (!assetId || !(await deps.metadata.find(assetId))) return;
      const version = (await upload(`/api/v1/assets/${assetId}`)).version!;
      versions.set(version.id, assetId);
      extractions.push({ jobId: version.jobId, assetId, root: `assets/${assetId}/v/${version.id}`, written: [], state: "running" });
    }],
    [8, async () => {
      const e = pick(extractions.filter((x) => x.state === "running"));
      if (!e) return;
      await write(e, `files/${n++}.txt`);
      await report(e, "running");
    }],
    [3, async () => {
      const e = pick(extractions.filter((x) => x.state === "running"));
      if (!e) return;
      await write(e, "_archive/_log.txt");
      e.state = next() < 0.6 ? "completed" : "dead";
      if (e.state === "completed") await report(e, "completed");
    }],
    [2, async () => { const id = pick([...assets]); if (id) await api("DELETE", `/api/v1/assets/${id}`); }],
    [2, async () => { const v = pick([...versions]); if (v) await api("DELETE", `/api/v1/assets/${v[1]}/versions/${v[0]}`); }],
    [2, () => pass(pick([10 * MINUTE, 2 * HOUR, 26 * HOUR])!)],
    [4, () => handleScheduled(deps)],
  ];
  const total = steps.reduce((sum, [weight]) => sum + weight, 0);

  async function nothingNeededIsMissing() {
    const stored = new Set((await deps.storage.list("", { limit: 10_000 })).keys);
    for (const e of extractions) {
      const id = e.root.split("/v/")[1];
      if (id ? await deps.versions.find(id) : await deps.metadata.find(e.assetId)) {
        expect(e.written.filter((key) => !stored.has(key))).toEqual([]);
      }
    }
  }

  for (let i = 0; i < 120; i++) {
    let at = next() * total;
    await steps.find(([weight]) => (at -= weight) < 0)![1]();
    await nothingNeededIsMissing();
  }
  expect(extractions.length).toBeGreaterThan(5);

  for (const id of assets) await api("DELETE", `/api/v1/assets/${id}`);
  for (const e of extractions) if (e.state === "running") await write(e, "files/last.txt");
  for (let i = 0; i < 4; i++) {
    await pass(26 * HOUR);
    await handleScheduled(deps);
  }
  expect((await deps.storage.list("")).keys).toEqual([]);
  expect(await deps.pendingCleanup.list(10)).toEqual([]);
}, 30_000);
