// How many calls one scheduled run makes with a backlog of everything (ADR-000).
// Cloudflare ends a run at its 1,000th. A tenth is left for the steps that this
// backlog gives nothing to do.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { NodeSqlClient } from "../../adapters/memory/sqlite-node";
import { handleScheduled } from "../../core/cleanup/handler";
import type { BucketName, CredentialId, ObjectKey, UploadId } from "../../core/compat/model";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const LIMIT = 900;
const CLOUDFLARE_BUDGET = 700;
const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const JOBS = 60;
let runtime: NodeRuntime;

const idOf = (kind: string, i: number) => kind + String(i).padStart(16 - kind.length, "0");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: "test-secret" });
  runtime.deps.limits = { subrequestBudget: CLOUDFLARE_BUDGET };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function backlog({ assets, ...job }: { status: "running" | "pending"; retryCount: number; assets: boolean }): Promise<void> {
  const { deps } = runtime;
  const write = (key: string) => deps.storage.put(key, new Response("x").body!, "text/plain", 1);
  for (let i = 0; i < 100; i++) {
    const id = idOf("a", i);
    await deps.metadata.save({
      id, filename: "f.bin", contentType: "a/b", size: 1, createdAt: NOW - HOUR, expiresAt: NOW - 1, status: "ready",
    }, 0);
    await write(`assets/${id}/f.bin`);
    await deps.pendingCleanup.add(`assets/${idOf("b", i)}/`);
    await write(`assets/${idOf("b", i)}/x`);
  }
  for (let i = 0; i < 80; i++) {
    await deps.compat.createUpload({
      id: String(i).padStart(32, "0") as UploadId, protocol: "gcs", bucket: "media" as BucketName, key: "k" as ObjectKey, credentialId: "c" as CredentialId,
      expiresAt: NOW - 1, revision: 0, meta: { contentType: "a/b", contentEncoding: null, userMeta: {}, ifGenerationMatch: null, access: null },
      phase: {
        state: "committing", size: 1, hashState: null, parts: [], owner: null, overwritingAssetId: "0011223344556677",
        owners: Array.from({ length: 20 }, (_, n) => ({ assetId: idOf("c", i * 100 + n), versionId: idOf("d", i * 100 + n) })),
      },
    }, NOW);
  }
  for (let i = 0; i < JOBS; i++) {
    if (assets) {
      await deps.metadata.save({
        id: idOf("e", i), filename: "f.zip", contentType: "application/zip", size: 1, createdAt: NOW, expiresAt: 0, status: "extracting", archiveFormat: "zip",
      }, 0);
      await write(`assets/${idOf("e", i)}/f.zip`);
    }
    await deps.jobs.save({ id: idOf("e", i), assetId: idOf("e", i), type: "archive-extraction", createdAt: NOW - 25 * HOUR, updatedAt: NOW - 25 * HOUR, ...job });
  }
}

function countCalls(): () => number {
  const { storage, extractionQueue } = runtime.deps;
  const spies = [
    vi.spyOn(NodeSqlClient.prototype, "execute"), vi.spyOn(NodeSqlClient.prototype, "batch"),
    ...(["put", "get", "head", "list", "delete", "deleteMany"] as const).map((name) => vi.spyOn(storage, name as "put")),
    vi.spyOn(extractionQueue!, "send").mockResolvedValue(),
  ];
  return () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
}

test.each([
  ["out of retries", { status: "running", retryCount: 6, assets: true }],
  ["whose asset is gone", { status: "pending", retryCount: 0, assets: false }],
] as const)("a run stays under the limit with jobs %s, and the next ones settle every job", async (_, job) => {
  await backlog(job);
  const calls = countCalls();
  for (let run = 0; run < 4; run++) {
    const before = calls();
    await handleScheduled(runtime.deps);
    expect(calls() - before).toBeLessThan(LIMIT);
    vi.setSystemTime(Date.now() + 600_000);
  }
  for (let i = 0; i < JOBS; i++) expect((await runtime.deps.jobs.find(idOf("e", i)))?.status).toBe("failed");
});
