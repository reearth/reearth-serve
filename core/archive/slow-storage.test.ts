import { expect, test } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip } from "../../adapters/memory/zip";
import type { FileStorage } from "../asset/repository";
import { createArchiveCache, openArchive } from "./index";

const CHUNKS = 10;
const CHUNK_MS = 60;
const SILENCE_MS = 300;

function trickle(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const step = Math.ceil(bytes.byteLength / CHUNKS);
  let at = 0;
  return new ReadableStream({
    async pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      await new Promise((r) => setTimeout(r, CHUNK_MS));
      controller.enqueue(bytes.slice(at, (at += step)));
    },
  });
}

test("storage that answers slowly but steadily is read once, however many requests wait", async () => {
  const zip = writeZip(Array.from({ length: 300 }, (_, i) => ({ name: `f${i}.txt`, data: new Uint8Array(1), commentPadding: 5000 })));
  const memory = new MemoryFileStorage();
  await memory.put("a.zip", new Blob([zip as BlobPart]).stream(), "application/zip", zip.byteLength);
  let reads = 0;
  const storage: FileStorage = {
    put: (...a) => memory.put(...a),
    head: (k) => memory.head(k),
    delete: (k) => memory.delete(k),
    list: (p, o) => memory.list(p, o),
    get: async (key, range) => {
      reads++;
      const file = await memory.get(key, range);
      return file && { ...file, body: trickle(new Uint8Array(await new Response(file.body).arrayBuffer())) };
    },
  };
  const source = { key: "a.zip", size: zip.byteLength, filename: "a.zip" };

  await openArchive({ storage, archives: createArchiveCache() }, source);
  const once = reads;
  expect(once).toBeGreaterThan(1);
  reads = 0;

  const deps = { storage, archives: createArchiveCache({ silenceMs: SILENCE_MS }) };
  const opened = await Promise.all(Array.from({ length: 20 }, () => openArchive(deps, source)));
  expect(opened.every((o) => o.ok)).toBe(true);
  expect(reads).toBe(once);
}, 20_000);
