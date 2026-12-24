import { expect, test } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip } from "../../adapters/memory/zip";
import type { FileStorage } from "../asset/repository";
import { createArchiveCache, openArchive } from "./index";

const SILENCE_MS = 100;

test.each([
  ["held in memory", 300, 5000, 2],
  ["over 8 MiB, read as a stream", 200, 60_000, 3],
])("a directory %s: storage slower than the wait is read once, however many requests wait", async (_, entries, commentPadding, expected) => {
  const zip = writeZip(Array.from({ length: entries }, (_, i) => ({ name: `f${i}.txt`, data: new Uint8Array(1), commentPadding })));
  const memory = new MemoryFileStorage();
  await memory.put("a.zip", new Blob([zip as BlobPart]).stream(), "application/zip", zip.byteLength);
  let reads = 0;
  const storage: FileStorage = {
    put: (...a) => memory.put(...a),
    digest: (b, n) => memory.digest(b, n),
    head: (k) => memory.head(k),
    delete: (k) => memory.delete(k),
    list: (p, o) => memory.list(p, o),
    get: async (key, range) => {
      reads++;
      await new Promise((r) => setTimeout(r, SILENCE_MS * 4));
      return memory.get(key, range);
    },
  };
  const deps = { storage, archives: createArchiveCache({ silenceMs: SILENCE_MS }) };
  const opened = await Promise.all(Array.from({ length: 20 }, () => openArchive(deps, { key: "a.zip", size: zip.byteLength, filename: "a.zip" })));
  expect(opened.every((o) => o.ok)).toBe(true);
  expect(reads).toBe(expected);
}, 30_000);
