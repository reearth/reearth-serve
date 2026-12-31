// What a status report from the extractor may change on a job and its asset.
import { beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { createSqliteClient, DOMAIN_MIGRATIONS, NODE_MIGRATIONS, type NodeSqlClient } from "../../adapters/memory/sqlite-node";
import { handleScheduled } from "../../core/cleanup/handler";
import { createApp } from "../../core/app";
import { extractionGrant, RunGrantCodec, startOf } from "../../core/container/grant";
import type { Job, JobResponse, StoredJob } from "../../shared/api";
import { jobResponseSchema, jobListResponseSchema } from "../../shared/openapi";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

const SECRET = "test-secret";
const MINUTE = 60_000;

let runtime: NodeRuntime;
let sql: NodeSqlClient;
let app: ReturnType<typeof createApp>;
let assetId: string;
let sessionId: string;

function post(body: object, jobId = assetId, token = SECRET): Promise<Response> {
  return Promise.resolve(app.fetch(new Request(`http://localhost/api/internal/jobs/${jobId}/status`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  })));
}

async function report(body: object): Promise<void> {
  expect((await post(body)).status).toBe(200);
}

const asset = async () => (await runtime.deps.metadata.find(assetId))!;
const job = async () => (await runtime.deps.jobs.find(assetId))!;

/** Moves the uploaded asset into a project, where it has no expiry until a member sets one. */
async function inProject(expiresAt: number): Promise<void> {
  await runtime.deps.metadata.save({ ...(await asset()), projectId: "p1", expiresAt }, 0);
}

beforeEach(async () => {
  sql = createSqliteClient(":memory:", [DOMAIN_MIGRATIONS, NODE_MIGRATIONS]);
  runtime = buildNodeRuntime({ INTERNAL_API_SECRET: SECRET, ANONYMOUS_UPLOAD_ENABLED: "true" }, sql);
  app = createApp(runtime.deps);
  const res = await app.fetch(new Request("http://localhost/api/v1/assets", {
    method: "POST",
    body: "archive",
    headers: { "Content-Type": "application/zip", "Content-Length": "7", "X-Filename": "a.zip" },
  }));
  expect(res.status).toBe(201);
  sessionId = res.headers.get("X-Session-Id")!;
  assetId = ((await res.json()) as { asset: { id: string } }).asset.id;
});

describe("the expiry of an asset", () => {
  test.each(["running", "completed"])("of a project stays where a member set it, on a %s report", async (status) => {
    const expiresAt = Date.now() + MINUTE;
    await inProject(expiresAt);
    await report({ status });
    expect((await asset()).expiresAt).toBe(expiresAt);
  });

  describe("of a demo", () => {
    const versionId = "aaaabbbbccccdddd";
    const reportOnVersion = async (status: string, stored: boolean) => {
      const { deps } = runtime;
      const expiresAt = Date.now() + MINUTE;
      await deps.metadata.update(assetId, { expiresAt });
      if (stored) {
        await deps.versions.save({
          id: versionId, assetId, version: 1, filename: "b.zip", contentType: "application/zip", size: 7,
          createdAt: Date.now(), type: "archive", archiveFormat: "zip", status: "extracting",
        });
      }
      await deps.jobs.save({ ...(await job()), id: "jobofversion0001", versionId });
      expect((await post({ status }, "jobofversion0001")).status).toBe(200);
      return (await asset()).expiresAt - expiresAt;
    };

    test.each(["running", "completed"])("moves on a %s report for a version of it", async (status) => {
      expect(await reportOnVersion(status, true)).toBeGreaterThan(0);
    });

    test("moves on a running report whose version cannot be read", async () => {
      vi.spyOn(runtime.deps.versions, "find").mockRejectedValueOnce(new Error("database unavailable"));
      expect(await reportOnVersion("running", true)).toBeGreaterThan(0);
    });

    test.each(["running", "completed", "failed"])("stays on a %s report for a version that was deleted", async (status) => {
      expect(await reportOnVersion(status, false)).toBe(0);
    });
  });

  test.each(["running", "completed", "failed"])("of a project stays when a member sets it during a %s report", async (status) => {
    await inProject(0);
    const expiresAt = Date.now() + MINUTE;
    const { metadata } = runtime.deps;
    const find = metadata.find.bind(metadata);
    metadata.find = async (id) => {
      const found = await find(id);
      metadata.find = find;
      await metadata.update(assetId, { expiresAt });
      return found;
    };
    await report({ status });
    expect((await asset()).expiresAt).toBe(expiresAt);
  });

  test.each(["running", "completed"])("of a demo asset moves on with a %s report", async (status) => {
    await runtime.deps.metadata.update(assetId, { expiresAt: Date.now() + MINUTE });
    await report({ status });
    expect((await asset()).expiresAt).toBeGreaterThan(Date.now() + 30 * MINUTE);
  });
});

describe("a completed job", () => {
  test.each(["running", "failed"])("refuses a late %s report", async (status) => {
    await report({ status: "completed", fileCount: 3, extractedSize: 9 });
    const before = [await job(), await asset()];
    expect((await post({ status, error: "late", fileCount: 1 })).status).toBe(409);
    expect([await job(), await asset()]).toEqual(before);
  });

  test("stays as it is when it is reported completed again", async () => {
    await report({ status: "completed", fileCount: 3, extractedSize: 9 });
    const before = [await job(), await asset()];
    vi.useFakeTimers({ now: Date.now() + MINUTE, toFake: ["Date"] });
    try {
      await report({ status: "completed", fileCount: 1, extractedSize: 1, error: "late" });
    } finally {
      vi.useRealTimers();
    }
    expect([await job(), await asset()]).toEqual(before);
  });

  test("is answered with an error when the files left by a deleted asset cannot be queued for cleanup, and the next report queues them", async () => {
    const { metadata, pendingCleanup } = runtime.deps;
    await metadata.delete(assetId);
    vi.spyOn(pendingCleanup, "add").mockRejectedValueOnce(new Error("database unavailable"));
    expect((await post({ status: "completed" })).status).toBe(500);
    await report({ status: "completed" });
    expect((await pendingCleanup.list(10)).map((p) => p.prefix)).toEqual([`assets/${assetId}/`]);
  });

  test.each([
    ["the asset cannot be read", "metadata", "find"],
    ["the version cannot be read", "versions", "find"],
    ["the rows cannot be written", "writes", "saveJob"],
  ] as const)("is saved whole or not at all when %s", async (_, store, method) => {
    const { deps } = runtime;
    const versionId = "aaaabbbbccccdddd";
    await deps.versions.save({
      id: versionId, assetId, version: 1, filename: "b.zip", contentType: "application/zip", size: 7,
      createdAt: Date.now(), type: "archive", archiveFormat: "zip", status: "extracting",
    });
    await deps.jobs.save({ ...(await job()), id: "jobofversion0001", versionId });
    const rules = "/a /b 301";
    await deps.storage.put(`assets/${assetId}/v/${versionId}/files/_redirects`, new Response(rules).body!, "text/plain", rules.length);
    vi.spyOn(deps[store] as unknown as Record<string, () => Promise<unknown>>, method).mockRejectedValueOnce(new Error("database unavailable"));

    expect((await post({ status: "completed", fileCount: 1 }, "jobofversion0001")).status).toBe(500);
    expect((await deps.jobs.find("jobofversion0001"))!.status).not.toBe("completed");
    expect((await post({ status: "completed", fileCount: 1 }, "jobofversion0001")).status).toBe(200);
    expect(await deps.versions.find(versionId)).toMatchObject({ status: "ready", fileCount: 1, hosting: { redirects: [expect.anything()] } });
    expect((await deps.jobs.find("jobofversion0001"))!.status).toBe("completed");
  });

  test("still queues the cleanup of a deleted asset when that asset could not be read at first", async () => {
    const { metadata, pendingCleanup } = runtime.deps;
    await metadata.delete(assetId);
    vi.spyOn(metadata, "find").mockRejectedValueOnce(new Error("database unavailable"));
    expect((await post({ status: "completed" })).status).toBe(500);
    await report({ status: "completed" });
    expect((await pendingCleanup.list(10)).map((p) => p.prefix)).toEqual([`assets/${assetId}/`]);
  });
});

describe("a client that reads the job", () => {
  const read = async (path: string) => {
    const res = await app.fetch(new Request(`http://localhost/api/v1/jobs${path}`, { headers: { "X-Session-Id": sessionId } }));
    expect(res.status).toBe(200);
    return res.json();
  };
  const seen = async () => {
    const { job: one } = jobResponseSchema.parse(await read(`/${assetId}`));
    expect(jobListResponseSchema.parse(await read("")).jobs).toEqual([one]);
    return one;
  };

  test("a stored job requires conversion before use as a response", () => {
    expectTypeOf<StoredJob>().not.toExtend<JobResponse>();
    expectTypeOf<Extract<keyof Job, "sessionId" | "retryFileCount" | "retryExtractedSize">>().toBeNever();
  });

  test.each(["show", "list"])("%s keeps unknown job values and omits private fields", async (route) => {
    const original = await job();
    await runtime.deps.jobs.save({ ...original, id: "other" });
    const meta = { error: "Max retries (5) exceeded", failureClass: "future-class", privateField: "private", lastRun: { startedAt: 5, endedAt: null, extra: 1 } };
    await sql.execute("UPDATE jobs SET type = 'future-job', status = 'failed', meta = ?1 WHERE id = ?2", [JSON.stringify(meta), assetId]);
    const expected = {
      id: assetId, assetId, type: "future-job", status: "failed", error: "Job failed", failureClass: "future-class",
      createdAt: original.createdAt, updatedAt: original.updatedAt, retryCount: 0, willRetry: false, lastRun: { startedAt: 5000 },
    };
    if (route === "show") expect(await read(`/${assetId}`)).toEqual({ job: expected });
    else expect(await read("")).toEqual({ jobs: expect.arrayContaining([expected, expect.objectContaining({ id: "other" })]) });
  });

  test.each(["failed", "completed"])("retry leaves an unsupported %s job, its start allowance and the queue unchanged", async (status) => {
    await sql.execute("UPDATE jobs SET type = 'future-job', status = ?1, retry_count = 3 WHERE id = ?2", [status, assetId]);
    const path = `/api/v1/jobs/${assetId}/retry`;
    expect((await app.request(path, { method: "POST" })).status).toBe(404);
    const before = await job();
    const messages = await runtime.extractionQueue.depth();
    const res = await app.request(path, { method: "POST", headers: { "X-Session-Id": sessionId } });
    expect.soft(res.status).toBe(409);
    expect.soft(await res.json()).toMatchObject({ code: "nothing_to_run", detail: "This server does not run jobs of this type." });
    expect.soft(await job()).toEqual(before);
    expect.soft(await runtime.extractionQueue.depth()).toBe(messages);
    expect((await sql.execute("SELECT count FROM request_limits WHERE key = ?1", [`job-start:${assetId}`])).rows).toEqual([]);
  });

  test.each(["show", "list"])("%s omits a non-text error without losing the job", async (route) => {
    await runtime.deps.jobs.save({ ...(await job()), id: "other" });
    await sql.execute("UPDATE jobs SET status = 'failed', meta = ?1 WHERE id = ?2", [JSON.stringify({ error: { message: "old" } }), assetId]);
    const jobs = route === "show"
      ? [jobResponseSchema.parse(await read(`/${assetId}`)).job]
      : jobListResponseSchema.parse(await read("")).jobs;
    if (route === "list") expect(jobs).toContainEqual(expect.objectContaining({ id: "other" }));
    expect(jobs).toContainEqual(expect.objectContaining({ id: assetId, status: "failed" }));
    for (const item of jobs) expect(item).not.toHaveProperty("error");
  });

  test("show, list, retry and extract omit session and retry markers", async () => {
    const privateFields = { sessionId, retryFileCount: 1, retryExtractedSize: 2 };
    await runtime.deps.jobs.save({ ...(await job()), ...privateFields, status: "failed" });
    const start = async (path: string) => {
      const res = await app.request(path, { method: "POST", headers: { "X-Session-Id": sessionId } });
      expect(res.status).toBe(200);
      return res.json();
    };
    const check = (answer: unknown, path: string) => {
      expect(answer).toHaveProperty(`${path}.id`, assetId);
      for (const key of Object.keys(privateFields)) expect(answer).not.toHaveProperty(`${path}.${key}`);
    };
    check(await read(`/${assetId}`), "job");
    check(await read(""), "jobs.0");
    check(await start(`/api/v1/jobs/${assetId}/retry`), "job");
    check(await start(`/api/v1/assets/${assetId}/extract`), "job");
    expect(await job()).toMatchObject(privateFields);
  });

  const signedRun = async () => {
    const grant = extractionGrant({ jobId: assetId, assetId, archiveKey: "archive", archiveFilename: "a.zip", archiveFormat: "zip" }, Date.now());
    return { token: await new RunGrantCodec(SECRET).bearer(grant), startedAt: startOf(grant) * 1000 };
  };

  test("a silent extraction can complete after cleanup stops retrying", async () => {
    const { token } = await signedRun();
    expect((await post({ status: "running" }, assetId, token)).status).toBe(200);
    await runtime.deps.jobs.save({ ...(await job()), updatedAt: 1, retryCount: 5 });
    await handleScheduled(runtime.deps);
    expect(await seen()).toMatchObject({ status: "failed", retryCount: 6 });
    expect((await post({ status: "completed", fileCount: 1 }, assetId, token)).status).toBe(200);
    expect(await seen()).toMatchObject({ status: "completed", retryCount: 6 });
  });

  test("sees the signed start in milliseconds and only the current result after retry", async () => {
    const { token, startedAt } = await signedRun();
    const error = "read http://store.internal/objects/key failed\n---LOG---\nstack";
    expect((await post({ status: "failed", error }, assetId, token)).status).toBe(200);
    const stored = await job();
    expect(stored.lastRun?.startedAt).toBe(startedAt / 1000);
    expect(stored.error).toBe(error);
    const failed = await seen();
    expect(failed).toMatchObject({
      status: "failed", failureClass: "missing-feature", error: "Archive extraction failed",
      completedAt: stored.completedAt, lastRun: { startedAt, endedAt: stored.lastRun?.endedAt },
    });
    expect(failed).not.toHaveProperty("projectId");
    expect(failed).not.toHaveProperty("versionId");

    const headers = { "X-Session-Id": sessionId };
    const retry = await app.request(`/api/v1/jobs/${assetId}/retry`, { method: "POST", headers });
    expect(retry.status).toBe(200);
    const pending = await seen();
    expect(await retry.json()).toEqual({ job: pending });
    expect(pending).toMatchObject({ status: "pending", retryCount: 0, restarts: 0 });
    expect((await job()).lastRun).toEqual(stored.lastRun);
    expect((await post({ status: "completed" }, assetId, token)).status).toBe(409);

    await report({ status: "running", fileCount: 0 });
    const running = await seen();
    expect(running).toMatchObject({ status: "running", fileCount: 0 });
    for (const open of [pending, running]) {
      expect(open.lastRun).toEqual({ startedAt });
      for (const key of ["error", "failureClass", "completedAt"]) expect(open).not.toHaveProperty(key);
    }
    const extract = await app.request(`/api/v1/assets/${assetId}/extract`, { method: "POST", headers });
    expect(await extract.json()).toEqual({ job: running });
  });

  const nextRun = "unless the job is out of retries, the next run starts by itself and continues from the last checkpoint";
  const refused = "Stopped for now because the storage refused files";
  const sevenZipLimit = "phase A (list entries): failed to read 7z header: archive exceeds extraction limits: ";
  const reasons = [
    [`phase B (extract): the storage refuses uploads: 20 in a row; ${nextRun}; stopped on: upload: 503`, refused],
    [`phase B (extract): the storage refuses uploads: 1 at the end of this run; ${nextRun}; the first: upload: 503`, refused],
    [sevenZipLimit + "7z header of 268435457 bytes, more than 268435456", "Archive exceeds a limit for 7z"],
    [sevenZipLimit + "a 7z folder has 9 coders, more than 8", "Archive exceeds a limit for 7z"],
    [sevenZipLimit + "a file name is longer than 32767 characters", "Archive exceeds a limit for 7z"],
    [sevenZipLimit + "more than 2000008 coders in one 7z (MAX_ARCHIVE_ENTRIES)", "Archive exceeds MAX_ARCHIVE_ENTRIES"],
    [sevenZipLimit + "7z filters read more than 1048576 bytes (MAX_EXTRACTED_BYTES)", "Archive exceeds MAX_EXTRACTED_BYTES"],
    ["phase B (extract): archive exceeds extraction limits: entry 2 declares more than 9223372036854775807 bytes (MAX_EXTRACTED_BYTES)", "Archive exceeds MAX_EXTRACTED_BYTES"],
    ["phase B (extract): failed to read tar header at index 4: archive exceeds extraction limits: tar stream decompresses to more than 1048576 bytes (MAX_COMPRESSION_RATIO)", "Archive exceeds MAX_COMPRESSION_RATIO"],
    ["phase B (extract): failed to read tar header at index 0: archive is not supported: xz filter 0x7", "Archive is not supported"],
    ["phase A (list entries): archive exceeds extraction limits: more than 10 entries (MAX_DECODER_MEMORY_BYTES)", "Archive extraction failed"],
    ["phase A (list entries): archive exceeds extraction limits: more than 10 entries (MAX_ARCHIVE_ENTRIES) in a path", "Archive extraction failed"],
    ["phase A (list entries): failed to write entry list: no file could be extracted", "Archive extraction failed"],
    ["phase C (finalize): failed to finalize manifest: archive is not supported", "Archive extraction failed"],
    ["read error: " + sevenZipLimit + "7z header of 268435457 bytes, more than 268435456", "Archive extraction failed"],
    ["phase A (list entries): failed to write entry list: archive exceeds extraction limits: more than 10 entries (MAX_ARCHIVE_ENTRIES)", "Archive extraction failed"],
    ["phase B (extract): failed to stream entry list: (MAX_EXTRACTED_BYTES)", "Archive extraction failed"],
    ["phase B (extract): failed to stream entry list: phase C (finalize): no file could be extracted; the first of 5: a.txt", "Archive extraction failed"],
    ["phase A (list entries): failed to write entry list: phase B (extract): the storage refuses uploads: 20 in a row", "Archive extraction failed"],
    ["phase A (list entries): failed to write entry list: phase B (extract): retry limit reached: 10000 retries used", "Archive extraction failed"],
    ["phase A (list entries): failed to write entry list: " + sevenZipLimit + "7z header of 268435457 bytes, more than 268435456", "Archive extraction failed"],
    ["failed to read zip central directory: zip: not a valid zip file", "Archive extraction failed"],
    ["Max retries (5) exceeded; last reported error: stack", "Max retries (5) exceeded"],
    ["Stopped after 100 restarts; last reported error: path", "Stopped after 100 restarts"],
    ["phase A (list entries): archive exceeds extraction limits: more than 10 entries (MAX_ARCHIVE_ENTRIES)\n---LOG---\nlog", "Archive exceeds MAX_ARCHIVE_ENTRIES"],
    ["phase A (list entries): failed to list entries: archive exceeds extraction limits: entries expand to more than 4096 bytes, the cap for a 512-byte archive (MAX_EXTRACTED_BYTES)", "Archive exceeds MAX_EXTRACTED_BYTES"],
    ["phase A (list entries): failed to list entries: archive exceeds extraction limits: entries expand to more than 1073741824 bytes, the cap for a 512-byte archive (MAX_COMPRESSION_RATIO)", "Archive exceeds MAX_COMPRESSION_RATIO"],
    ["phase A (list entries): failed to list entries: failed to read tar header at index 0: archive exceeds extraction limits: the archive needs more than 67108864 bytes of decoder memory (MAX_DECODER_MEMORY_BYTES)", "Archive exceeds MAX_DECODER_MEMORY_BYTES"],
    ["phase C (finalize): no file could be extracted; the first of 5: a.txt: upload: 503", "No file could be extracted"],
    ["phase A (list entries): failed to read 7z header: archive is not supported: 7z PPMd", "Archive is not supported"],
    ["phase A (list entries): failed to read 7z header: archive is not supported: 7z encryption\n---LOG---\nlog", "Archive is encrypted"],
    ["phase A (list entries): failed to read 7z header: 7z archive is cut short, or is one volume of several", "Archive is incomplete or split across volumes"],
    ["phase A (list entries): failed to read 7z header: start header checksum mismatch", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to read 7z header: header checksum mismatch", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to read 7z header: decoded header checksum mismatch", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to read 7z header: invalid 7z header: unexpected end", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to read 7z header: not a 7z archive", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to read zip central directory: zip: not a valid zip file", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to list entries: failed to create gzip reader: gzip: invalid header", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to list entries: failed to read tar header at index 0: archive/tar: invalid tar header", "Archive is damaged or invalid"],
    ...["phase A (list entries): failed to list entries", "phase B (extract)"].flatMap((phase) => {
      const header = `${phase}: failed to read tar header at index 0: `;
      return [
        [header + "bzip2 data invalid: invalid compression level", "Archive is damaged or invalid"],
        [header + "gzip: invalid header", "Archive is damaged or invalid"],
        [header + "frame size exceeded", "Archive is damaged or invalid"],
        [header + "frame size does not match size on stream", "Archive is damaged or invalid"],
        [header + "archive/tar: header field too long", "Archive extraction failed"],
      ] as const;
    }),
    ["phase B (extract): failed to read tar header at index 10: gzip: invalid checksum", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to list entries: failed to read tar header at index 0: bzip2 data invalid: bad magic value", "Archive is damaged or invalid"],
    ["phase B (extract): failed to read tar header at index 2: bzip2 data invalid: file checksum mismatch", "Archive is damaged or invalid"],
    ["phase B (extract): failed to read tar header at index 2: bzip2 data invalid: block checksum mismatch", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to list entries: failed to read tar header at index 0: bzip2 data invalid: deprecated randomized files", "Archive extraction failed"],
    ["phase A (list entries): failed to list entries: failed to read tar header at index 0: flate: corrupt input before offset 12", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to list entries: failed to read tar header at index 0: xz: no stream header", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to list entries: failed to read tar header at index 0: invalid input: magic number mismatch", "Archive is damaged or invalid"],
    ["phase B (extract): failed to read tar header at index 3: CRC check failed", "Archive is damaged or invalid"],
    ["phase A (list entries): failed to list entries: failed to read tar header at index 0: unexpected EOF", "Archive extraction failed"],
    ["phase A (list entries): failed to list entries: failed to create gzip reader: EOF", "Archive extraction failed"],
    ["phase A (list entries): failed to read zip central directory: unexpected EOF", "Archive extraction failed"],
    ["phase A (list entries): failed to get archive size: zip: not a valid zip file", "Archive extraction failed"],
    ["upload rejected: SHA-256 mismatch", "SHA-256 mismatch"],
    ["asset no longer exists", "Archive extraction failed"],
    ["version no longer exists", "Archive extraction failed"],
    ["the stored object is missing; no hash recorded", "Archive extraction failed"],
    ["upload rejected: SHA-256 mismatch\n---LOG---\nlog", "Archive extraction failed"],
    ["nothing left to run: the asset or version is gone, or already settled", "Nothing left to run"],
    ["read failed\n---LOG---\narchive is not supported", "Archive extraction failed"],
  ] as const;

  test("an entry name cannot change why an extraction stopped", async () => {
    const stop = `phase B (extract): retry limit reached: 10000 retries used; ${nextRun}; stopped on: `;
    const names = ["a.txt", "no file could be extracted", "archive is not supported", "(MAX_COMPRESSION_RATIO)", ...reasons.map(([text]) => text)];
    for (const name of names) {
      const error = `${stop}extract: failed to open zip entry ${JSON.stringify(name)}: zip: unsupported compression algorithm`;
      await runtime.deps.jobs.save({ ...(await job()), status: "failed", error });
      expect((await seen()).error, name).toBe("Stopped for now after repeated errors");
      const local = `phase B (extract): failed to read the local header of zip entry ${JSON.stringify(name)}: s3 503`;
      await runtime.deps.jobs.save({ ...(await job()), status: "failed", error: local });
      expect((await seen()).error, name).toBe("Archive extraction failed");
    }
  });

  test.each(["\r", "\u2028", "\u2029"])("only the first line determines the reason (%#)", async (separator) => {
    const first = "phase A (list entries): failed to read zip central directory: zip: not a valid zip file";
    const error = first + separator + "phase B (extract): the storage refuses uploads: 20 in a row";
    await runtime.deps.jobs.save({ ...(await job()), status: "failed", error });
    expect((await seen()).error).toBe("Archive is damaged or invalid");
  });

  test.each(reasons)("sees one reason for an extraction failure (%#)", async (error, reason) => {
    await runtime.deps.jobs.save({ ...(await job()), status: "failed", error });
    const message = (await seen()).error;
    expect(message).toBe(reason);
    expect(message?.length).toBeLessThanOrEqual(80);
  });

  const mismatch = `SHA-256 mismatch: declared ${"a".repeat(64)}, stored bytes hash to ${"b".repeat(64)}`;
  test.each([
    ["archive-extraction", mismatch, "Archive extraction failed"],
    ["integrity-backfill", mismatch, "Integrity backfill failed"],
    ["integrity-verification", "SHA-256 mismatch: read failed", "Integrity verification failed"],
    ["integrity-verification", "the stored object is missing; no hash recorded", "Integrity verification failed"],
    ["integrity-verification", `Max retries (5) exceeded; last reported error: ${mismatch}`, "Max retries (5) exceeded"],
  ] as const)("%s reports only its own failure reasons (%#)", async (type, error, expected) => {
    await runtime.deps.jobs.save({ ...(await job()), type, status: "failed", error });
    expect((await seen()).error).toBe(expected);
  });

  test.each(["integrity-verification", "integrity-backfill"] as const)("%s never reports an extraction result", async (type) => {
    const failure = type === "integrity-verification" ? "Integrity verification failed" : "Integrity backfill failed";
    for (const [error, expected] of [
      ["asset no longer exists", "Asset no longer exists"],
      ["version no longer exists", "Version no longer exists"],
      ["upload rejected: SHA-256 mismatch", failure],
      ["nothing left to run: the asset or version is gone, or already settled", "Nothing left to run"],
      ["Max retries (5) exceeded", "Max retries (5) exceeded"],
      ["Stopped after 100 restarts", "Stopped after 100 restarts"],
    ]) {
      await runtime.deps.jobs.save({ ...(await job()), type, status: "failed", error });
      expect((await seen()).error).toBe(expected);
    }
    await runtime.deps.jobs.save({ ...(await job()), type, status: "failed", error: "phase B (extract): retry limit reached: 10000 retries used" });
    expect((await seen()).error).toBe(failure);
    await runtime.deps.jobs.save({ ...(await job()), status: "completed", error: "2 of 4 entries failed to extract; first: a.txt" });
    expect(await seen()).not.toHaveProperty("error");
  });

  test("omits the reason when a failed run gave none", async () => {
    await report({ status: "failed" });
    expect(await seen()).not.toHaveProperty("error");
  });

  test("keeps the count from an older partial extraction and omits stale errors on success", async () => {
    await runtime.deps.jobs.save({ ...(await job()), status: "completed", error: "2 of 5 entries failed to extract; first: file" });
    expect((await seen()).error).toBe("2 of 5 entries failed to extract");
    const largest = "9".repeat(19);
    await runtime.deps.jobs.save({ ...(await job()), error: `${largest} of ${largest} entries failed to extract; first: file` });
    expect((await seen()).error).toBe(`${largest} of ${largest} entries failed to extract`);
    await runtime.deps.jobs.save({ ...(await job()), error: "1 of " + "9".repeat(4000) + " entries failed to extract" });
    expect(await seen()).not.toHaveProperty("error");
    await runtime.deps.jobs.save({ ...(await job()), error: "9".repeat(4000) + " of 9 entries failed to extract" });
    expect(await seen()).not.toHaveProperty("error");
    await runtime.deps.jobs.save({ ...(await job()), error: "old timeout" });
    expect(await seen()).not.toHaveProperty("error");
  });

  test("keeps job progress and both end times when a signed run completes", async () => {
    const { token, startedAt } = await signedRun();
    await runtime.deps.jobs.save({ ...(await job()), fileCount: 1, extractedSize: 2, versionId: "" });
    expect((await post({ status: "running" }, assetId, token)).status).toBe(200);
    expect((await seen()).lastRun).toEqual({ startedAt });
    expect((await post({ status: "completed" }, assetId, token)).status).toBe(200);
    const stored = await job();
    const completed = await seen();
    expect(completed).toMatchObject({
      fileCount: 1, extractedSize: 2, startedAt: stored.startedAt, completedAt: stored.completedAt,
      lastRun: { startedAt, endedAt: stored.lastRun?.endedAt },
    });
    expect(completed).not.toHaveProperty("versionId");
  });

  test("sees how many files a completed extraction could not store", async () => {
    await report({ status: "completed", totalFiles: 5, fileCount: 3, failedFiles: 2, error: "2 of 5 entries failed to extract; first: a.txt: upload: 503" });
    expect(await seen()).toMatchObject({ status: "completed", failedFiles: 2, error: "2 of 5 entries failed to extract" });
  });

  test("sees no failed files when all were stored", async () => {
    await report({ status: "completed", totalFiles: 5, fileCount: 5 });
    expect(await seen()).not.toHaveProperty("failedFiles");
    expect(await seen()).not.toHaveProperty("failureClass");
  });

  test("sees the number of the last report when a run is repeated", async () => {
    await report({ status: "completed", totalFiles: 5, fileCount: 3, failedFiles: 2, error: "2 of 5 entries failed to extract; first: a.txt: upload: 503" });
    await runtime.deps.jobs.save({ ...(await job()), status: "pending" });
    await report({ status: "completed", totalFiles: 5, fileCount: 5 });
    expect(await seen()).not.toHaveProperty("failedFiles");
  });

  test("sees a failed job when no file was stored, and the next run can still complete it", async () => {
    await report({ status: "running", totalFiles: 5 });
    await report({ status: "failed", error: "phase C (finalize): no file could be extracted; the first of 5: a.txt: upload: 503" });
    expect(await seen()).toMatchObject({ status: "failed", error: "No file could be extracted" });
    await report({ status: "completed", totalFiles: 5, fileCount: 5 });
    expect(await seen()).toMatchObject({ status: "completed", fileCount: 5 });
    expect(await seen()).not.toHaveProperty("error");
  });
});
