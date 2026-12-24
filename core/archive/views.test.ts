import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { buildView, type ArchiveSource } from "./reader";
import { writeZip } from "../../adapters/memory/zip";
import type { ListQuery, TableView } from "./views";

const FIXTURES = new URL("../../scripts/fixtures/zip/data/", import.meta.url);

async function bothViews(bytes: Uint8Array, filename: string): Promise<[TableView, TableView]> {
  const storage = new MemoryFileStorage();
  const source: ArchiveSource = { key: filename, size: bytes.byteLength, filename };
  await storage.put(source.key, new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
  const memory = await buildView(storage, source, () => {});
  const scan = await buildView(storage, source, () => {}, 0);
  if (!memory.ok || !scan.ok) throw new Error("fixture did not open");
  return [memory.view, scan.view];
}

async function walk(view: TableView, query: Omit<ListQuery, "after">) {
  const pages = [];
  let after = "";
  for (;;) {
    const page = await view.list({ ...query, after });
    pages.push(page);
    if (page.next === undefined) return pages;
    after = page.next;
  }
}

const QUERIES: Omit<ListQuery, "after">[] = [
  { prefix: "", delimiter: "", limit: 1 },
  { prefix: "", delimiter: "", limit: 1000 },
  { prefix: "", delimiter: "/", limit: 1 },
  { prefix: "", delimiter: "/", limit: 3 },
  { prefix: "a/", delimiter: "/", limit: 2 },
  { prefix: "d00", delimiter: "/", limit: 2 },
  { prefix: "日本語/", delimiter: "/", limit: 1 },
];

const archives: [string, Uint8Array][] = [
  ...readdirSync(FIXTURES)
    .filter((f) => f.endsWith(".zip"))
    .map((f) => [f, new Uint8Array(readFileSync(new URL(f, FIXTURES)))] as [string, Uint8Array]),
  [
    "nested.zip",
    writeZip(
      Array.from({ length: 300 }, (_, i) => ({
        name: `d${String(i % 7).padStart(3, "0")}/${i % 3 ? "x/" : ""}f${String(i).padStart(5, "0")}.txt`,
        data: new Uint8Array([i & 0xff]),
      })),
    ),
  ],
];

describe("ScanView answers exactly what MemoryView answers", () => {
  test.each(archives)("%s", async (filename, bytes) => {
    const [memory, scan] = await bothViews(bytes, filename);
    expect(scan.rootPrefix).toBe(memory.rootPrefix);
    for (const query of QUERIES) {
      expect(await walk(scan, query)).toEqual(await walk(memory, query));
    }
    const first = (await memory.list({ prefix: "", delimiter: "", after: "", limit: 1 })).entries[0];
    if (first) expect(await scan.find(first.path)).toEqual(await memory.find(first.path));
    expect(await scan.find("no/such/entry")).toBeNull();
  });
});

async function walkFrom(view: TableView, query: Omit<ListQuery, "after">, after: string) {
  const pages = [];
  for (;;) {
    const page = await view.list({ ...query, after });
    pages.push(page);
    if (page.next === undefined) return pages;
    after = page.next;
  }
}

test("ScanView matches MemoryView over random names, delimiters, limits and starting keys", async () => {
  let seed = 12345;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const alphabet = ["a", "b", "/", ".", "-", "｡", "😀", "é", "z", "0"];
  const names = new Set<string>();
  while (names.size < 300) {
    const name = Array.from({ length: 1 + random(6) }, () => alphabet[random(alphabet.length)]).join("");
    if (name.split("/").every((s) => s !== "" && s !== "." && s !== "..")) names.add(name);
  }
  const list = [...names];
  const [memory, scan] = await bothViews(writeZip(list.map((name, i) => ({ name, data: new Uint8Array([i & 0xff]) }))), "fuzz.zip");
  const pick = () => Array.from(list[random(list.length)]);
  for (let t = 0; t < 400; t++) {
    const query = {
      prefix: random(3) === 0 ? "" : pick().slice(0, 1 + random(2)).join(""),
      delimiter: ["", "/", ".", "😀"][random(4)],
      limit: [3, 7, 50][random(3)],
    };
    const after = random(2) ? "" : pick().slice(0, 1 + random(4)).join("");
    expect(await walkFrom(scan, query, after), JSON.stringify({ ...query, after })).toEqual(await walkFrom(memory, query, after));
  }
}, 60_000);

test("ScanView matches MemoryView once it holds more candidates than it keeps", async () => {
  const names = Array.from({ length: 3000 }, (_, i) => `${["b", "a", "c"][i % 3]}/${(i * 7919) % 3000}${i % 5 ? "/x" : ""}.t`);
  const [memory, scan] = await bothViews(writeZip(names.map((name, i) => ({ name, data: new Uint8Array([i & 0xff]) }))), "many.zip");
  for (const query of [{ prefix: "", delimiter: "", limit: 3 }, { prefix: "a/", delimiter: "/", limit: 5 }, { prefix: "", delimiter: "/", limit: 1 }]) {
    for (const after of ["", "a/1", "b/2999.t", "c/"]) {
      expect(await scan.list({ ...query, after })).toEqual(await memory.list({ ...query, after }));
    }
  }
});

test("a listing whose signal aborts reads no further, and does not pass for a changed archive", async () => {
  const bytes = writeZip(Array.from({ length: 5000 }, (_, i) => ({ name: `d/${String(i).padStart(6, "0")}.txt`, data: new Uint8Array([1]) })));
  const inner = new MemoryFileStorage();
  await inner.put("a.zip", new Blob([bytes as BlobPart]).stream(), "application/zip", bytes.byteLength);
  const left = new AbortController();
  let pieces = 0;
  let cancelled = false;
  let scanning = false;
  const get = inner.get.bind(inner);
  inner.get = async (...args) => {
    const file = await get(...args);
    if (!file || !scanning) return file;
    const content = new Uint8Array(await new Response(file.body).arrayBuffer());
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pieces === 1) left.abort();
        controller.enqueue(content.slice(pieces * 4096, ++pieces * 4096));
        if (pieces * 4096 >= content.byteLength) controller.close();
      },
      cancel: () => void (cancelled = true),
    }, { highWaterMark: 0 });
    return { ...file, body };
  };
  const onStale = vi.fn();
  const scan = await buildView(inner, { key: "a.zip", size: bytes.byteLength, filename: "a.zip" }, onStale, 0);
  if (!scan.ok) throw new Error(scan.reason);
  scanning = true;
  await expect(scan.view.list({ prefix: "", delimiter: "", after: "", limit: 1000, signal: left.signal })).rejects.toThrow("aborted");
  expect({ pieces, cancelled }).toEqual({ pieces: 2, cancelled: true });
  expect(onStale).not.toHaveBeenCalled();
});
