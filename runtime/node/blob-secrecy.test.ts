// One scope never learns what another one holds (ADR-017 §4). The same script
// runs in two worlds: in one, somebody else has already stored exactly these
// bytes; in the other, bytes of the same size that differ. Everything the
// script sees, and every call it causes to the store and the ledger, must be equal.
import { createHash } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { createApp } from "../../core/app";
import type { MemoryFileStorage } from "../../adapters/memory/storage";
import { writeZip } from "../../adapters/memory/zip";
import { runCron } from "./cron";
import { buildNodeRuntime } from "./deps";

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const bytes = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);

const TEXT = bytes("the content under test\n".repeat(40));
// Its directory is over 1 MiB, so it gets a container index.
const ZIP = new Uint8Array(writeZip([
  { name: "index.html", data: bytes("<h1>one</h1>") },
  { name: "data/a.json", data: bytes('{"a":1}') },
  ...Array.from({ length: 10_000 }, (_, i) => ({ name: `tiles/${String(i).padStart(8, "0")}/${"n".repeat(64)}`, data: new Uint8Array(0) })),
]));
/** Bytes of the same length with another hash. */
const unlike = (body: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(body).map((b, i) => (i === body.length - 1 ? b ^ 1 : b));

// Entity tags look like IDs, but must be the same in both worlds.
const TAGS = new Set([TEXT, ZIP].map((body) => createHash("md5").update(body).digest("hex")));

/** Replaces IDs by the order they appear in, and times by a placeholder, so two runs can be compared. */
function normaliser() {
  const seen = new Map<string, string>();
  return (text: string) => text
    .replace(/(?<![0-9a-f])(?:[0-9a-f]{32}|[0-9a-f]{16}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-f])/g, (id) => {
      if (TAGS.has(id)) return id;
      if (!seen.has(id)) seen.set(id, `<id ${seen.size}>`);
      return seen.get(id)!;
    })
    .replace(/(?<!\d)1[5-9]\d{8}(?:\d{3})?(?!\d)/g, "<time>")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")
    .replace(/\w{3}, \d\d \w{3} \d{4} [\d:]+ GMT/g, "<time>");
}

/** What the uploader sees and causes, line by line, given what somebody else has stored. */
async function observe(elsewhere: "the same bytes" | "other bytes", blobStorage: "true" | "false", holder: "somebody else" | "the uploader" = "somebody else"): Promise<string[]> {
  const runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", BLOB_STORAGE_ENABLED: blobStorage });
  const { deps } = runtime;
  const storage = deps.storage as MemoryFileStorage;
  deps.presignedUrls = {
    generatePutUrl: async (key) => ({ url: `https://store.example/${key}`, headers: {} }),
    createMultipartUpload: async () => "mp-1",
    generateUploadPartUrl: async (key, _id, part) => `https://store.example/${key}?part=${part}`,
    completeMultipartUpload: async () => {},
    abortMultipartUpload: async () => {},
  };
  const app = createApp(deps);
  let sessionId = "";
  const call = async (method: string, path: string, body?: Uint8Array<ArrayBuffer> | object, headers: Record<string, string> = {}) => {
    const raw = body instanceof Uint8Array;
    const res = await app.fetch(new Request(`http://localhost${path}`, {
      method,
      ...(body && { body: raw ? body : JSON.stringify(body) }),
      headers: {
        ...(raw ? { "Content-Length": String(body.byteLength), "Content-Type": "text/plain" } : body && { "Content-Type": "application/json" }),
        ...(sessionId && { "X-Session-Id": sessionId }),
        ...headers,
      },
    }));
    sessionId ||= res.headers.get("X-Session-Id") ?? "";
    return res;
  };
  const upload = (path: string, body: Uint8Array<ArrayBuffer>, name: string, declared = sha256(body)) =>
    call("POST", path, body, { "X-Filename": name, "X-Content-SHA256": declared });

  for (const [name, body] of [["a.txt", TEXT], ["site.zip", ZIP]] as const) {
    expect((await upload("/api/v1/assets", elsewhere === "the same bytes" ? body : unlike(body), name)).status).toBe(201);
  }
  await runCron(runtime);
  if (holder === "somebody else") sessionId = "";
  expect((await upload("/api/v1/assets", bytes("first"), "first.txt")).status).toBe(201);

  const log: string[] = [];
  let watching = true;
  const normal = normaliser();
  for (const [name, port] of [["store", storage], ["ledger", deps.blobRefs]] as const) {
    for (const method of Object.getOwnPropertyNames(Object.getPrototypeOf(port)).filter((m) => m !== "constructor")) {
      const target = port as unknown as Record<string, (...args: unknown[]) => unknown>;
      if (typeof target[method] !== "function") continue;
      const real = target[method].bind(port);
      vi.spyOn(target, method).mockImplementation((...args) => {
        if (watching) log.push(normal(`${name} ${method} ${JSON.stringify(args.filter((a) => !(a instanceof ReadableStream)))}`));
        return real(...args);
      });
    }
  }
  const see = async (what: string, status: number, pending: Promise<Response>) => {
    const res = await pending;
    expect(res.status, what).toBe(status);
    const body = await res.clone().text();
    // A failing comparison prints the log, so an archive is named by its hash.
    const text = body.includes("\0") ? sha256(bytes(body)) : body;
    log.push(normal(`${what}: ${res.status} ${JSON.stringify([...res.headers].sort())} ${text}`));
    return res;
  };
  const idOf = async (res: Response) => ((await res.json()) as { asset: { id: string } }).asset.id;

  const text = await idOf(await see("upload", 201, upload("/api/v1/assets", TEXT, "a.txt")));
  const site = await idOf(await see("upload an archive", 201, upload("/api/v1/assets", ZIP, "site.zip")));
  await see("upload with a wrong hash", 422, upload("/api/v1/assets", unlike(TEXT), "a.txt", sha256(TEXT)));
  await see("claim by hash alone", 422, upload("/api/v1/assets", new Uint8Array(0), "a.txt", sha256(TEXT)));
  await see("new version", 201, upload(`/api/v1/assets/${text}`, TEXT, "a.txt"));

  const session = await see("session", 201, call("POST", "/api/v1/assets/uploads", {
    filename: "a.txt", contentType: "text/plain", size: TEXT.byteLength, sha256: sha256(TEXT), contentEncoding: "identity",
  }));
  const { url, uploadId } = (await session.json()) as { url: string; uploadId: string };
  await storage.put(new URL(url).pathname.slice(1), new Blob([TEXT]).stream(), "text/plain", TEXT.byteLength, { sha256: sha256(TEXT) });
  const complete = await see("complete", 201, call("POST", `/api/v1/assets/uploads/${uploadId}/complete`));
  const presigned = await idOf(complete);

  // The cron works on everybody's objects, and no uploader sees its calls.
  watching = false;
  await runCron(runtime);
  watching = true;
  for (const path of [`${text}/a.txt`, `${presigned}/a.txt`, `${site}/site.zip`, `${site}/index.html`, `${site}/data/a.json`]) {
    await see("get", 200, call("GET", `/files/${path}`));
    await see("range", 206, call("GET", `/files/${path}`, undefined, { Range: "bytes=2-5" }));
  }
  for (const id of [text, presigned, site]) await see("asset", 200, call("GET", `/api/v1/assets/${id}`));
  await see("files", 200, call("GET", `/api/v1/assets/${site}/files`));
  await see("jobs", 200, call("GET", "/api/v1/jobs"));
  await see("delete", 204, call("DELETE", `/api/v1/assets/${text}`));
  await see("get after delete", 404, call("GET", `/files/${text}/a.txt`));
  return log;
}

describe.each(["true", "false"] as const)("BLOB_STORAGE_ENABLED=%s", (blobStorage) => {
  test("nothing an uploader sees or causes tells whether another scope holds the same bytes", async () => {
    const held = await observe("the same bytes", blobStorage);
    const fresh = await observe("other bytes", blobStorage);
    expect(held).toEqual(fresh);
    expect(held.filter((line) => line.startsWith("store put"))).not.toHaveLength(0);
    expect(held.join("\n")).toContain([...TAGS][0]);
  });
});

// Inside one scope the bytes are shared, so the calls differ: a held body is
// read and not written. The answers must not (ADR-017 §4).
test("no answer tells an uploader that the scope held the bytes already", async () => {
  const answers = async (elsewhere: "the same bytes" | "other bytes") => {
    const lines = (await observe(elsewhere, "true", "the uploader")).filter((line) => !/^(store|ledger) /.test(line));
    // The calls left out had IDs too, so number again by first appearance.
    const order = new Map<string, string>();
    return lines.map((line) => line.replace(/<id \d+>/g, (id) => {
      if (!order.has(id)) order.set(id, `<${order.size}>`);
      return order.get(id)!;
    }));
  };
  const held = await answers("the same bytes");
  expect(held).toEqual(await answers("other bytes"));
  expect(held.join("\n")).toContain('"index":"container.v1"');
  // Numbered IDs would hide a key that two rows share.
  expect(held.join("\n")).not.toContain("blobs/");
});
