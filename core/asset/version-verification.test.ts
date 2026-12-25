// The verification of a version's declared hash: its job, its messages, and
// what an older release that does not know such jobs does to them.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fixture } from "../../adapters/memory/fixture";
import { MemoryJobQueue } from "../../adapters/memory/memory-queue";
import { createSqliteClient } from "../../adapters/memory/sqlite-node";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { SqlBlobRefStore } from "../../adapters/sql/blob-refs";
import {
  SqlCleanupPendingStore, SqlJobStore, SqlMetadataStore, SqlStorageUsageStore, SqlVersionStore,
} from "../../adapters/sql/stores";
import { SqlUsageLedger } from "../../adapters/sql/usage";
import { SqlRequestLimits } from "../../adapters/sql/request-limits";
import { SqlAtomicWrites } from "../../adapters/sql/writes";
import { handleScheduled } from "../cleanup/handler";
import { handleQueue } from "../extraction/handler";
import { applyVerificationResult } from "../integrity/verification";
import type { SqlClient } from "../sql/port";
import type { Deps } from "../types";
import { newVersionVerificationJob, versionVerificationMessage } from "./version-verification";

const text = (s: string) => new TextEncoder().encode(s);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const ASSET = "aaaaaaaaaaaaaaaa";
const VERSION = "bbbbbbbbbbbbbbbb";
const SESSION = "0123456789abcdef";
const KEY = `assets/${ASSET}/v/${VERSION}/d.bin`;
const BYTES = "declared bytes";
const WRONG = "0".repeat(64);

let sql: SqlClient;
let storage: MemoryFileStorage;
let queue: MemoryJobQueue<never>;
let deps: Deps;
let app: Awaited<ReturnType<typeof fixture>>["app"];

const put = (key: string, data: string) => storage.put(key, new Blob([text(data)]).stream(), "text/plain", data.length);

beforeEach(async () => {
  sql = createSqliteClient();
  storage = new MemoryFileStorage();
  queue = new MemoryJobQueue();
  ({ app, deps } = await fixture({
    metadata: new SqlMetadataStore(sql), versions: new SqlVersionStore(sql), writes: new SqlAtomicWrites(sql), jobs: new SqlJobStore(sql),
    storage, blobRefs: new SqlBlobRefStore(sql), requestLimits: new SqlRequestLimits(sql), storageUsage: new SqlStorageUsageStore(sql), usageLedger: new SqlUsageLedger(sql), pendingCleanup: new SqlCleanupPendingStore(sql),
    extractionQueue: queue, verificationQueue: queue, anonymousUploadEnabled: true, internalApiSecret: "test-only",
  }));
  await deps.sessions.save({ id: SESSION, createdAt: 1 } as never, 3600);
  await put(`assets/${ASSET}/first.txt`, "first");
  await deps.writes.createAsset({
    asset: { id: ASSET, filename: "first.txt", contentType: "text/plain", size: 5, createdAt: 1, expiresAt: 0, sessionId: SESSION }, usageScopes: ["anonymous"],
  });
});
afterEach(() => { vi.restoreAllMocks(); });

/** A version whose declared hash is still to be confirmed, and its job, not yet sent. */
async function pendingVersion(declared = sha256(BYTES)) {
  const now = Date.now();
  await put(KEY, BYTES);
  const row = {
    id: VERSION, assetId: ASSET, version: 0, filename: "d.bin", contentType: "text/plain", size: BYTES.length,
    createdAt: now, sha256: declared, integrity: "pending" as const,
  };
  const job = newVersionVerificationJob((await deps.metadata.find(ASSET))!, row, now);
  const version = await deps.writes.createVersion({ version: row, verificationJob: job, usageScopes: ["anonymous"] });
  return { version, job };
}

function verifierFinds(hash: string) {
  const verifyIntegrity = vi.fn(async () => ({ sha256: hash }));
  deps.containers = { archiveExtractorAvailable: true, thumbnailGeneratorAvailable: false, integrityVerifierAvailable: true, verifyIntegrity } as never;
  return verifyIntegrity;
}
const drain = () => handleQueue(queue.receive(), deps);
const usage = async () => (await deps.storageUsage.get("anonymous"))?.totalSize;
const jobsOfVersion = async () => (await sql.execute("SELECT id, status FROM jobs WHERE version_id = ?1 ORDER BY created_at", [VERSION])).rows;
const later = () => vi.spyOn(Date, "now").mockReturnValue(Date.now() + deps.extractionStuckThresholdMs + 1000);
/** What a release that does not know versions have such jobs does with one: settle it against the asset. */
const settledByOlder = async (id: string) => applyVerificationResult(deps, (await deps.jobs.find(id))!, { status: "completed", sha256: sha256(BYTES) });

describe("a version's own job", () => {
  const containerReports = async (id: string, hash: string) => (await app.request(`/api/internal/jobs/${id}/status`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer test-only" },
    body: JSON.stringify({ status: "completed", sha256: hash }),
  })).json();

  test("a matching hash reported by the container verifies the version, not the asset", async () => {
    const { job } = await pendingVersion();
    expect(await containerReports(job.id, sha256(BYTES))).toMatchObject({ outcome: "verified" });
    expect(await deps.versions.find(VERSION)).toMatchObject({ integrity: "verified", sha256: sha256(BYTES) });
    const asset = await deps.metadata.find(ASSET);
    expect([asset?.integrity, asset?.sha256]).toEqual([undefined, undefined]);
  });

  test("another hash reported by the container removes the version, not the asset", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { job } = await pendingVersion();
    expect(await containerReports(job.id, WRONG)).toMatchObject({ outcome: "rejected" });
    expect(await deps.versions.find(VERSION)).toBeNull();
    expect(await deps.metadata.find(ASSET)).not.toBeNull();
  });

  test("the retry route and the cron send the job again for the version", async () => {
    const { job } = await pendingVersion();
    const retried = await app.request(`/api/v1/jobs/${job.id}/retry`, { method: "POST", headers: { "X-Session-Id": SESSION } });
    expect(retried.status).toBe(200);
    expect(queue.bodies).toEqual([expect.objectContaining({ jobId: job.id, versionId: VERSION })]);
    later();
    await handleScheduled(deps);
    expect(queue.bodies).toEqual(Array(2).fill(expect.objectContaining({ jobId: job.id, versionId: VERSION })));
  });

  test("matching bytes verify the version and leave the asset alone", async () => {
    const { version, job } = await pendingVersion();
    verifierFinds(sha256(BYTES));
    await queue.send(versionVerificationMessage(job, version) as never);
    await drain();
    expect(await deps.versions.find(VERSION)).toMatchObject({ integrity: "verified", sha256: sha256(BYTES) });
    expect((await deps.metadata.find(ASSET))?.integrity).toBeUndefined();
  });

  test("other bytes: only the version goes, with its object and its usage", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { version, job } = await pendingVersion(WRONG);
    expect(await usage()).toBe(5 + BYTES.length);
    verifierFinds(sha256(BYTES));
    await queue.send(versionVerificationMessage(job, version) as never);
    await drain();
    expect(await deps.versions.find(VERSION)).toBeNull();
    expect(await storage.head(KEY)).toBeNull();
    expect(await usage()).toBe(5);
    expect(await deps.pendingCleanup.list(10)).toEqual([]);
    expect((await deps.jobs.find(job.id))?.status).toBe("failed");
    expect(await (await app.request(`/files/${ASSET}/first.txt`)).text()).toBe("first");
  });

  test("storage failing during a rejection: the cron removes the bytes, and the job has failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { version, job } = await pendingVersion(WRONG);
    verifierFinds(sha256(BYTES));
    vi.spyOn(storage, "list").mockRejectedValueOnce(new Error("503"));
    await queue.send(versionVerificationMessage(job, version) as never);
    await drain();
    expect(await deps.versions.find(VERSION)).toBeNull();
    expect((await deps.jobs.find(job.id))?.status).toBe("failed");
    expect(await storage.head(KEY)).not.toBeNull();
    await handleScheduled(deps);
    expect(await storage.head(KEY)).toBeNull();
    expect(await deps.pendingCleanup.list(10)).toEqual([]);
  });

  test("a version deleted before its verdict: the job closes as failed", async () => {
    const { version, job } = await pendingVersion();
    await deps.writes.deleteVersion({ version, usageScopes: ["anonymous"] });
    const read = verifierFinds(sha256(BYTES));
    await queue.send(versionVerificationMessage(job, version) as never);
    await drain();
    expect(read).not.toHaveBeenCalled();
    expect((await deps.jobs.find(job.id))?.status).toBe("failed");
  });
});

describe("a release that does not know a version's job", () => {
  const olderMessage = (jobId: string) => ({ kind: "integrity-verification", jobId, assetId: ASSET, objectKey: `assets/${ASSET}/first.txt` }) as never;

  test("closes it without a verdict: the cron opens another, which rejects the wrong bytes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { job } = await pendingVersion(WRONG);
    await settledByOlder(job.id);
    expect(await deps.versions.find(VERSION)).toMatchObject({ integrity: "pending" });
    verifierFinds(sha256(BYTES));
    await handleScheduled(deps);
    expect(queue.size).toBe(0);
    later();
    await handleScheduled(deps);
    await drain();
    expect(await deps.versions.find(VERSION)).toBeNull();
    expect(await (await app.request(`/files/${ASSET}/first.txt`)).text()).toBe("first");
  });

  test("a version with an open job gets no other, and one whose jobs all closed gets three in all", async () => {
    await pendingVersion();
    later();
    await handleScheduled(deps);
    expect(await jobsOfVersion()).toHaveLength(1);
    for (let run = 0; run < 5; run++) {
      const open = (await jobsOfVersion()).find((j) => j.status === "pending");
      if (open) await settledByOlder(open.id as string);
      await handleScheduled(deps);
    }
    expect(await jobsOfVersion()).toHaveLength(3);
  });

  test("sends it again naming the asset's object: the version's own bytes are read", async () => {
    const { job } = await pendingVersion();
    const read = verifierFinds(sha256(BYTES));
    await queue.send(olderMessage(job.id));
    await drain();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ objectKey: KEY }));
    expect(await deps.versions.find(VERSION)).toMatchObject({ integrity: "verified" });
  });

  test("such a message is tried again when its job cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { job } = await pendingVersion();
    const read = verifierFinds(sha256(BYTES));
    vi.spyOn(deps.jobs, "find").mockRejectedValueOnce(new Error("D1 timeout"));
    const message = { id: "m", body: olderMessage(job.id), attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await handleQueue([message as never], deps);
    expect(message.retry).toHaveBeenCalled();
    expect(message.ack).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});
