import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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

async function serve(entries: (Omit<FileEntry, "hash"> & { hash?: string | null })[], bodies: Record<string, string | number | Buffer>): Promise<string> {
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

test.each(["ls", "ls -l", "sync"])("an empty list prints No files for %s", async command => {
  const args = command === "sync" ? ["sync", ASSET, "."] : [...command.split(" "), ASSET];
  expect(await run(await serve([], {}), args)).toEqual(["No files"]);
});

test("long ls aligns sizes across 200,000 entries", { timeout: 60_000 }, async () => {
  const entries = Array.from({ length: 200_000 }, (_, i) => ({ path: String(i), size: i, contentType: "text/plain" }));
  const logs = await run(await serve(entries, {}), ["ls", "-l", ASSET]);
  expect(logs).toHaveLength(entries.length + 1);
  expect(logs[0].indexOf("text/plain")).toBe(logs.at(-2)!.indexOf("text/plain"));
  expect(logs.at(-1)).toContain("200000 file(s)");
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

const folder = () => mkdtempSync(join(tmpdir(), "sync-"));
const entry = (path: string): FileEntry => ({ path, size: 4, contentType: "text/plain" });
async function syncDelete(dest: string, path = "note") {
  const endpoint = await serve([entry(path)], { [path]: "note" });
  return JSON.parse((await run(endpoint, ["sync", ASSET, dest, "--delete"], true))[0]);
}

test("a file is kept by its whole listed path, not by its name in another folder", async () => {
  const dir = folder();
  const listed = ["note", "anote", "a/b/second"];
  mkdirSync(join(dir, "a/b"), { recursive: true });
  for (const extra of ["a/note", "a/b/note"]) writeFileSync(join(dir, extra), "old");
  const endpoint = await serve(listed.map(entry), Object.fromEntries(listed.map((path) => [path, "note"])));
  const logs = await run(endpoint, ["sync", ASSET, dir, "--delete"], true);
  expect(JSON.parse(logs[0])).toMatchObject({ downloaded: 3, deleted: 2 });
  for (const path of listed) expect(readFileSync(join(dir, path), "utf8")).toBe("note");
  for (const extra of ["a/note", "a/b/note"]) expect(existsSync(join(dir, extra))).toBe(false);
});

test("sync skips cleanup when a 404 leaves no destination", async () => {
  const dest = join(folder(), "missing");
  const endpoint = await serve([entry("later")], {});
  await run(endpoint, ["sync", ASSET, dest, "--delete"]);
  expect(existsSync(dest)).toBe(false);
});

test("sync without --delete still downloads to the joined path", async () => {
  const dir = folder();
  mkdirSync(join(dir, "sub/deep"), { recursive: true });
  mkdirSync(join(dir, "sub/real"));
  symlinkSync("sub/deep", join(dir, "alias"), "dir");
  const endpoint = await serve([entry("note")], { note: "note" });
  await sync(endpoint, dir + "/alias/../real");
  expect(readFileSync(join(dir, "real/note"), "utf8")).toBe("note");
  expect(existsSync(join(dir, "sub/real/note"))).toBe(false);
});

test.each(["present", "absent"])("sync allows equivalent destination forms when both are %s", async state => {
  const dir = folder();
  if (state === "present") {
    mkdirSync(join(dir, "sub"));
    mkdirSync(join(dir, "new"));
  }
  await syncDelete(dir + "/sub/../new");
  expect(readFileSync(join(dir, "new/note"), "utf8")).toBe("note");
});

test("a listed name too long for the disk does not block cleanup after a 404", async () => {
  const dir = folder();
  writeFileSync(join(dir, "extra"), "old");
  const endpoint = await serve([entry("x".repeat(300))], {});
  const logs = await run(endpoint, ["sync", ASSET, dir, "--delete"], true);
  expect(JSON.parse(logs[0])).toMatchObject({ unavailable: 1, deleted: 1 });
  expect(existsSync(join(dir, "extra"))).toBe(false);
});

test("after a 404 the next sync can create a listed folder where a file was", async () => {
  const dir = folder();
  writeFileSync(join(dir, "part"), "old");
  const bodies: Record<string, number | string> = { "part/note": 404 };
  const endpoint = await serve([entry("part/note")], bodies);
  const args = ["sync", ASSET, dir, "--delete"];
  expect(JSON.parse((await run(endpoint, args, true))[0])).toMatchObject({ unavailable: 1, deleted: 1 });
  bodies["part/note"] = "note";
  await run(endpoint, args);
  expect(readFileSync(join(dir, "part/note"), "utf8")).toBe("note");
});

test.each([
  ["file", "other/note", "through", ".", "link"],
  ["folder", "alias/../other", "through/", ".", "link/note"],
  ["destination", ".", "through/", "link", "note"],
])("sync keeps a chain of %s links", async (_, target, via, dest, path) => {
  const dir = folder();
  mkdirSync(join(dir, "inner"));
  mkdirSync(join(dir, "other"));
  symlinkSync("inner", join(dir, "alias"), "dir");
  symlinkSync(target, join(dir, "through"));
  symlinkSync(via, join(dir, "link"));
  writeFileSync(join(dir, "extra"), "old");
  expect((await syncDelete(join(dir, dest), path)).deleted).toBe(1);
  expect(readFileSync(join(dir, dest, path), "utf8")).toBe("note");
  expect(existsSync(join(dir, "extra"))).toBe(false);
});

test.for([["same", "same"], ["Note", "note"], ["café", "cafe\u0301"], ["cycle", "cycle"]])("sync keeps an unresolved %s listed as %s", async ([disk, listed], ctx) => {
  const dir = folder();
  symlinkSync(disk === "cycle" ? "cycle" : "missing", join(dir, disk));
  if (!lstatSync(join(dir, listed), { throwIfNoEntry: false })) ctx.skip("This filesystem distinguishes the two names");
  const endpoint = await serve([entry(listed)], {});
  await run(endpoint, ["sync", ASSET, dir, "--delete"]);
  expect(lstatSync(join(dir, disk)).isSymbolicLink()).toBe(true);
});

test("sync keeps unlisted links but removes unlisted files, including link targets", async () => {
  const dir = folder();
  const outside = folder();
  writeFileSync(join(outside, "extra"), "keep");
  writeFileSync(join(dir, "target"), "old");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub/extra"), "old");
  const links = { file: "target", folder: outside, dangling: "missing", a: "b", b: "a" };
  for (const [name, target] of Object.entries(links)) symlinkSync(target, join(dir, name));
  expect((await syncDelete(dir)).deleted).toBe(2);
  for (const name of Object.keys(links)) expect(lstatSync(join(dir, name)).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(outside, "extra"), "utf8")).toBe("keep");
  expect(existsSync(join(dir, "target"))).toBe(false);
  expect(existsSync(join(dir, "sub/extra"))).toBe(false);
});

test("sync keeps a hard link to a listed file and deletes a separate copy only with --delete", async () => {
  const dir = folder();
  writeFileSync(join(dir, "note"), "hello");
  linkSync(join(dir, "note"), join(dir, "alias"));
  writeFileSync(join(dir, "extra"), "hello");
  const endpoint = await serve([{ ...entry("note"), size: 5, hash: crc("3610a686") }], {});
  await sync(endpoint, dir);
  expect(existsSync(join(dir, "extra"))).toBe(true);
  await run(endpoint, ["sync", ASSET, dir, "--delete"]);
  expect(existsSync(join(dir, "extra"))).toBe(false);
  expect(readFileSync(join(dir, "note"), "utf8")).toBe("hello");
  expect(readFileSync(join(dir, "alias"), "utf8")).toBe("hello");
});

const permissionTest = test.skipIf(process.platform === "win32" || process.getuid?.() === 0);

permissionTest.each(["folder", "unlisted link", "listed link"])("cleanup with an unreadable %s", async kind => {
  const dir = folder();
  const locked = kind === "folder" ? join(dir, "z") : folder();
  if (kind === "folder") mkdirSync(locked);
  else symlinkSync(join(locked, "target"), join(dir, "link"));
  writeFileSync(join(locked, "target"), "keep");
  writeFileSync(join(dir, "extra"), "old");
  chmodSync(locked, 0);
  try {
    if (kind === "listed link") {
      const endpoint = await serve([entry("link")], {});
      await expect(run(endpoint, ["sync", ASSET, dir, "--delete"])).rejects.toMatchObject({ code: "EACCES" });
    } else if (kind === "folder") {
      await expect(syncDelete(dir)).rejects.toMatchObject({ code: "EACCES" });
    } else {
      expect((await syncDelete(dir)).deleted).toBe(1);
      expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
    }
    expect(existsSync(join(dir, "extra"))).toBe(kind !== "unlisted link");
  } finally {
    chmodSync(locked, 0o700);
  }
});

permissionTest.each([
  [undefined, "edit"], ["unknown:123", "edit"], ["md5:" + "A".repeat(32), "edit"], ["md5:abc", "edit"],
  ["md5:tag-2", "edit"], ["crc32:bad", "edit"], ["crc32:3610a686", "old"],
] as const)("sync replaces a write-only gzip entry with hash %s", async (hash, bytes) => {
  const dir = folder();
  const file = join(dir, "note");
  writeFileSync(file, bytes, { mode: 0o200 });
  const endpoint = await serve([{ ...entry("note"), contentEncoding: "gzip", hash }], { note: "note" });
  await sync(endpoint, dir);
  chmodSync(file, 0o600);
  expect(readFileSync(file, "utf8")).toBe("note");
});

test.for([["Note", "note"], ["café", "cafe\u0301"]])("sync respects equivalent file names %s and %s", async ([disk, listed], ctx) => {
  const dir = folder();
  writeFileSync(join(dir, disk), "edit");
  if (!existsSync(join(dir, listed))) ctx.skip("This filesystem distinguishes the two names");
  const result = await syncDelete(dir, listed);
  expect(readFileSync(join(dir, disk), "utf8")).toBe("note");
  expect(result.deleted).toBe(0);
});

test("sync replaces gzip bytes and skips the plain archive entry on the next run", async () => {
  const dir = folder();
  const plain = "a".repeat(23);
  const gzip = gzipSync(plain);
  const entry = (path: string, bytes: string | Buffer) => ({
    path, size: bytes.length, contentType: "text/plain", contentEncoding: "gzip",
    hash: "md5:" + createHash("md5").update(bytes).digest("hex"),
  });
  writeFileSync(join(dir, "single"), gzip);
  writeFileSync(join(dir, "raw"), gzip);
  const near = Buffer.from([0x1f, 0x8b, 0x00]);
  writeFileSync(join(dir, "near"), near);
  const raw = { ...entry("raw", gzip), contentEncoding: undefined };
  const endpoint = await serve([entry("single", gzip), entry("archive", plain), raw, entry("near", near)], { single: plain, archive: plain });
  await sync(endpoint, dir);
  expect(readFileSync(join(dir, "single"), "utf8")).toBe(plain);
  expect(JSON.parse((await sync(endpoint, dir, true))[0])).toMatchObject({ downloaded: 1, skipped: 3, unavailable: 0 });
});

test("sync skips a downloaded gzip tile but replaces stored copies of tiles and single files", async () => {
  const dir = folder();
  const plain = Buffer.from("tile".repeat(300));
  const tile = gzipSync(plain, { level: 0 });
  const stored = gzipSync(tile);
  const listing = (path: string, bytes: Buffer, md5: Buffer) => ({
    ...entry(path), size: tile.length, contentEncoding: "gzip", integrity: "verified" as const,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    hash: "md5:" + createHash("md5").update(md5).digest("hex"),
  });
  const endpoint = await serve([listing("map.pbf", stored, tile), listing("single", tile, tile)], { "map.pbf": tile, single: plain });
  const localTile = join(dir, "map.pbf");
  const single = join(dir, "single");
  writeFileSync(localTile, stored);
  writeFileSync(single, tile);
  expect(JSON.parse((await sync(endpoint, dir, true))[0])).toMatchObject({ downloaded: 2, skipped: 0 });
  expect(readFileSync(localTile)).toEqual(tile);
  expect(readFileSync(single)).toEqual(plain);
  expect(JSON.parse((await sync(endpoint, dir, true))[0])).toMatchObject({ downloaded: 1, skipped: 1 });
});
