import { beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import { handleScheduled } from "../../core/cleanup/handler";
import type { ExtractionMessage } from "../../core/extraction/handler";
import { writeZip } from "../../adapters/memory/zip";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";
const text = (s: string) => new TextEncoder().encode(s);

let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let sessionId: string;
let sent: ExtractionMessage[];

beforeEach(() => {
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" });
  sent = [];
  runtime.deps.extractionQueue = { send: async (message) => void sent.push(message) };
  runtime.deps.extractionStuckThresholdMs = -1000;
  app = createApp(runtime.deps);
});

function post(path: string, body: BodyInit | null, headers: Record<string, string>) {
  return app.fetch(new Request(`http://localhost${path}`, { method: "POST", body, headers }));
}

async function upload(filename: string): Promise<string> {
  const bytes = filename.endsWith(".zip") ? new Uint8Array(writeZip([{ name: "a.txt", data: text("in place") }])) : text("tar");
  const res = await post("/api/v1/assets", bytes, { "Content-Length": String(bytes.byteLength), "X-Filename": filename });
  expect(res.status).toBe(201);
  sessionId = res.headers.get("X-Session-Id")!;
  sent = [];
  return ((await res.json()) as { asset: { id: string } }).asset.id;
}

async function report(id: string, body: Record<string, unknown>) {
  const res = await post(`/api/internal/jobs/${id}/status`, JSON.stringify(body), { Authorization: `Bearer ${SECRET}` });
  expect(res.status).toBe(200);
}

const refusal = { status: "failed", error: "archive exceeds extraction limits", permanent: true };

test("the cron runs a failed job again, unless the extractor refused the archive for good", async () => {
  const id = await upload("a.zip");
  await report(id, { ...refusal, permanent: undefined });
  await handleScheduled(runtime.deps);
  expect(sent).toHaveLength(1);

  await report(id, refusal);
  await handleScheduled(runtime.deps);
  expect(sent).toHaveLength(1);
  expect(await runtime.deps.jobs.find(id)).toMatchObject({ status: "failed", error: refusal.error });
});

test("files written before the refusal do not bring the job back", async () => {
  const id = await upload("a.tar.gz");
  await report(id, { status: "running", fileCount: 40, extractedSize: 4000 });
  await report(id, refusal);
  await handleScheduled(runtime.deps);
  expect(sent).toEqual([]);
});

test("a refused zip is still served in place, a refused tar is failed", async () => {
  const zip = await upload("a.zip");
  await report(zip, refusal);
  expect((await runtime.deps.jobs.find(zip))!.failureClass).toBe("slower-reads");
  expect(await (await app.fetch(new Request(`http://localhost/files/${zip}/a.txt`))).text()).toBe("in place");

  const tar = await upload("a.tar.gz");
  await report(tar, refusal);
  expect((await runtime.deps.jobs.find(tar))!.failureClass).toBe("missing-feature");
  expect((await runtime.deps.metadata.find(tar))!.status).toBe("failed");
});

test("a manual retry runs a refused job, and the cron looks after that run", async () => {
  const id = await upload("a.zip");
  await report(id, refusal);
  expect((await post(`/api/v1/jobs/${id}/retry`, null, { "X-Session-Id": sessionId })).status).toBe(200);
  expect(sent).toHaveLength(1);
  await report(id, { status: "running" });
  await handleScheduled(runtime.deps);
  expect(sent).toHaveLength(2);
});

test.each([
  ["the asset cannot be read", () => vi.spyOn(runtime.deps.metadata, "find").mockRejectedValueOnce(new Error("database down"))],
  ["the job and the asset cannot be saved together", () => vi.spyOn(runtime.deps.writes, "saveJob").mockRejectedValueOnce(new Error("database down"))],
])("a refusal reported while %s is reported again, and then settles the asset", async (_, breakOnce) => {
  const id = await upload("a.tar.gz");
  await report(id, { status: "running" });
  breakOnce();
  await report(id, refusal);
  expect((await runtime.deps.metadata.find(id))!.status).toBe("extracting");

  await handleScheduled(runtime.deps);
  expect(sent).toHaveLength(1);
  await report(id, refusal);
  expect((await runtime.deps.metadata.find(id))!.status).toBe("failed");
  await handleScheduled(runtime.deps);
  expect(sent).toHaveLength(1);
});
