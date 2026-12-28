import { finaliseArchive } from "../core/asset/usecase/finalise-archive";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { expect, test, vi } from "vitest";
import { ASSET_ID, VERSION_ID } from "../adapters/memory/fixture";
import { writeZip } from "../adapters/memory/zip";
import { siteFixture } from "../adapters/memory/site-fixture";
import { NO_ARCHIVE_SETTINGS } from "../core/asset/archive-settings";

test.each(["extracting", "pending", "failed", "interrupted", "failed second read", "damaged line"] as const)(
  "sync --delete keeps local files when the archive is %s", { timeout: 60_000 }, async state => {
    const f = await siteFixture({ deps: { archiveSettings: { ...NO_ARCHIVE_SETTINGS, missedFromOriginal: state === "failed second read" } } });
    const version = f.versions.versions.get(VERSION_ID)!;
    const streaming = state !== "pending" && state !== "failed" && state !== "extracting";
    const count = state === "interrupted" ? 100_000 : 3;
    const zip = writeZip([{ name: "extra", data: new TextEncoder().encode("keep") }, { name: "listed", data: new Uint8Array(1) }]);
    f.versions.versions.set(VERSION_ID, {
      ...version, archiveFormat: "zip", filename: "site.zip", size: zip.length,
      status: streaming ? "ready" : state, fileCount: streaming ? count : undefined,
    });
    if (state === "extracting") {
      const root = `assets/${ASSET_ID}/v/${VERSION_ID}`;
      const line = '{"path":"listed","size":1,"contentType":"text/plain"}\n';
      await f.storage.put(`${root}/site.zip`, new Response(new Uint8Array(zip)).body!, "application/zip", zip.length);
      await f.storage.put(`${root}/_archive/_manifest.jsonl`, new Response(line).body!, "application/x-ndjson", line.length);
    }
    if (streaming) {
      const lines = Array.from({ length: count }, (_, i) => JSON.stringify({ path: String(i), size: 1, contentType: "text/plain" }) + "\n");
      if (state === "damaged line") lines[1] = '{"path":\n';
      if (state === "failed second read") {
        vi.spyOn(f.deps.archives, "load").mockImplementation(async (_, build) => {
          const result = await build();
          if (result.ok) result.view.entries = () => { throw new Error("entry read failed"); };
          return result;
        });
      }
      const manifest = () => new ReadableStream({
        async pull(controller) {
          controller.enqueue(new TextEncoder().encode(lines.slice(0, 1000).join("")));
          if (state === "interrupted") {
            await new Promise(resolve => setTimeout(resolve, 50));
            throw new Error("store interrupted");
          }
          controller.close();
        },
      });
      const size = lines.join("").length;
      vi.spyOn(f.storage, "get").mockImplementation(async key => key.endsWith("/_manifest.jsonl")
        ? { body: manifest(), size, contentType: "application/x-ndjson" }
        : { body: new Response(new Uint8Array(zip)).body!, size: zip.length, contentType: "application/zip" });
    }

    const root = mkdtempSync(join(tmpdir(), "serve-file-list-"));
    const dir = join(root, "destination");
    mkdirSync(dir);
    const extra = join(dir, "extra");
    writeFileSync(extra, "keep");
    const requests: string[] = [];
    const server = serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push(path);
      return f.app.request(path, { headers: f.auth });
    } });
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const env = { ...process.env, REEARTH_SERVE_CONFIG_DIR: root, REEARTH_SERVE_ENDPOINT: `http://127.0.0.1:${address.port}` };
      const sync = ["sync", ASSET_ID, dir, "--delete"];
      const commands = [sync, ["ls", ASSET_ID], ["cp", "-r", ASSET_ID, dir]];
      for (const command of commands) {
        const args = ["--import", "tsx", "cli/index.ts", "--json", "file", ...command];
        const result = await new Promise<{ code: unknown; stdout: string }>(done =>
          execFile(process.execPath, args, { env }, (err, stdout) => done({ code: err?.code ?? 0, stdout })));
        if (state === "extracting") {
          expect(result.code).toBe(0);
          expect(JSON.parse(result.stdout)).toMatchObject({ deleted: 0, skipped: 1, downloaded: 1 });
          expect(readFileSync(extra, "utf8")).toBe("keep");
          return;
        }
        expect(result.code, result.stdout).toBe(1);
        const failure = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
        if (state === "damaged line") expect(failure.error).toMatch(/JSON/i);
        else if (streaming) expect(failure.error).toContain("File list interrupted");
        else expect(failure.code).toBe(state === "pending" ? "files_not_ready" : "files_not_readable");
        expect(readdirSync(dir)).toEqual(["extra"]);
        expect(readFileSync(extra, "utf8")).toBe("keep");
      }
      expect(requests).toEqual(commands.map(() => `/api/v1/assets/${ASSET_ID}/files`));
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

async function withSync(f: Awaited<ReturnType<typeof siteFixture>>, check: (dir: string, sync: () => Promise<void>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "listed-"));
  const server = serve({ port: 0, hostname: "127.0.0.1", fetch: req => f.app.request(req.url, { headers: f.auth }) });
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    const args = ["--import", "tsx", "cli/index.ts", "--endpoint", `http://127.0.0.1:${address.port}`, "file", "sync", ASSET_ID, dir, "--delete"];
    await check(dir, () => new Promise((resolve, reject) =>
      execFile(process.execPath, args, err => err ? reject(err) : resolve())));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test.each([
  ["single upload", 0], ["multipart upload", 0], ["multipart without SHA-256", 1],
  ["client-compressed file", 1], ["compressed archive entry", 0],
] as const)("sync downloads an unchanged %s only when needed", { timeout: 60_000 }, async (kind, second) => {
  const f = await siteFixture();
  const plain = Buffer.from("the same bytes".repeat(100));
  const archived = kind === "compressed archive entry";
  const compressed = archived || kind === "client-compressed file";
  const bytes = compressed ? gzipSync(plain) : plain;
  const contentEncoding = compressed ? "gzip" : undefined;
  const contentType = "text/plain";
  const root = `assets/${ASSET_ID}` + (archived ? `/v/${VERSION_ID}` : "");
  const key = root + (archived ? "/files" : "") + "/note.txt";
  const { sha256 } = await f.storage.put(key, new Response(bytes).body!, contentType, bytes.length, { contentEncoding });
  if (archived) {
    const hash = "md5:" + createHash("md5").update(plain).digest("hex");
    const line = JSON.stringify({ path: "note.txt", size: plain.length, contentType, contentEncoding, hash, sha256, integrity: "verified" }) + "\n";
    await f.storage.put(`${root}/_archive/_manifest.jsonl`, new Response(line).body!, "application/x-ndjson", line.length);
  } else {
    f.versions.versions.delete(VERSION_ID);
    if (kind.startsWith("multipart")) f.storage.setMultipartEtag(key, 2);
    Object.assign(f.metadata.assets.get(ASSET_ID)!, {
      type: "file", filename: "note.txt", size: bytes.length, contentType, contentEncoding,
      storeEtag: (await f.storage.head(key))!.etag,
      ...(kind !== "multipart without SHA-256" && { sha256, integrity: "verified" }),
    });
  }
  await withSync(f, async (dir, sync) => {
    const get = vi.spyOn(f.storage, "get");
    for (const count of [1, second]) {
      get.mockClear();
      await sync();
      expect(get.mock.calls.filter(([path]) => path === key)).toHaveLength(count);
      expect(readFileSync(join(dir, "note.txt"))).toEqual(plain);
    }
  });
});

test("a legacy version syncs only when one folder can supply the list", { timeout: 60_000 }, async () => {
  const f = await siteFixture();
  const root = `assets/${ASSET_ID}`;
  const own = `${root}/v/${VERSION_ID}`;
  const row = f.versions.versions.get(VERSION_ID)!;
  Object.assign(row, { createdAt: Date.UTC(2026, 10, 4), filename: "data.tar", archiveFormat: "tar", status: "pending", fileCount: undefined });
  await f.storage.deleteMany((await f.storage.list(`${own}/files/`)).keys);
  const put = (key: string, value: string) => f.storage.put(key, new Response(value).body!, "text/plain", value.length);
  const line = (path: string) => JSON.stringify({ path, size: 3, contentType: "text/plain" }) + "\n";
  await put(`${root}/files/old.txt`, "old");
  await put(`${root}/_archive/_manifest.jsonl`, line("old.txt"));
  await withSync(f, async (dir, sync) => {
    const check = async (visible: string[], conflict?: string) => {
      for (const prefix of ["", "old", "new", "absent"]) {
        const res = await f.app.request(`/api/v1/assets/${ASSET_ID}/files?prefix=${prefix}`, { headers: f.auth });
        if (conflict) {
          expect(res.status).toBe(409);
          expect(await res.json()).toMatchObject({ code: conflict });
        } else {
          expect(res.status).toBe(200);
          expect(await res.text()).toBe(visible.filter(path => path.startsWith(prefix)).map(line).join(""));
        }
      }
      for (const name of ["old.txt", "new.txt"]) {
        const res = await f.app.request(`/files/${ASSET_ID}/${name}`, { headers: f.auth });
        expect(res.status).toBe(visible.includes(name) ? 200 : 404);
        if (res.ok) expect(await res.text()).toBe(name.slice(0, 3));
      }
      if (conflict) await expect(sync()).rejects.toMatchObject({ code: 1 });
      else await sync();
      const kept = conflict ? ["new.txt", "old.txt"] : visible;
      expect(readdirSync(dir).sort()).toEqual(kept);
      for (const name of kept) expect(readFileSync(join(dir, name), "utf8")).toBe(name.slice(0, 3));
    };
    await check(["old.txt"]);
    row.status = "failed";
    await put(`${own}/_archive/_manifest.jsonl`, "");
    await check(["old.txt"]);
    row.status = "extracting";
    await f.storage.delete(`${own}/_archive/_manifest.jsonl`);
    await put(`${own}/files/new.txt`, "new");
    writeFileSync(join(dir, "new.txt"), "new");
    await check(["old.txt", "new.txt"], "files_not_ready");
    await put(`${own}/_archive/_manifest.jsonl`, line("new.txt"));
    await check(["old.txt", "new.txt"], "files_not_ready");
    row.status = "failed";
    await check(["old.txt", "new.txt"], "files_not_readable");
    row.status = "ready";
    row.fileCount = 1;
    await check(["new.txt"]);
  });
});

test("a zip replaced under its upload URL lists and syncs the current bytes", { timeout: 60_000 }, async () => {
  const f = await siteFixture();
  f.versions.versions.delete(VERSION_ID);
  const root = `assets/${ASSET_ID}`;
  const key = `${root}/site.zip`;
  const replace = async (name: string) => {
    const zip = writeZip(["a", name].map(path => ({ name: path + ".txt", data: new TextEncoder().encode(path) })));
    await f.storage.put(key, new Response(new Uint8Array(zip)).body!, "application/zip", zip.length);
    return zip.length;
  };
  const size = await replace("x");
  const asset = f.metadata.assets.get(ASSET_ID)!;
  const finalised = await finaliseArchive({storage: f.storage, archives: f.deps.archives}, { root, key, size, filename: "site.zip", archiveFormat: "zip" });
  Object.assign(asset, finalised, { size, createdAt: Date.now(), storeEtag: (await f.storage.head(key))!.etag, archiveFormat: "zip", status: "extracting", fileCount: undefined });
  expect(await replace("b")).toBe(size);
  const manifest = ["a.txt", "b.txt"].map(path => JSON.stringify({ path, size: 1, contentType: "text/plain" }) + "\n").join("");
  await f.storage.put(`${root}/_archive/_manifest.jsonl`, new Response(manifest).body!, "application/x-ndjson", manifest.length);
  await withSync(f, async (dir, sync) => {
    writeFileSync(join(dir, "b.txt"), "b");
    await sync();
    expect(readdirSync(dir).sort()).toEqual(["a.txt", "b.txt"]);
    const res = await f.app.request(`/api/v1/assets/${ASSET_ID}/files?prefix=b`, { headers: f.auth });
    expect(JSON.parse(await res.text()).path).toBe("b.txt");
    expect(await (await f.app.request(`/files/${ASSET_ID}/b.txt`, { headers: f.auth })).text()).toBe("b");
  });
});
