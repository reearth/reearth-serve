import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import type { FileEntry } from "../shared/api";

const ASSET = "a1b2c3d4e5f60718";

let registerFileCommands: typeof import("./file").registerFileCommands;

beforeAll(async () => {
  process.env.REEARTH_SERVE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "serve-sync-config-"));
  ({ registerFileCommands } = await import("./file"));
});

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

async function serve(entries: (Omit<FileEntry, "hash"> & { hash?: string | null })[], bodies: Record<string, string | number>): Promise<string> {
  server = createServer((req, res) => {
    if (req.url === `/api/v1/assets/${ASSET}/files`) {
      res.setHeader("Content-Type", "application/x-ndjson");
      res.end(entries.map((e) => JSON.stringify(e) + "\n").join(""));
      return;
    }
    const name = decodeURIComponent(req.url!.slice(`/files/${ASSET}/`.length));
    const body = bodies[name] ?? 404;
    if (typeof body === "number") res.writeHead(body).end(JSON.stringify({ error: "refused" }));
    else res.end(body);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

async function run(endpoint: string, args: string[], json = false): Promise<string[]> {
  const logs: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => void logs.push(line));
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const program = new Command().option("--endpoint <url>").option("--json", "", false).exitOverride();
  registerFileCommands(program, program.command("file"));
  await program.parseAsync(["--endpoint", endpoint, ...(json ? ["--json"] : []), "file", ...args], { from: "user" });
  return logs;
}

const sync = (endpoint: string, dest: string, json = false) => run(endpoint, ["sync", ASSET, dest], json);
const copyAll = (endpoint: string, dest: string, json = false) => run(endpoint, ["cp", "-r", ASSET, dest], json);

test.each(["0", "-1", "1.5", "2x", "1e2", "9007199254740992"])("concurrency %s is invalid before listing files", async (value) => {
  const endpoint = await serve([], {});
  for (const args of [["cp", "-r"], ["sync"]]) {
    await expect(run(endpoint, [...args, ASSET, ".", "-c", value])).rejects.toThrow(/concurrency/);
  }
});

test("copy and sync accept one download at a time", async () => {
  const endpoint = await serve([{ path: "one", size: 1, contentType: "text/plain" }], { one: "1" });
  for (const args of [["cp", "-r"], ["sync"]]) {
    const dest = mkdtempSync(join(tmpdir(), "serve-one-"));
    await run(endpoint, [...args, ASSET, dest, "--concurrency", "1"]);
    expect(readFileSync(join(dest, "one"), "utf8")).toBe("1");
  }
});

const crc = (hex: string) => `crc32:${hex}`;

test("an entry /files cannot serve yet is reported as not yet available, and the rest still sync", async () => {
  const endpoint = await serve(
    [
      { path: "ready.txt", size: 5, contentType: "text/plain", hash: crc("3610a686") },
      { path: "later.txt", size: 3, contentType: "text/plain", hash: crc("00000000") },
    ],
    { "ready.txt": "hello" },
  );
  const dest = mkdtempSync(join(tmpdir(), "serve-sync-"));
  const logs = await sync(endpoint, dest);
  expect(readFileSync(join(dest, "ready.txt"), "utf8")).toBe("hello");
  expect(existsSync(join(dest, "later.txt"))).toBe(false);
  expect(logs.join("\n")).toContain("1 downloaded, 1 file(s) not yet available (extraction may be in progress)");
});

test("--json counts the entries not yet available", async () => {
  const endpoint = await serve([{ path: "later.txt", size: 3, contentType: "text/plain", hash: crc("00000000") }], {});
  const dest = mkdtempSync(join(tmpdir(), "serve-sync-"));
  const logs = await sync(endpoint, dest, true);
  expect(JSON.parse(logs[0])).toMatchObject({ ok: true, downloaded: 0, unavailable: 1 });
});

test("a local file with the listed CRC-32 but a different size is downloaded again", async () => {
  const endpoint = await serve([{ path: "f.txt", size: 9, contentType: "text/plain", hash: crc("3610a686") }], { "f.txt": "hello2026" });
  const dest = mkdtempSync(join(tmpdir(), "serve-sync-"));
  writeFileSync(join(dest, "f.txt"), "hello");
  await sync(endpoint, dest);
  expect(readFileSync(join(dest, "f.txt"), "utf8")).toBe("hello2026");
});

test("a local file with the listed CRC-32 and size is left alone", async () => {
  const endpoint = await serve([{ path: "f.txt", size: 5, contentType: "text/plain", hash: crc("3610a686") }], {});
  const dest = mkdtempSync(join(tmpdir(), "serve-sync-"));
  writeFileSync(join(dest, "f.txt"), "hello");
  const logs = await sync(endpoint, dest);
  expect(logs.join("\n")).toContain("Done: 1 unchanged");
});

const MIXED: FileEntry[] = [
  { path: "ready.txt", size: 5, contentType: "text/plain", hash: crc("3610a686") },
  { path: "later.txt", size: 3, contentType: "text/plain", hash: crc("00000000") },
  { path: "packed.bz2", size: 3, contentType: "application/octet-stream", hash: crc("00000000") },
];
const MIXED_BODIES = { "ready.txt": "hello", "packed.bz2": 501 };

test("an entry Serve cannot decode is skipped and reported, and the rest still sync", async () => {
  const endpoint = await serve(MIXED, MIXED_BODIES);
  const dest = mkdtempSync(join(tmpdir(), "serve-sync-"));
  const logs = await sync(endpoint, dest);
  expect(readFileSync(join(dest, "ready.txt"), "utf8")).toBe("hello");
  expect(existsSync(join(dest, "packed.bz2"))).toBe(false);
  expect(logs.join("\n")).toContain("1 downloaded, 1 file(s) not yet available (extraction may be in progress), 1 file(s) Serve cannot decode");
});

test("--json counts the entries Serve cannot decode", async () => {
  const endpoint = await serve(MIXED, MIXED_BODIES);
  const logs = await sync(endpoint, mkdtempSync(join(tmpdir(), "serve-sync-")), true);
  expect(JSON.parse(logs[0])).toMatchObject({ ok: true, downloaded: 1, unavailable: 1, undecodable: 1 });
});

test("cp -r skips entries not yet available or not decodable and copies the rest", async () => {
  const endpoint = await serve(MIXED, MIXED_BODIES);
  const dest = mkdtempSync(join(tmpdir(), "serve-cp-"));
  const logs = await copyAll(endpoint, dest);
  expect(readFileSync(join(dest, "ready.txt"), "utf8")).toBe("hello");
  expect(logs.join("\n")).toContain("Done: 1 file(s) downloaded to");
  expect(logs.join("\n")).toContain("1 file(s) not yet available (extraction may be in progress), 1 file(s) Serve cannot decode");
});

test("cp -r --json counts them", async () => {
  const endpoint = await serve(MIXED, MIXED_BODIES);
  const logs = await copyAll(endpoint, mkdtempSync(join(tmpdir(), "serve-cp-")), true);
  expect(JSON.parse(logs[0])).toMatchObject({ ok: true, count: 1, skipped: 0, unavailable: 1, undecodable: 1 });
});

test.each([undefined, null, "other:123"])("sync replaces a same-size edit with hash %s", async (hash) => {
  const entry = { path: "note.txt", size: 4, contentType: "text/plain", hash };
  const endpoint = await serve([entry], { "note.txt": "note" });
  const dest = mkdtempSync(join(tmpdir(), "serve-sync-"));
  const file = join(dest, "note.txt");
  writeFileSync(file, "edit");
  const logs = await sync(endpoint, dest, true);
  expect(JSON.parse(logs[0])).toMatchObject({ downloaded: 1, skipped: 0 });
  expect(readFileSync(file, "utf8")).toBe("note");
});

async function syncDelete(dest: string, path: string) {
  const endpoint = await serve([{ path, size: 4, contentType: "text/plain" }], { [path]: "note" });
  const logs = await run(endpoint, ["sync", ASSET, dest, "--delete"], true);
  return JSON.parse(logs[0]);
}

test.each([1, 2])("sync keeps a listed file through %i links and removes unrelated entries", async (depth) => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  writeFileSync(join(dir, "target"), "edit");
  symlinkSync(depth === 1 ? "target" : "middle", join(dir, "listed"));
  if (depth === 2) symlinkSync("target", join(dir, "middle"));
  symlinkSync("missing", join(dir, "dangling"));
  writeFileSync(join(dir, "extra"), "extra");
  symlinkSync("extra/child", join(dir, "broken"));
  const result = await syncDelete(dir, "listed");
  expect(readFileSync(join(dir, "listed"), "utf8")).toBe("note");
  expect(result.deleted).toBe(3);
  expect(existsSync(join(dir, "extra"))).toBe(false);
  expect(lstatSync(join(dir, "dangling"), { throwIfNoEntry: false })).toBeUndefined();
});

test("sync keeps a linked folder without walking or deleting its contents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  symlinkSync(outside, join(dir, "link"), "dir");
  symlinkSync(outside, join(dir, "alias"), "dir");
  writeFileSync(join(outside, "extra"), "extra");
  const result = await syncDelete(dir, "link/note");
  expect(readFileSync(join(dir, "link/note"), "utf8")).toBe("note");
  expect(readFileSync(join(outside, "extra"), "utf8")).toBe("extra");
  expect(result.deleted).toBe(0);
});

test("sync keeps the path to an unavailable file and only unlinks unrelated folder links", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  mkdirSync(join(dir, "inner"));
  symlinkSync("inner", join(dir, "listed"), "dir");
  symlinkSync(outside, join(dir, "other"), "dir");
  writeFileSync(join(outside, "extra"), "extra");
  symlinkSync("missing", join(dir, "later"));
  const entries = ["listed/later", "later"].map(path => ({ path, size: 1, contentType: "text/plain" }));
  const endpoint = await serve(entries, {});
  const logs = await run(endpoint, ["sync", ASSET, dir, "--delete"], true);
  expect(JSON.parse(logs[0])).toMatchObject({ unavailable: 2, deleted: 1 });
  expect(lstatSync(join(dir, "later")).isSymbolicLink()).toBe(true);
  expect(existsSync(join(dir, "listed"))).toBe(true);
  expect(existsSync(join(dir, "other"))).toBe(false);
  expect(readFileSync(join(outside, "extra"), "utf8")).toBe("extra");
});

test("sync has nothing to delete when no download created the destination", async () => {
  const dest = join(mkdtempSync(join(tmpdir(), "sync-")), "missing");
  const endpoint = await serve([{ path: "later", size: 1, contentType: "text/plain" }], {});
  const logs = await run(endpoint, ["sync", ASSET, dest, "--delete"], true);
  expect(JSON.parse(logs[0])).toMatchObject({ unavailable: 1, deleted: 0 });
  expect(existsSync(dest)).toBe(false);
});

test("sync cleans the folder named by the destination link", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  symlinkSync(outside, join(dir, "dest"), "dir");
  writeFileSync(join(outside, "extra"), "extra");
  expect((await syncDelete(join(dir, "dest"), "note")).deleted).toBe(1);
  expect(lstatSync(join(dir, "dest")).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(outside, "note"), "utf8")).toBe("note");
  expect(existsSync(join(outside, "extra"))).toBe(false);
});

test("sync removes unlisted link cycles", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  symlinkSync("self", join(dir, "self"));
  symlinkSync("b", join(dir, "a"));
  symlinkSync("a", join(dir, "b"));
  expect((await syncDelete(dir, "note")).deleted).toBe(3);
  for (const name of ["self", "a", "b"]) {
    expect(lstatSync(join(dir, name), { throwIfNoEntry: false })).toBeUndefined();
  }
});

test("sync removes unused links to the destination and its parent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  symlinkSync(".", join(dir, "here"), "dir");
  symlinkSync("..", join(dir, "parent"), "dir");
  expect((await syncDelete(dir, "note")).deleted).toBe(2);
  expect(existsSync(join(dir, "here"))).toBe(false);
  expect(existsSync(join(dir, "parent"))).toBe(false);
});

test.each(["absolute", "relative"])("sync keeps directory links in %s targets", async (kind) => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  mkdirSync(join(dir, "inner"));
  symlinkSync("inner", join(dir, "alias"), "dir");
  symlinkSync((kind === "absolute" ? dir + "/" : "") + "alias/../target", join(dir, "listed"));
  await syncDelete(dir, "listed");
  expect(readFileSync(join(dir, "listed"), "utf8")).toBe("note");
});

test.for([["Note", "note"], ["café", "cafe\u0301"]])("sync respects equivalent file names %s and %s", async ([disk, listed], ctx) => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  writeFileSync(join(dir, disk), "edit");
  if (!existsSync(join(dir, listed))) ctx.skip("This filesystem distinguishes the two names");
  const result = await syncDelete(dir, listed);
  expect(readFileSync(join(dir, disk), "utf8")).toBe("note");
  expect(result.deleted).toBe(0);
});

test("sync replaces gzip bytes and skips the plain archive entry on the next run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  const plain = "a".repeat(23);
  const gzip = gzipSync(plain);
  const entry = (path: string, bytes: string | Buffer) => ({
    path, size: bytes.length, contentType: "text/plain", contentEncoding: "gzip",
    hash: "md5:" + createHash("md5").update(bytes).digest("hex"),
  });
  writeFileSync(join(dir, "single"), gzip);
  writeFileSync(join(dir, "raw"), gzip);
  const raw = { ...entry("raw", gzip), contentEncoding: undefined };
  const endpoint = await serve([entry("single", gzip), entry("archive", plain), raw], { single: plain, archive: plain });
  await sync(endpoint, dir);
  expect(readFileSync(join(dir, "single"), "utf8")).toBe(plain);
  expect(JSON.parse((await sync(endpoint, dir, true))[0])).toMatchObject({ downloaded: 1, skipped: 2, unavailable: 0 });
});
