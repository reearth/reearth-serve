/**
 * Archives other than zip, read from their original: with each setting on and
 * off, through the real routes, on the fixtures the extractor indexed.
 */
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { crc32, gzipSync } from "node:zlib";
import { describe, expect, test, vi } from "vitest";
import { ASSET_ID, protect, VERSION_ID } from "../../adapters/memory/fixture";
import { siteFixture } from "../../adapters/memory/site-fixture";
import { WebCryptoDeliveryTokenCodec } from "../../adapters/webcrypto/delivery-token";
import { parseDeliveryTokenKeys, toUnixSeconds, type AssetPath, type UnixSeconds } from "../access/token";
import { buildingBeyondRequest, type ArchiveCache } from "../archive";
import { NO_ARCHIVE_SETTINGS, type ArchiveSettings } from "../asset/archive-settings";
import type { ArchiveFormat, ContainerMeta } from "../asset/model";
import type { AtomicWrites } from "../asset/repository";
import type { Job } from "../job/model";
import type { JobStore } from "../job/repository";
import { expectProblem } from "../errors.testing";
import { parseRedirects } from "../site/rules";

const DATA = new URL("../../scripts/fixtures/tar/data/", import.meta.url);
const bytesOf = (name: string) => new Uint8Array(readFileSync(new URL(name, DATA)));
const golden = (name: string) =>
  (JSON.parse(readFileSync(new URL(`${name}.golden.json`, DATA), "utf8")) as { entries: { path: string; size: number; crc32: string }[] }).entries;

const ROOT = `assets/${ASSET_ID}/v/${VERSION_ID}`;
const INDEX = `${ROOT}/_archive/container.v2`;
const PACK = `${ROOT}/_archive/pack.v1`;
const ARRIVAL: ArchiveSettings = { ...NO_ARCHIVE_SETTINGS, allOnArrival: true };
const MISSED: ArchiveSettings = { ...NO_ARCHIVE_SETTINGS, missedFromOriginal: true };

const CODEC = new WebCryptoDeliveryTokenCodec(parseDeliveryTokenKeys(JSON.stringify({ active: "k1", keys: { k1: btoa("a".repeat(32)) } })));

interface Fixture {
  name: string;
  format: ArchiveFormat;
  /** What the extractor wrote for it. */
  container: ContainerMeta;
}

function indexed(name: string, format: ArchiveFormat, written: "tar" | "tar.gz" | "pack"): Fixture {
  const entryCount = golden(name).length;
  const rootPrefix = name.startsWith("site") ? "site/" : "";
  const container = { index: INDEX, format: written, entryCount, rootPrefix, ...(written === "pack" && { pack: PACK }) };
  return { name, format, container };
}

const TAR = indexed("ustar.tar", "tar", "tar");
const TAR_GZ = indexed("site.tar.gz", "tar.gz", "tar.gz");
const MANY_SEGMENTS = indexed("segments.tar.gz", "tar.gz", "tar.gz");
const PACKED_TAR = indexed("sparse.tar", "tar", "pack");
const PACKED_TAR_GZ = indexed("sparse.tar.gz", "tar.gz", "pack");
const ALL = [TAR, TAR_GZ, MANY_SEGMENTS, PACKED_TAR, PACKED_TAR_GZ];

interface Arrival {
  settings?: ArchiveSettings;
  /** The index exists and its row knows it. */
  withIndex?: boolean;
  status?: "pending" | "ready" | "failed";
}

class OneJob implements JobStore {
  constructor(public job: Job) {}
  async save(job: Job): Promise<void> { this.job = { ...job }; }
  async replace(_seen: unknown, next: Job) { await this.save(next); return true; }
  async find(id: string): Promise<Job | null> { return this.job.id === id ? { ...this.job } : null; }
  async findForAsset(): Promise<Job | null> { return { ...this.job }; }
  async list(): Promise<{ items: Job[] }> { return { items: [this.job] }; }
  async listStuck(): Promise<Job[]> { return []; }
  async listPending(): Promise<Job[]> { return []; }
  async delete(): Promise<void> {}
  async deleteEnded(): Promise<void> {}
}

async function arrive({ name, format, container }: Fixture, { settings = ARRIVAL, withIndex = true, status = "pending" }: Arrival = {}, original: Uint8Array = bytesOf(name)) {
  const jobs = new OneJob({
    id: "job1", assetId: ASSET_ID, versionId: VERSION_ID, type: "archive-extraction", status: "running", createdAt: 0, updatedAt: 0,
  });
  const f = await siteFixture({ deps: { archiveSettings: settings, deliveryTokens: CODEC, jobs, internalApiSecret: "internal" } });
  const saveJob: AtomicWrites["saveJob"] = async ({ job, version }) => {
    await jobs.save(job);
    if (version) f.versions.versions.set(version.id, { ...version });
    return true;
  };
  (f.deps as { writes: AtomicWrites }).writes = { ...f.deps.writes, saveJob };
  await f.storage.deleteMany((await f.storage.list(`${ROOT}/`)).keys);
  const put = (key: string, bytes: Uint8Array, type = "application/octet-stream") =>
    f.storage.put(key, new Blob([bytes as BlobPart]).stream(), type, bytes.byteLength);
  const originalKey = `${ROOT}/${name}`;
  await put(originalKey, original);
  if (withIndex) {
    await put(INDEX, bytesOf(`${name}.index`));
    if ("pack" in container && container.pack) await put(PACK, bytesOf(`${name}.pack`));
  }
  const { container: _, hosting: __, ...version } = f.versions.versions.get(VERSION_ID)!;
  f.versions.versions.set(VERSION_ID, {
    ...version, filename: name, size: original.byteLength, archiveFormat: format, status,
    fileCount: status === "ready" ? 1 : undefined,
    ...(withIndex && { container }),
  });
  const get = (path: string, headers?: Record<string, string>) =>
    f.app.request(`/files/${ASSET_ID}/${path.split("/").map(encodeURIComponent).join("/")}`, { headers });
  const requestList = () => f.app.request(`/api/v1/assets/${ASSET_ID}/files`, { headers: f.auth });
  const list = async () => {
    const res = await requestList();
    expect(res.status).toBe(200);
    return (await res.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { path: string; size: number; hash: string });
  };
  const report = (body: Record<string, unknown>) => f.app.request("/api/internal/jobs/job1/status", {
    method: "POST",
    headers: { Authorization: "Bearer internal", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const row = () => f.versions.versions.get(VERSION_ID)!;
  return { ...f, jobs, put, get, list, requestList, report, row, archiveKeys: [originalKey, INDEX, PACK] };
}

const listed = (name: string) => golden(name).map((e) => ({ path: e.path, size: e.size, hash: `crc32:${e.crc32}` }));

async function expectEveryEntry(f: Awaited<ReturnType<typeof arrive>>, name: string) {
  for (const entry of golden(name)) {
    const res = await f.get(entry.path);
    expect(res.status, entry.path).toBe(200);
    const body = new Uint8Array(await res.arrayBuffer());
    expect(body.byteLength, entry.path).toBe(entry.size);
    expect(crc32(body).toString(16).padStart(8, "0"), entry.path).toBe(entry.crc32);
  }
}

describe("before extraction", () => {
  test.each(["asset", "version"])("a failed %s waits for its queued extraction retry", async kind => {
    const f = await arrive(TAR, { settings: NO_ARCHIVE_SETTINGS, status: "failed" });
    const asset = f.metadata.assets.get(ASSET_ID)!;
    if (kind === "asset") f.versions.versions.delete(VERSION_ID);
    const row = kind === "asset" ? asset : f.row();
    const id = kind === "asset" ? ASSET_ID : "job1";
    Object.assign(row, { archiveFormat: "tar", jobId: id, status: "failed", fileCount: undefined, createdAt: Date.UTC(2026, 11, 1) });
    Object.assign(f.jobs.job, { id, versionId: kind === "asset" ? undefined : VERSION_ID, projectId: asset.projectId, status: "failed" });
    await expectProblem(await f.requestList(), 409, "files_not_readable");
    const retry = await f.app.request(`/api/v1/jobs/${id}/retry`, { method: "POST", headers: f.auth });
    expect(retry.status).toBe(200);
    expect(f.jobs.job.status).toBe("pending");
    expect(row.status).toBe("failed");
    await expectProblem(await f.requestList(), 409, "files_not_ready");
    f.jobs.job.status = "running";
    await expectProblem(await f.requestList(), 409, "files_not_ready");
    const find = vi.spyOn(f.jobs, "find");
    row.status = "extracting";
    await expectProblem(await f.requestList(), 409, "files_not_ready");
    row.status = "failed";
    await f.put(kind === "asset" ? `assets/${ASSET_ID}/_archive/_manifest.jsonl` : `${ROOT}/_archive/_manifest.jsonl`, new Uint8Array());
    expect(await f.list()).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  test("a failed legacy extraction with files waits while a retry is open", async () => {
    const f = await arrive(TAR, { settings: NO_ARCHIVE_SETTINGS, status: "failed" });
    Object.assign(f.row(), { createdAt: Date.UTC(2026, 10, 7), jobId: f.jobs.job.id });
    await f.put(`${ROOT}/files/retried.txt`, new Uint8Array(1));
    await f.put(`assets/${ASSET_ID}/_archive/_manifest.jsonl`, new Uint8Array());
    await expectProblem(await f.requestList(), 409, "files_not_ready");
    f.jobs.job.status = "failed";
    await expectProblem(await f.requestList(), 409, "files_not_readable");
  });

  test("a file served while its archive is still being extracted is not kept for good", async () => {
    const f = await arrive(TAR, { settings: NO_ARCHIVE_SETTINGS, withIndex: false });
    f.versions.versions.set(VERSION_ID, { ...f.row(), status: "extracting", createdAt: Date.UTC(2026, 11, 1) });
    await f.put(`${ROOT}/files/early.txt`, new TextEncoder().encode("x"), "text/plain");
    const cacheOf = async (path: string) => (await f.app.request(`/files/${VERSION_ID}/${path}`)).headers.get("Cache-Control");
    expect(await cacheOf("early.txt")).toBe("public, max-age=0, must-revalidate");
    expect(await cacheOf(TAR.name)).toContain("immutable");
    // As an upload with `skipExtraction` leaves it: extraction can still be asked for.
    f.versions.versions.set(VERSION_ID, { ...f.row(), status: "ready" });
    expect(await cacheOf("early.txt")).toBe("public, max-age=0, must-revalidate");
    f.versions.versions.set(VERSION_ID, { ...f.row(), status: "ready", fileCount: 1 });
    expect(await cacheOf("early.txt")).toContain("immutable");
  });

  test.each(ALL)("$name is listed and served from its index", async (fixture) => {
    const f = await arrive(fixture);
    expect(await f.list()).toEqual(listed(fixture.name).map((e) => expect.objectContaining(e)));
    await expectEveryEntry(f, fixture.name);
  });

  test.each([TAR, TAR_GZ])("$name is listed and served without an index, by a scan", async (fixture) => {
    const f = await arrive(fixture, { withIndex: false });
    expect(await f.list()).toEqual(listed(fixture.name).map((e) => expect.objectContaining(e)));
    await expectEveryEntry(f, fixture.name);
  });

  test("an archive that only its pack can answer for waits for the pack", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await arrive(PACKED_TAR, { withIndex: false });
    await expectProblem(await f.requestList(), 409, "files_not_ready");
    expect((await f.get("before.txt")).status).toBe(404);
    warn.mockRestore();
  });

  test.each([
    ["a tar that waits for its index answers with", "sparse.tar", "tar", 200],
    ["a damaged zip does not answer with", "damaged.zip", "zip", 404],
  ] as const)("%s what is extracted so far", async (_, name, format, status) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await arrive({ ...PACKED_TAR, name, format }, { withIndex: false }, bytesOf(PACKED_TAR.name));
    await f.put(`${ROOT}/files/docs/index.html`, new TextEncoder().encode("extracted"), "text/html");
    expect((await f.get("docs/index.html")).status).toBe(status);
    warn.mockRestore();
  });

  test.each(ALL)("$name waits for its extraction while the setting is off, index or not", async (fixture) => {
    const f = await arrive(fixture, { settings: { ...MISSED, moreFormats: true } });
    const get = vi.spyOn(f.storage, "get");
    await expectProblem(await f.requestList(), 409, "files_not_ready");
    expect((await f.get(golden(fixture.name)[0].path)).status).toBe(404);
    expect(get.mock.calls.filter(([key]) => f.archiveKeys.includes(key))).toEqual([]);
  });

  test.each(ALL)("$name answers a Range with exactly those bytes", async (fixture) => {
    const f = await arrive(fixture);
    const entry = golden(fixture.name).reduce((a, b) => (b.size > a.size ? b : a));
    const whole = new Uint8Array(await (await f.get(entry.path)).arrayBuffer());
    const [from, to] = [1, entry.size - 2];
    const res = await f.get(entry.path, { Range: `bytes=${from}-${to}` });
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes ${from}-${to}/${entry.size}`);
    expect(Buffer.compare(new Uint8Array(await res.arrayBuffer()), whole.subarray(from, to + 1))).toBe(0);
  });

  test("the uploaded archive is still served as it is", async () => {
    const f = await arrive(TAR_GZ);
    const res = await f.get(TAR_GZ.name);
    expect(res.status).toBe(200);
    expect(Buffer.compare(new Uint8Array(await res.arrayBuffer()), bytesOf(TAR_GZ.name))).toBe(0);
  });
});

describe("after extraction", () => {
  const FIRST = golden(TAR_GZ.name)[0].path;
  const SECOND = golden(TAR_GZ.name)[1].path;

  async function extractedFirstOnly(settings: ArchiveSettings) {
    const f = await arrive(TAR_GZ, { settings, status: "ready" });
    await f.put(`${ROOT}/files/${FIRST}`, new TextEncoder().encode("extracted"), "text/plain");
    await f.put(`${ROOT}/_archive/_manifest.jsonl`, new TextEncoder().encode(`${JSON.stringify({ path: FIRST, size: 9, contentType: "text/plain", hash: "md5:00" })}\n`));
    return f;
  }

  test("a finished tar lists the original when its manifest is absent", async () => {
    const f = await arrive(TAR, { settings: MISSED, status: "ready" });
    expect(await f.list()).toEqual(listed(TAR.name).map(e => expect.objectContaining(e)));
  });

  test.each(["pending", "ready"] as const)("a %s repacked tar needs its recorded index for a complete list", async status => {
    const f = await arrive(PACKED_TAR, { settings: { ...MISSED, allOnArrival: true }, status });
    await f.put(`${ROOT}/_archive/_manifest.jsonl`, new Uint8Array());
    await f.storage.delete(INDEX);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expectProblem(await f.requestList(), 409, status === "pending" ? "files_not_ready" : "files_not_readable");
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/list-files: .*ambiguous/));
      f.row().container = undefined;
      expect(await f.list()).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test.each(["sync", "GET"])("sync --delete keeps missed files after %s reads a damaged page", { timeout: 60000 }, async first => {
    const f = await arrive(PACKED_TAR, { settings: MISSED, status: "ready" });
    const index = Buffer.from(bytesOf("sparse.tar.index"));
    index[index.indexOf("before.txt")] ^= 1;
    await f.put(INDEX, index);
    await f.put(`${ROOT}/_archive/_manifest.jsonl`, new TextEncoder().encode('{"path":"after.txt","size":1,"contentType":"text/plain"}\n'));
    await f.put(`${ROOT}/files/after.txt`, new Uint8Array(1));
    const dir = mkdtempSync(join(tmpdir(), "serve-list-"));
    const paths = golden(PACKED_TAR.name).map(e => e.path);
    for (const path of paths) writeFileSync(join(dir, path), path);
    const server = serve({ port: 0, hostname: "127.0.0.1",
      fetch: req => f.app.request(new URL(req.url).pathname, { headers: f.auth }),
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const args = ["--import", "tsx", "cli/index.ts", "--endpoint", `http://127.0.0.1:${address.port}`, "--json", "file", "sync", ASSET_ID, dir, "--delete"];
      const sync = async () => {
        const result = await new Promise<{ code: unknown; stdout: string }>(done =>
          execFile(process.execPath, args, (err, stdout) => done({ code: err?.code ?? 0, stdout })));
        expect(result.code).toBe(1);
        for (const path of paths) expect(readFileSync(join(dir, path), "utf8")).toBe(path);
        return JSON.parse(result.stdout);
      };
      if (first === "GET") expect((await f.get("before.txt")).status).toBe(404);
      else expect((await sync()).error).toContain("File list interrupted");
      await f.put(INDEX, bytesOf("sparse.tar.index"));
      expect(await sync()).toMatchObject({ status: 409, code: "files_not_readable" });
      now.mockReturnValue(Date.now() + 61_000);
      expect((await f.list()).map(e => e.path)).toEqual(paths);
    } finally {
      now.mockRestore();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missed entry of a tar.gz is read from the original only while its own setting is on", async () => {
    const on = await extractedFirstOnly(MISSED);
    expect((await on.get(SECOND)).status).toBe(200);
    expect(await (await on.get(FIRST)).text()).toBe("extracted");
    expect((await on.list()).map((e) => e.path)).toEqual([FIRST, SECOND]);

    const off = await extractedFirstOnly(ARRIVAL);
    expect((await off.get(SECOND)).status).toBe(404);
    expect((await off.list()).map((e) => e.path)).toEqual([FIRST]);
  });
});

describe("an original that cannot be read", () => {
  const extracted = (path: string) => [`${ROOT}/files/${path}`, new TextEncoder().encode("extracted"), "text/plain"] as const;

  test("does not hide what the extraction has stored so far", async () => {
    const f = await arrive(PACKED_TAR, { withIndex: false });
    await f.put(...extracted("docs/index.html"));
    expect(await (await f.get("docs/index.html")).text()).toBe("extracted");
    expect((await f.get("docs")).status).toBe(301);
    expect((await f.get("elsewhere")).status).toBe(404);
  });

  test("answers before the stored copy when it can be read", async () => {
    const [{ path, size }] = golden(TAR.name);
    const f = await arrive(TAR);
    await f.put(...extracted(path));
    expect((await (await f.get(path)).arrayBuffer()).byteLength).toBe(size);
    await f.put(...extracted("only/stored.txt"));
    expect((await f.get("only/stored.txt")).status).toBe(404);
  });

  test("lets nobody keep the app shell for a path it may hold", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const shellFor = async (settings: ArchiveSettings) => {
      const f = await arrive(TAR_GZ, { settings, status: "ready" });
      await f.metadata.save({ ...(await f.metadata.find(ASSET_ID))!, spa: true });
      await f.put(...extracted("index.html"));
      await f.storage.deleteMany([`${ROOT}/${TAR_GZ.name}`]);
      const at = async (path: string) => (await f.app.request(`/files/${VERSION_ID}/${path}`)).headers.get("Cache-Control");
      return [await at("route"), await at("index.html")];
    };
    const [shell, page] = await shellFor(MISSED);
    expect(shell).not.toContain("immutable");
    expect(page).toContain("immutable");
    expect((await shellFor(ARRIVAL))[0]).toContain("immutable");
    warn.mockRestore();
  });

  test("lets nobody keep what a rewrite answers for a path it may hold", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cacheOf = async (settings: ArchiveSettings, rule: string) => {
      const f = await arrive(TAR_GZ, { settings, status: "ready" });
      const { rules: redirects } = parseRedirects(rule);
      f.versions.versions.set(VERSION_ID, { ...f.row(), hosting: { headers: [], redirects, warnings: [] } });
      await f.put(...extracted("index.html"));
      await f.storage.deleteMany([`${ROOT}/${TAR_GZ.name}`]);
      const res = await f.app.request(`/files/${VERSION_ID}/route.txt`);
      expect(await res.text()).toBe("extracted");
      return res.headers.get("Cache-Control");
    };
    expect(await cacheOf(MISSED, "/* /index.html 200")).not.toContain("immutable");
    expect(await cacheOf(ARRIVAL, "/* /index.html 200")).toContain("immutable");
    expect(await cacheOf(MISSED, "/* /index.html 200!")).toContain("immutable");
    warn.mockRestore();
  });
});

describe("the access check comes before any byte of the archive is read", () => {
  const settings: ArchiveSettings = { allOnArrival: true, missedFromOriginal: true, moreFormats: true };
  const cases = ALL.flatMap((fixture) => (["pending", "ready", "failed"] as const).map((status) => ({ fixture, status, name: fixture.name })));

  test.each(cases)("$name, $status", async ({ fixture, status }) => {
    const f = await arrive(fixture, { settings, status });
    const [entry] = golden(fixture.name);
    const read = vi.spyOn(f.storage, "get");
    const archiveReads = () => read.mock.calls.filter(([key]) => f.archiveKeys.includes(key));
    const url = `/files/${ASSET_ID}/${encodeURIComponent(entry.path)}`;

    await protect(f.metadata, ASSET_ID, "hunter2");
    expect((await f.app.request(url)).status).toBe(401);
    expect(archiveReads()).toEqual([]);

    await f.metadata.setProtection(ASSET_ID, { access: "restricted" });
    expect((await f.app.request(url)).status).toBe(401);
    const now = toUnixSeconds(Date.now());
    const elsewhere = await CODEC.sign({ assetId: ASSET_ID, versionId: null, prefix: "somewhere/else/" as AssetPath, exp: (now + 600) as UnixSeconds }, now);
    expect([401, 403]).toContain((await f.app.request(url, { headers: { "X-Serve-Token": elsewhere } })).status);
    expect([401, 403, 404]).toContain((await f.app.request(`/api/v1/assets/${ASSET_ID}/files`)).status);
    f.members.members.clear();
    expect([401, 403, 404]).toContain((await f.app.request(url, { headers: f.auth })).status);
    expect([401, 403, 404]).toContain((await f.app.request(`/api/v1/assets/${ASSET_ID}/files`, { headers: f.auth })).status);
    expect(archiveReads()).toEqual([]);

    const covering = await CODEC.sign({ assetId: ASSET_ID, versionId: null, prefix: "" as AssetPath, exp: (now + 600) as UnixSeconds }, now);
    expect((await f.app.request(url, { headers: { "X-Serve-Token": covering } })).status).toBe(200);
  });
});

describe("the extractor's report", () => {
  test.each(ALL)("of an index makes $name readable while it is extracted", async (fixture) => {
    const f = await arrive(fixture);
    f.versions.versions.set(VERSION_ID, { ...f.row(), container: undefined });
    expect((await f.report({ status: "running", container: fixture.container })).status).toBe(200);
    expect(f.row()).toMatchObject({ status: "extracting", container: fixture.container });
    await expectEveryEntry(f, fixture.name);
  });

  test("cannot point a row at another asset's object", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await arrive(TAR, { withIndex: false });
    const res = await f.report({ status: "running", container: { ...TAR.container, index: "assets/other/_archive/container.v2" } });
    expect(res.status).toBe(200);
    expect(f.row().container).toBeUndefined();
    expect(f.row().status).toBe("extracting");
    error.mockRestore();
  });

  test.each(ALL)("of a failure leaves $name served, with slower reads", async (fixture) => {
    const f = await arrive(fixture);
    await f.report({ status: "failed", error: "boom" });
    expect(f.row().status).toBe("ready");
    expect(f.jobs.job.failureClass).toBe("slower-reads");
    await expectEveryEntry(f, fixture.name);
  });

  test("of a failure means a missing feature while the setting is off, or when the archive cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const f of [await arrive(TAR, { settings: NO_ARCHIVE_SETTINGS }), await arrive(PACKED_TAR, { withIndex: false })]) {
      await f.report({ status: "failed", error: "boom" });
      expect(f.row().status).toBe("failed");
      expect(f.jobs.job.failureClass).toBe("missing-feature");
    }
    warn.mockRestore();
  });

  test("applies the site rules inside the archive before it is extracted", async () => {
    const rules = tarOf("_redirects", "/old /new 301\n");
    const f = await arrive({ ...TAR, name: "rules.tar" }, { withIndex: false }, rules);
    await f.report({ status: "running", container: { ...TAR.container, entryCount: 1 } });
    const res = await f.get("old");
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`/files/${ASSET_ID}/new`);
  });

  test("reads the site rules once for each version of the archive", async () => {
    const original = `${ROOT}/rules.tar.gz`;
    const site = (to: string) => new Uint8Array(gzipSync(tarOf("_redirects", `/old /${to} 301\n`)));
    const f = await arrive({ ...TAR_GZ, name: "rules.tar.gz" }, { withIndex: false }, site("new"));
    expect((await f.get("old")).headers.get("Location")).toBe(`/files/${ASSET_ID}/new`);
    const read = vi.spyOn(f.storage, "get");
    expect((await f.get("old")).status).toBe(301);
    expect(read.mock.calls.filter(([key]) => key === original)).toEqual([]);
    await f.put(original, site("newer"));
    f.versions.versions.set(VERSION_ID, { ...f.row(), size: site("newer").byteLength });
    expect((await f.get("old")).headers.get("Location")).toBe(`/files/${ASSET_ID}/newer`);
  });

  test.each([false, true])("a replaceable tar rechecks a list but reads a warm entry once (index %s)", async withIndex => {
    const f = await arrive(TAR, { withIndex });
    const key = `assets/${ASSET_ID}/${TAR.name}`;
    await f.put(key, bytesOf(TAR.name));
    f.versions.versions.delete(VERSION_ID);
    Object.assign(f.metadata.assets.get(ASSET_ID)!, {
      filename: TAR.name, size: bytesOf(TAR.name).length, archiveFormat: "tar", status: "extracting",
      createdAt: Date.now(), storeEtag: (await f.storage.head(key))!.etag, container: withIndex ? TAR.container : undefined,
    });
    const path = golden(TAR.name)[0].path;
    expect((await f.get(path)).status).toBe(200);
    const head = vi.spyOn(f.storage, "head");
    const get = vi.spyOn(f.storage, "get");
    expect((await f.get(path)).status).toBe(200);
    expect(head).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
    await f.list();
    expect(head).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
    const replacement = new Uint8Array(bytesOf(TAR.name).length);
    replacement.set(tarOf("new.txt", "changed"));
    await f.put(key, replacement);
    expect((await f.list()).map(e => e.path)).toEqual(["new.txt"]);
    expect(await (await f.get("new.txt")).text()).toBe("changed");
  });

  test("reads the site rules once for requests that come together", async () => {
    const f = await arrive({ ...TAR_GZ, name: "rules.tar.gz" }, { withIndex: false }, new Uint8Array(gzipSync(tarOf("_redirects", "/old /new 301\n"))));
    const read = vi.spyOn(f.storage, "get");
    const all = await Promise.all(Array.from({ length: 20 }, () => f.get("old")));
    expect(all.map((res) => res.status)).toEqual(Array(20).fill(301));
    // One to list the archive, one for its rules.
    expect(read.mock.calls.filter(([key]) => key === `${ROOT}/rules.tar.gz`)).toHaveLength(2);
  });

  test("keeps the site rules between requests that each wrap the cache", async () => {
    const f = await arrive({ ...TAR_GZ, name: "rules.tar.gz" }, { withIndex: false }, new Uint8Array(gzipSync(tarOf("_redirects", "/old /new 301\n"))));
    const archives = f.deps.archives;
    const visit = () => {
      (f.deps as { archives: ArchiveCache }).archives = buildingBeyondRequest(archives, () => {});
      return f.get("old");
    };
    expect((await visit()).status).toBe(301);
    const read = vi.spyOn(f.storage, "get");
    expect((await visit()).status).toBe(301);
    expect(read.mock.calls.filter(([key]) => f.archiveKeys.includes(key))).toEqual([]);
  });

  test("reads the absence of site rules once as well", async () => {
    const f = await arrive({ ...TAR_GZ, name: "plain.tar.gz" }, { withIndex: false }, new Uint8Array(gzipSync(tarOf("a.txt", "a"))));
    expect((await f.get("missing")).status).toBe(404);
    const read = vi.spyOn(f.storage, "get");
    expect((await f.get("missing")).status).toBe(404);
    expect(read.mock.calls.filter(([key]) => f.archiveKeys.includes(key))).toEqual([]);
  });
});

/** One ustar member and the end marker. */
function tarOf(name: string, content: string): Uint8Array {
  const data = new TextEncoder().encode(content);
  const out = new Uint8Array(512 + Math.ceil(data.byteLength / 512) * 512 + 1024);
  const field = (at: number, value: string) => out.set(new TextEncoder().encode(value), at);
  const octal = (n: number, width: number) => `${n.toString(8).padStart(width - 1, "0")}\0`;
  field(0, name);
  field(100, octal(0o644, 8));
  field(108, octal(0, 8));
  field(116, octal(0, 8));
  field(124, octal(data.byteLength, 12));
  field(136, octal(0, 12));
  field(156, "0");
  field(257, "ustar\0" + "00");
  field(148, "        ");
  field(148, `${out.subarray(0, 512).reduce((sum, b) => sum + b, 0).toString(8).padStart(6, "0")}\0 `);
  out.set(data, 512);
  return out;
}
