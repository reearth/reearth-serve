import { EventEmitter } from "node:events";
import type { HttpBindings } from "@hono/node-server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { writeZip } from "../../adapters/memory/zip";
import { createArchiveCache, type ArchiveCache } from "../../core/archive";
import type { FileStorage } from "../../core/asset/repository";
import { buildNodeRuntime } from "./deps";
import { createNodeHandler } from "./index";

const ENTRIES = 30_000;
/** On the index page that the listing reads next, after the first chunk of its answer. */
const SHARED_ENTRY = "d/011000.txt";

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

type Edit = (chunk: Uint8Array) => Uint8Array;

/** `inner`, whose bodies wait for `open` once `hold` was called, and then pass through `edit`. */
function gated(inner: FileStorage) {
  let gate: { opened: Promise<void>; started: () => void; edit: Edit } | null = null;
  const storage: FileStorage = {
    put: (...args) => inner.put(...args),
    digest: (...args) => inner.digest(...args),
    head: (key) => inner.head(key),
    delete: (key) => inner.delete(key),
    list: (...args) => inner.list(...args),
    async get(...args) {
      const file = await inner.get(...args);
      const held = gate;
      if (!file || !held) return file;
      const reader = file.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          held.started();
          await held.opened;
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(held.edit(value));
        },
        cancel: (reason) => reader.cancel(reason),
      }, { highWaterMark: 0 });
      return { ...file, body };
    },
  };
  const hold = (edit: Edit) => {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const reading = new Promise<void>((started) => (gate = { opened, started, edit }));
    return { reading, open: () => ((gate = null), open()) };
  };
  return { storage, hold };
}

async function leaveDuringAnIndexRead(edit: Edit) {
  const runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", BASE_URL: "http://localhost" });
  const zip = writeZip(Array.from({ length: ENTRIES }, (_, i) => ({ name: `d/${String(i).padStart(6, "0")}.txt`, data: new TextEncoder().encode(`${i}`) })));
  const cache = createArchiveCache();
  const distrusted: string[] = [];
  const archives: ArchiveCache = { ...cache, distrust: (key, because) => (distrusted.push(key), cache.distrust(key, because)) };
  const { storage, hold } = gated(runtime.deps.storage);
  const handler = createNodeHandler({ ...runtime, deps: { ...runtime.deps, archives, storage } });

  const uploaded = await handler(new Request("http://localhost/api/v1/assets", {
    method: "POST",
    headers: { "X-Filename": "a.zip", "Content-Length": String(zip.byteLength) },
    body: zip as BodyInit,
  }));
  expect(uploaded.status).toBe(201);
  const { asset } = (await uploaded.json()) as { asset: { id: string } };

  const outgoing = new EventEmitter();
  const env = { outgoing, incoming: { socket: { remoteAddress: "127.0.0.1" } } } as unknown as HttpBindings;
  const headers = { "X-Session-Id": uploaded.headers.get("X-Session-Id")! };
  const listing = await handler(new Request(`http://localhost/api/v1/assets/${asset.id}/files`, { headers }), env);
  expect(listing.status).toBe(200);
  const reader = listing.body!.getReader();
  await reader.read();

  const { reading, open } = hold(edit);
  const rest = reader.read().catch(() => {});
  await reading;
  const other = handler(new Request(`http://localhost/files/${asset.id}/${SHARED_ENTRY}`));
  await new Promise((resolve) => setTimeout(resolve, 50));
  outgoing.emit("close");
  // The files of the listing are released a turn after `close`, while the page is still being read.
  await new Promise((resolve) => setTimeout(resolve, 50));
  open();
  const answer = await other;
  await rest;
  return { distrusted, status: answer.status, text: await answer.text() };
}

test("a client that leaves during a listing does not discredit the index another request reads", async () => {
  expect(await leaveDuringAnIndexRead((chunk) => chunk)).toEqual({ distrusted: [], status: 200, text: "11000" });
}, 60_000);

test("an index page that really is damaged is still not trusted", async () => {
  const damage: Edit = (chunk) => chunk.map((byte, i) => (i === 0 ? byte ^ 0xff : byte));
  const { distrusted, status, text } = await leaveDuringAnIndexRead(damage);
  expect(new Set(distrusted).size).toBe(1);
  expect({ status, text }).toEqual({ status: 200, text: "11000" });
}, 60_000);
