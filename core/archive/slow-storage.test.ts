import { expect, test } from "vitest";
import { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip } from "../../adapters/memory/zip";
import type { FileStorage } from "../asset/repository";
import { createArchiveCache, openArchive } from "./index";

const SILENCE_MS = 400;
const STEP_MS = 60;
const STEPS = 10;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function trickle(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const step = Math.ceil(bytes.byteLength / STEPS);
  let at = 0;
  return new ReadableStream({
    async pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      await pause(STEP_MS);
      controller.enqueue(bytes.slice(at, (at += step)));
    },
  });
}

/** Answers `get` after `answerMs`, then sends the body in one piece or in slow steps. */
async function slowStore(zip: Uint8Array, answerMs: number, steps: boolean) {
  const memory = new MemoryFileStorage();
  await memory.put("a.zip", new Blob([zip as BlobPart]).stream(), "application/zip", zip.byteLength);
  const seen = { reads: 0, cancelled: 0 };
  const storage: FileStorage = {
    put: (...a) => memory.put(...a),
    head: (k) => memory.head(k),
    delete: (k) => memory.delete(k),
    list: (p, o) => memory.list(p, o),
    get: async (key, range) => {
      seen.reads++;
      await pause(answerMs);
      const file = await memory.get(key, range);
      if (!file) return null;
      const bytes = new Uint8Array(await new Response(file.body).arrayBuffer());
      const whole = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
        cancel() {
          seen.cancelled++;
        },
      }, { highWaterMark: 0 });
      return { ...file, body: steps ? trickle(bytes) : whole };
    },
  };
  return { storage, seen, source: { key: "a.zip", size: zip.byteLength, filename: "a.zip" } };
}

const padded = (entries: number, commentPadding: number) =>
  writeZip(Array.from({ length: entries }, (_, i) => ({ name: `f${i}.txt`, data: new Uint8Array(1), commentPadding })));
const HELD = padded(300, 5000);
const STREAMED = padded(200, 60_000);

test.each([
  ["a directory held in memory, in slow steps", HELD, 0, true, 2],
  ["a directory held in memory, each answer slow", HELD, 250, false, 2],
  ["a directory over 8 MiB, in slow steps", STREAMED, 0, true, 3],
  ["a directory over 8 MiB, each answer slow", STREAMED, 250, false, 3],
])("%s: storage is read once, however many requests wait", async (_, zip, answerMs, steps, reads) => {
  const { storage, seen, source } = await slowStore(zip, answerMs, steps);
  const deps = { storage, archives: createArchiveCache({ silenceMs: SILENCE_MS }) };
  const opened = await Promise.all(Array.from({ length: 20 }, () => openArchive(deps, source)));
  expect(opened.every((o) => o.ok)).toBe(true);
  expect(seen.reads).toBe(reads);
}, 30_000);

test("a build that was taken over lets go of the answer it was waiting for", async () => {
  const { storage, seen, source } = await slowStore(HELD, 150, false);
  const deps = { storage, archives: createArchiveCache({ silenceMs: 100 }) };
  const opened = await Promise.all([openArchive(deps, source), openArchive(deps, source)]);
  expect(opened.every((o) => o.ok)).toBe(true);
  expect(seen.cancelled).toBeGreaterThan(0);
}, 30_000);
