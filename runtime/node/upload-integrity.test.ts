import { expectProblem } from "../../core/errors.testing";
// Upload integrity end to end through the real routes, SQLite stores (with
// migration 0012) and the in-memory object store (ADR-017 §1–§2, phase P1a).
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, test } from "vitest";
import { createApp } from "../../core/app";
import { createSqliteClient, DOMAIN_MIGRATIONS, NODE_MIGRATIONS } from "../../adapters/memory/sqlite-node";
import { zipOf } from "../../adapters/memory/mount-fixture";
import type { MemoryFileStorage } from "../../adapters/memory/storage";
import type { SqlClient } from "../../core/sql/port";
import { buildNodeRuntime, type NodeRuntime } from "./deps";

let sql: SqlClient;
let runtime: NodeRuntime;
let app: ReturnType<typeof createApp>;
let sessionId: string;

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const bytes = (s: string) => new TextEncoder().encode(s);

async function upload(path: string, body: Uint8Array, filename: string, headers: Record<string, string> = {}): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`, {
    method: "POST",
    body: body as BodyInit,
    headers: {
      "Content-Type": "text/plain",
      "Content-Length": String(body.byteLength),
      "X-Filename": filename,
      ...(sessionId && { "X-Session-Id": sessionId }),
      ...headers,
    },
  }));
}

async function get(path: string): Promise<Response> {
  return app.fetch(new Request(`http://localhost${path}`, { headers: sessionId ? { "X-Session-Id": sessionId } : {} }));
}

const storage = () => runtime.deps.storage as MemoryFileStorage;

async function assetCount(): Promise<number> {
  return (await runtime.deps.metadata.list({ scope: { kind: "session", sessionId } })).items.length;
}

beforeEach(async () => {
  sql = createSqliteClient(undefined, [DOMAIN_MIGRATIONS, NODE_MIGRATIONS]);
  runtime = buildNodeRuntime({ ANONYMOUS_UPLOAD_ENABLED: "true", BLOB_STORAGE_ENABLED: "true" }, sql);
  app = createApp(runtime.deps);
  sessionId = "";
  // Mint a session so later uploads and reads share one scope.
  const first = await upload("/api/v1/assets", bytes("seed"), "seed.txt");
  expect(first.status).toBe(201);
  sessionId = first.headers.get("X-Session-Id")!;
});

test.each([
  ["X-Filename", "invalid_type", { "Content-Length": "1" }, "x"],
  ["X-Filename", "invalid_format", { "X-Filename": "../a", "Content-Length": "1" }, "x"],
  ["Content-Length", "invalid_type", { "X-Filename": "a" }, "x"],
  ["Content-Length", "invalid_format", { "X-Filename": "a", "Content-Length": "bad" }, "x"],
  ["Content-Length", "invalid_format", { "X-Filename": "a", "Content-Length": "-1" }, "x"],
  ["Content-Length", "invalid_format", { "X-Filename": "a", "Content-Length": "0" }, "x"],
  ["body", "invalid_type", { "X-Filename": "a", "Content-Length": "1" }, undefined],
] as const)("%s identifies the field and reports %s for %j", async (field, code, headers, body) => {
  const res = await app.request("/api/v1/assets", { method: "POST", headers, body });
  const problem = await expectProblem(res, 400, "invalid_request", field);
  expect(problem).toMatchObject({ errors: [{ code }] });
});

describe("X-Filename on direct uploads", () => {
  test.each([
    ["%E6%9D%B1%e4%ba%ac.txt", "東京.txt"], ["100%25.txt", "100%.txt"], ["a%2520b.txt", "a%20b.txt"],
    ["a%20b.txt", "a b.txt"], ["a b.txt", "a b.txt"], ["a+b.txt", "a+b.txt"], ["%20edge%20", " edge "],
    ["%252F", "%2F"], ["%E2%80%8Fname.txt", "\u200fname.txt"], ["a%23%3F.txt", "a#?.txt"],
    ["x".repeat(255), "x".repeat(255)], ["%E6%9D%B1".repeat(255), "東".repeat(255)],
  ])("stores the filename after one decode (case %#)", async (header, name) => {
    const created = await upload("/api/v1/assets", bytes("first"), header);
    expect(created.status).toBe(201);
    const { asset, url } = await created.json() as { asset: { id: string; filename: string }; url: string };
    const next = await upload(`/api/v1/assets/${asset.id}`, bytes("next"), header);
    expect(next.status).toBe(201);
    const { version, url: nextUrl } = await next.json() as { version: { id: string; filename: string }; url: string };
    expect([asset.filename, version.filename], header).toEqual([name, name]);
    const root = `assets/${asset.id}`;
    const { keys } = await storage().list(root + "/");
    expect(keys).toContain(`${root}/${name}`);
    expect(keys).toContain(`${root}/v/${version.id}/${name}`);
    const path = `/files/${asset.id}/${encodeURIComponent(name)}`;
    for (const link of [url, nextUrl]) expect(new URL(link).pathname).toBe(path);
    if (name === "%2F") expect((await get(path)).status).toBe(400);
    const file = await get(name === "%2F" ? `/files/${asset.id}` : path);
    expect(file.headers.get("Content-Disposition")).toContain(`filename="${encodeURIComponent(name)}"`);
    expect(await file.text()).toBe("next");
  });

  test("rejects malformed encodings and unsafe decoded names before storing bytes", async () => {
    const { asset } = await (await upload("/api/v1/assets", bytes("first"), "one.txt")).json() as { asset: { id: string } };
    const before = storage().size;
    const invalid = [
      "", "%", "a%2", "100%.txt", "%C0%AF", "%ED%A0%80", "raw\x80", "raw\xff", "%00", "%0a", "%7F",
      "..%2Fx", "a%2fb", "a%5Cb", "%2e", "%2e%2E", "a".repeat(256), "%C3%A9".repeat(256),
    ];
    for (const path of ["/api/v1/assets", `/api/v1/assets/${asset.id}`]) {
      for (const header of invalid) {
        const res = await upload(path, bytes("x"), header);
        expect(res.status, header).toBe(400);
        const problem = await expectProblem(res, 400, "invalid_request", "X-Filename");
        expect(problem).toMatchObject({ errors: [{ code: header ? "invalid_format" : "invalid_type" }] });
      }
    }
    expect(storage().size).toBe(before);
  });
});

describe.each(["asset", "version"] as const)("X-Original-Size and Content-Encoding on a direct upload of a new %s", (kind) => {
  const plain = "text ".repeat(100);
  const gzip = new Uint8Array(gzipSync(plain));
  let path: string;

  beforeEach(async () => {
    const { asset } = await (await upload("/api/v1/assets", bytes("first"), "a.txt")).json() as { asset: { id: string } };
    path = kind === "asset" ? "/api/v1/assets" : `/api/v1/assets/${asset.id}`;
  });

  /** Everything the server keeps except files is in this database. */
  const rowsWritten = async () => (await sql.execute("SELECT total_changes() AS n")).rows[0].n;

  async function send(headers: Record<string, string>, body = gzip) {
    let read = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { read = true; controller.enqueue(body); controller.close(); },
    }, { highWaterMark: 0 });
    const before = [storage().size, await rowsWritten()];
    const res = await app.fetch(new Request(`http://localhost${path}`, {
      method: "POST", body: stream, duplex: "half",
      headers: {
        "Content-Type": "text/plain", "Content-Length": String(body.length), "X-Filename": "a.txt",
        ...(kind === "version" && { "X-Session-Id": sessionId }), ...headers,
      },
    } as RequestInit));
    const [size, rows] = [storage().size, await rowsWritten()];
    return { res, touched: { read, stored: size !== before[0], rows: rows !== before[1] } };
  }

  const NOTHING = { read: false, stored: false, rows: false };
  const EVERYTHING = { read: true, stored: true, rows: true };

  async function accepted(headers: Record<string, string>, body?: Uint8Array<ArrayBuffer>) {
    const { res, touched } = await send(headers, body);
    expect(res.status).toBe(201);
    expect(touched).toEqual(EVERYTHING);
    const result = await res.json() as Record<"asset" | "version", { contentEncoding?: string; originalSize?: number }> & { url: string };
    const file = await app.request(result.url, { headers: { "Accept-Encoding": "identity" } });
    expect(await file.text()).toBe(plain);
    return result[kind];
  }

  test.each(["123abc", "-1", "+5", "1.5", "1e3", "500, 500", "9007199254740992", "9223372036854775808"])(
    "refuses X-Original-Size %s before reading the file", async (size) => {
      const { res, touched } = await send({ "Content-Encoding": "gzip", "X-Original-Size": size });
      expect(touched).toEqual(NOTHING);
      expect(res.headers.has("X-Session-Id")).toBe(false);
      const problem = await expectProblem(res, 400, "invalid_request", "X-Original-Size");
      expect(problem).toMatchObject({ errors: [{ code: "invalid_format" }] });
      expect(JSON.stringify(problem)).not.toContain(size);
    });

  test("checks X-Original-Size without Content-Encoding too", async () => {
    const { res, touched } = await send({ "X-Original-Size": "123abc" });
    expect(touched).toEqual(NOTHING);
    await expectProblem(res, 400, "invalid_request", "X-Original-Size");
  });

  test.each([
    ["500", 500], ["9007199254740991", Number.MAX_SAFE_INTEGER], ["0", undefined], ["", undefined], [undefined, undefined],
  ])("accepts X-Original-Size %j", async (size, originalSize) => {
    const stored = await accepted({ "Content-Encoding": "gzip", ...(size !== undefined && { "X-Original-Size": size }) });
    expect(stored.contentEncoding).toBe("gzip");
    expect(stored.originalSize).toBe(originalSize);
  });

  test.each(["br", "x-gzip", "unknown", "gzip, br", "gzip, gzip"])("refuses Content-Encoding %s before reading the file", async (encoding) => {
    const { res, touched } = await send({ "Content-Encoding": encoding });
    expect(touched).toEqual(NOTHING);
    expect(res.headers.has("X-Session-Id")).toBe(false);
    const problem = await expectProblem(res, 415, "unsupported_media_type");
    expect(problem).toMatchObject({ detail: "Content-Encoding must be gzip or identity." });
  });

  test.each([
    ["gzip", "gzip"], ["GZIP", "gzip"], ["identity", undefined], ["Identity", undefined], ["", undefined], [undefined, undefined],
  ])("accepts Content-Encoding %j", async (header, contentEncoding) => {
    const stored = await accepted(
      header === undefined ? {} : { "Content-Encoding": header }, contentEncoding === "gzip" ? gzip : bytes(plain));
    expect(stored.contentEncoding).toBe(contentEncoding);
  });

  const READABLE = { list: [200, "b.txt", "data/a.json"], entry: [200, "body of data/a.json"] };

  /** Uploads a zip in the caller's session, then lists it and opens one entry. */
  async function openedZip(headers: Record<string, string>) {
    const zip = zipOf("data/a.json", "b.txt");
    const { res } = await send(
      { "Content-Type": "application/zip", "X-Filename": "a.zip", "X-Session-Id": sessionId, ...headers }, zip as Uint8Array<ArrayBuffer>);
    expect(res.status).toBe(201);
    const { asset, version } = await res.json() as { asset?: { id: string }; version?: object };
    const id = asset?.id ?? path.split("/").at(-1);
    const list = await get(`/api/v1/assets/${id}/files`);
    const entry = await get(`/files/${id}/data/a.json`);
    const lines = (await list.text()).trim().split("\n").map((line) => JSON.parse(line) as { path?: string });
    return { fields: Object.keys(version ?? asset!).sort(), list: [list.status, ...lines.flatMap((line) => line.path ?? [])], entry: [entry.status, await entry.text()] };
  }

  test.each(["identity", "Identity"])("a zip sent with Content-Encoding %s reads like one sent without it", async (encoding) => {
    const without = await openedZip({});
    expect(without).toMatchObject(READABLE);
    expect(await openedZip({ "Content-Encoding": encoding, "X-Original-Size": "500" })).toEqual(without);
  });

  test("a zip sent with identity stays readable for a later upload of the same bytes without it", async () => {
    const declared = { "X-Content-SHA256": sha256(zipOf("data/a.json", "b.txt")) };
    const first = await openedZip({ ...declared, "Content-Encoding": "identity" });
    const second = await openedZip(declared);
    expect((await storage().list("blobs/")).keys).toHaveLength(1);
    expect([first, second]).toMatchObject([READABLE, READABLE]);
  });

  test("checks that a body labelled GZIP is gzip data", async () => {
    const { res } = await send({ "Content-Encoding": "GZIP" }, bytes(plain));
    await expectProblem(res, 400, "not_gzip");
  });

  test.each<Record<string, string>>([{ "X-Original-Size": "123abc" }, { "Content-Encoding": "br" }])(
    "answers for the caller's access before %j", async (headers) => {
      if (kind === "version") {
        const hidden = await send({ ...headers, "X-Session-Id": "fedcba9876543210" });
        await expectProblem(hidden.res, 404, "asset_not_found");
      }
      app = createApp({ ...runtime.deps, anonymousUploadEnabled: false });
      await expectProblem((await send(headers)).res, 401, "authentication_required");
    });
});

test.each(["1", "3"])("two bytes do not match Content-Length %s", async (length) => {
  const res = await upload("/api/v1/assets", bytes("ab"), "a.txt", { "Content-Length": length });
  await expectProblem(res, 400, "content_length_mismatch");
});

test("an upload beyond the store's capacity is refused", async () => {
  const res = await upload("/api/v1/assets", bytes("a"), "a.txt", { "Content-Length": "4000000000" });
  await expectProblem(res, 413, "storage_capacity_exceeded");
});

describe("POST /api/v1/assets with X-Content-SHA256", () => {
  test("a malformed header is 400 and stores nothing", async () => {
    const before = storage().size;
    for (const value of ["abc", "g".repeat(64), "a".repeat(65)]) {
      const res = await upload("/api/v1/assets", bytes("hello"), "a.txt", { "X-Content-SHA256": value });
      const problem = await expectProblem(res, 400, "invalid_request", "X-Content-SHA256");
      expect(problem).toMatchObject({ errors: [{ code: "invalid_format" }] });
    }
    expect(storage().size).toBe(before);
    expect(await assetCount()).toBe(1);
  });

  test("a matching declared hash (any case) is recorded lowercase as verified", async () => {
    const body = bytes("hello");
    const res = await upload("/api/v1/assets", body, "a.txt", { "X-Content-SHA256": sha256(body).toUpperCase() });
    expect(res.status).toBe(201);
    const { asset } = (await res.json()) as { asset: { id: string; sha256: string; integrity: string } };
    expect(asset).toMatchObject({ sha256: sha256(body), integrity: "verified" });

    // The ledger row round-trips through SQLite.
    const read = ((await (await get(`/api/v1/assets/${asset.id}`)).json()) as { asset: object }).asset;
    expect(read).toMatchObject({ sha256: sha256(body), integrity: "verified" });

    const file = await get(`/files/${asset.id}/a.txt`);
    expect(file.headers.get("X-Content-SHA256")).toBe(sha256(body));
  });

  test("a mismatched declared hash is 422 with no object and no row", async () => {
    const before = storage().size;
    const res = await upload("/api/v1/assets", bytes("hello"), "a.txt", { "X-Content-SHA256": sha256(bytes("other")) });
    expect(res.status).toBe(422);
    expect(storage().size).toBe(before);
    expect(await assetCount()).toBe(1);
  });

  test("without a declaration Serve hashes the body and records it", async () => {
    const body = bytes("undeclared body");
    const res = await upload("/api/v1/assets", body, "a.txt");
    expect(res.status).toBe(201);
    const { asset } = (await res.json()) as { asset: { sha256: string; integrity: string } };
    expect(asset).toMatchObject({ sha256: sha256(body), integrity: "verified" });
  });
});

describe("POST /api/v1/assets/:id (new version) with X-Content-SHA256", () => {
  let assetId: string;

  beforeEach(async () => {
    const res = await upload("/api/v1/assets", bytes("v1"), "a.txt");
    assetId = ((await res.json()) as { asset: { id: string } }).asset.id;
  });

  test("a version beyond the store's capacity is refused", async () => {
    const res = await upload(`/api/v1/assets/${assetId}`, bytes("a"), "a.txt", { "Content-Length": "4000000000" });
    await expectProblem(res, 413, "storage_capacity_exceeded");
  });

  test("a matching declared hash is recorded on the version", async () => {
    const body = bytes("v2 body");
    const res = await upload(`/api/v1/assets/${assetId}`, body, "a.txt", { "X-Content-SHA256": sha256(body) });
    expect(res.status).toBe(201);
    const { version } = (await res.json()) as { version: { id: string; sha256: string; integrity: string } };
    expect(version).toMatchObject({ sha256: sha256(body), integrity: "verified" });

    const read = (await (await get(`/api/v1/assets/${assetId}/versions/${version.id}`)).json()) as { version: { sha256: string } };
    expect(read.version.sha256).toBe(sha256(body));
    const file = await get(`/files/${version.id}/a.txt`);
    expect(file.headers.get("X-Content-SHA256")).toBe(sha256(body));
  });

  test("a mismatch is 422 and creates no version", async () => {
    const before = storage().size;
    const res = await upload(`/api/v1/assets/${assetId}`, bytes("v2 body"), "a.txt", { "X-Content-SHA256": "0".repeat(64) });
    expect(res.status).toBe(422);
    expect(storage().size).toBe(before);
    expect(await runtime.deps.versions.count(assetId)).toBe(0);
  });

  test("a malformed header is 400", async () => {
    const res = await upload(`/api/v1/assets/${assetId}`, bytes("v2"), "a.txt", { "X-Content-SHA256": "nope" });
    const problem = await expectProblem(res, 400, "invalid_request", "X-Content-SHA256");
    expect(problem).toMatchObject({ errors: [{ code: "invalid_format" }] });
  });

  test("without a declaration the version records the computed hash", async () => {
    const body = bytes("v2 undeclared");
    const res = await upload(`/api/v1/assets/${assetId}`, body, "a.txt");
    const { version } = (await res.json()) as { version: { sha256: string; integrity: string } };
    expect(version).toMatchObject({ sha256: sha256(body), integrity: "verified" });
  });
});
