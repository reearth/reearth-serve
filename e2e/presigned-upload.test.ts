import { gzipSync } from "node:zlib";
import { describe, test, expect, beforeAll } from "vitest";
import { createHash } from "node:crypto";
import { BASE, rewriteUrl, uploadFile } from "./helpers";

// Auto-detect if presigned uploads are available by probing the endpoint.
// Can also be forced via E2E_PRESIGNED=true/false.
let presignedAvailable = process.env.E2E_PRESIGNED === "true";
if (!process.env.E2E_PRESIGNED) {
  const probeBase = process.env.E2E_ENDPOINT ?? "http://localhost:8787";
  try {
    const res = await fetch(`${probeBase}/api/v1/assets/uploads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "probe.txt", contentType: "text/plain", size: 1 }),
    });
    presignedAvailable = res.status !== 501;
  } catch {
    // server unreachable — will fail in beforeAll anyway
  }
}

const sha256 = (body: string | Uint8Array) => createHash("sha256").update(body).digest("hex");

/** Helper: POST JSON with session */
async function postJson(path: string, body: unknown, sessionId?: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (sessionId) headers["X-Session-Id"] = sessionId;
  return fetch(`${BASE}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

/** Helper: POST with session (no body) */
async function post(path: string, sessionId?: string) {
  const headers: Record<string, string> = {};
  if (sessionId) headers["X-Session-Id"] = sessionId;
  return fetch(`${BASE}${path}`, { method: "POST", headers });
}

/** Helper: GET with session */
async function get(path: string, sessionId?: string) {
  const headers: Record<string, string> = {};
  if (sessionId) headers["X-Session-Id"] = sessionId;
  return fetch(`${BASE}${path}`, { headers });
}

/** Helper: DELETE with session */
async function del(path: string, sessionId?: string) {
  const headers: Record<string, string> = {};
  if (sessionId) headers["X-Session-Id"] = sessionId;
  return fetch(`${BASE}${path}`, { method: "DELETE", headers });
}

describe("Presigned URL upload", () => {
  let sessionId: string;

  beforeAll(async () => {
    const res = await fetch(`${BASE}/api/v1/health`);
    if (!res.ok) throw new Error(`Server not reachable at ${BASE}`);
    // The first anonymous upload starts the session every test here uses.
    sessionId = (await uploadFile(new TextEncoder().encode("seed"), "seed.txt", "text/plain")).sessionId ?? "";
  });

  // ---- Local-only tests (no S3 creds) ----

  test("POST /api/v1/assets/uploads returns 501 when S3 credentials not configured", { skip: presignedAvailable }, async () => {
    const res = await postJson("/api/v1/assets/uploads", { filename: "test.txt", contentType: "text/plain", size: 5 }, sessionId);
    expect(res.status).toBe(501);
    const body = await res.json() as any;
    expect(body.detail).toBeDefined();
  });

  test("POST /api/v1/assets/uploads validates required fields", async () => {
    const res = await postJson("/api/v1/assets/uploads", {}, sessionId);
    expect([400, 501]).toContain(res.status);
  });

  test("POST /api/v1/assets/uploads/:id/complete returns 404 for nonexistent session", async () => {
    const res = await post("/api/v1/assets/uploads/nonexistent/complete", sessionId);
    expect(res.status).toBe(404);
  });

  // ---- Presigned single PUT (requires S3 creds) ----

  describe("Single presigned upload", { skip: !presignedAvailable }, () => {
    const fileContent = "presigned-single-upload-test-content";
    let uploadId: string;
    let fileUrl: string;

    test("Create upload session returns presigned URL", async () => {
      const res = await postJson("/api/v1/assets/uploads",
        { filename: "single.txt", contentType: "text/plain", size: fileContent.length, sha256: sha256(fileContent), contentEncoding: "identity" },
        sessionId,
      );
      expect(res.status).toBe(201);

      const body = await res.json() as any;
      expect(body.uploadId).toBeTypeOf("string");
      expect(body.url).toBeTypeOf("string");
      expect(body.method).toBe("PUT");

      uploadId = body.uploadId;

      // PUT file directly to R2
      const putRes = await fetch(body.url, {
        method: "PUT",
        headers: body.headers,
        body: fileContent,
      });
      expect(putRes.ok).toBe(true);
    });

    test("Complete upload session returns asset", async () => {
      const res = await post(`/api/v1/assets/uploads/${uploadId}/complete`, sessionId);
      expect(res.status).toBe(201);

      const body = await res.json() as any;
      expect(body.asset).toBeDefined();
      expect(body.asset.id).toBe(uploadId);
      expect(body.asset.filename).toBe("single.txt");
      expect(body.asset.size).toBe(fileContent.length);
      expect(body.url).toContain("/files/");

      fileUrl = rewriteUrl(body.url);
    });

    test("File is downloadable after presigned upload", async () => {
      const res = await fetch(fileUrl);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toBe(fileContent);
    });

    test("Asset metadata is correct", async () => {
      const res = await get(`/api/v1/assets/${uploadId}`, sessionId);
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body.asset.contentType).toBe("text/plain");
    });

    test("Cleanup: delete uploaded asset", async () => {
      const res = await del(`/api/v1/assets/${uploadId}`, sessionId);
      expect(res.status).toBe(204);
    });
  });

  describe("Presigned upload labelled gzip", { skip: !presignedAvailable }, () => {
    const text = JSON.stringify({ items: Array.from({ length: 200 }, (_, id) => ({ id })) });

    async function uploadLabelled(content: string | Uint8Array<ArrayBuffer>) {
      const created = await postJson("/api/v1/assets/uploads",
        { filename: "labelled.json", contentType: "application/json", size: text.length, sha256: sha256(content) }, sessionId);
      expect(created.status).toBe(201);
      const { uploadId, url, headers, contentEncoding } = await created.json() as any;
      expect(contentEncoding).toBe("gzip");
      const put = await fetch(url, { method: "PUT", headers, body: content });
      expect(put.ok).toBe(true);
      return { uploadId, completed: await post(`/api/v1/assets/uploads/${uploadId}/complete`, sessionId) };
    }

    test("Completing is refused when the content is not gzip, and leaves no asset", async () => {
      const { uploadId, completed } = await uploadLabelled(text);
      expect(completed.status).toBe(400);
      expect((await get(`/api/v1/assets/${uploadId}`, sessionId)).status).toBe(404);
    });

    test("Gzip content completes and reads back decoded", async () => {
      const { uploadId, completed } = await uploadLabelled(new Uint8Array(gzipSync(text)));
      expect(completed.status).toBe(201);
      const { url } = await completed.json() as any;
      expect(await (await fetch(rewriteUrl(url))).text()).toBe(text);
      expect((await del(`/api/v1/assets/${uploadId}`, sessionId)).status).toBe(204);
    });
  });

  // ---- New version of an existing asset (requires S3 creds) ----

  describe("Presigned upload of a new version", { skip: !presignedAvailable }, () => {
    async function begin(path: string, body: string) {
      const res = await postJson(path, {
        filename: "doc.txt", contentType: "text/plain", size: body.length, sha256: sha256(body), contentEncoding: "identity",
      }, sessionId);
      expect(res.status).toBe(201);
      const session = await res.json() as any;
      const put = await fetch(session.url, { method: "PUT", headers: session.headers, body });
      expect(put.ok).toBe(true);
      return session.uploadId as string;
    }

    test("concurrent sessions each add one version, and earlier content stays reachable", async () => {
      const first = await begin("/api/v1/assets/uploads", "first");
      const created = await post(`/api/v1/assets/uploads/${first}/complete`, sessionId);
      expect(created.status).toBe(201);
      const { asset } = await created.json() as any;

      // A store that keeps no whole-object checksum leaves the first upload to be verified.
      await expect.poll(async () => ((await (await get(`/api/v1/assets/${asset.id}`, sessionId)).json()) as any).asset.integrity, {
        timeout: 60_000, interval: 1000,
      }).toBe("verified");

      const ids = await Promise.all(["second", "third"].map((body) => begin(`/api/v1/assets/${asset.id}/uploads`, body)));
      const done = await Promise.all(ids.map((id) => post(`/api/v1/assets/uploads/${id}/complete`, sessionId)));
      expect(done.map((r) => r.status)).toEqual([201, 201]);
      const versions = await Promise.all(done.map(async (r) => ((await r.json()) as any).version));
      expect(versions.map((v) => v.id)).toEqual(ids);
      expect(versions.map((v) => v.version).sort()).toEqual([1, 2]);

      for (const [i, body] of ["second", "third"].entries()) {
        expect(await (await fetch(`${BASE}/files/${ids[i]}/doc.txt`)).text()).toBe(body);
      }
      expect((await get(`/api/v1/assets/${asset.id}`, sessionId)).status).toBe(200);
      expect((await postJson(`/api/v1/assets/${asset.id}/uploads`, { filename: "x.txt", contentType: "text/plain", size: 1 })).status).toBe(404);
      expect((await del(`/api/v1/assets/${asset.id}`, sessionId)).status).toBe(204);
    });
  });

  // ---- Multipart upload (requires S3 creds) ----

  describe("Multipart presigned upload", { skip: !presignedAvailable }, () => {
    // Create a 15MB test payload split into 3 parts of 5MB
    const PART_SIZE = 5 * 1024 * 1024;
    const PART_COUNT = 3;
    const totalSize = PART_SIZE * PART_COUNT;
    let fileData: Uint8Array;
    let uploadId: string;
    let fileUrl: string;
    let partUrls: { partNumber: number; url: string }[];

    beforeAll(() => {
      // Fill with a repeating pattern so we can verify integrity
      fileData = new Uint8Array(totalSize);
      for (let i = 0; i < totalSize; i++) {
        fileData[i] = i % 256;
      }
    });

    test("Create multipart upload session returns part URLs", async () => {
      const res = await postJson("/api/v1/assets/uploads", {
        filename: "multipart.mp4",
        contentType: "application/octet-stream",
        size: totalSize,
        partCount: PART_COUNT,
      }, sessionId);
      expect(res.status).toBe(201);

      const body = await res.json() as any;
      expect(body.uploadId).toBeTypeOf("string");
      expect(body.parts).toHaveLength(PART_COUNT);
      // The parts below are sent uncompressed.
      expect(body.contentEncoding).toBeUndefined();

      for (let i = 0; i < PART_COUNT; i++) {
        expect(body.parts[i].partNumber).toBe(i + 1);
        expect(body.parts[i].url).toBeTypeOf("string");
      }

      uploadId = body.uploadId;
      partUrls = body.parts;
    });

    test("Upload all parts in parallel and collect ETags", async () => {
      const etags: { partNumber: number; etag: string }[] = [];

      const results = await Promise.all(
        partUrls.map(async (part) => {
          const start = (part.partNumber - 1) * PART_SIZE;
          const end = start + PART_SIZE;
          const chunk = fileData.subarray(start, end);

          const res = await fetch(part.url, {
            method: "PUT",
            body: chunk as BodyInit,
          });
          expect(res.ok).toBe(true);

          const etag = res.headers.get("ETag");
          expect(etag).not.toBeNull();

          return { partNumber: part.partNumber, etag: etag! };
        }),
      );

      etags.push(...results);

      // Complete multipart upload with ETags
      const completeRes = await postJson(`/api/v1/assets/uploads/${uploadId}/complete`, { parts: etags }, sessionId);
      expect(completeRes.status).toBe(201);

      const body = await completeRes.json() as any;
      expect(body.asset).toBeDefined();
      expect(body.asset.id).toBe(uploadId);
      expect(body.asset.filename).toBe("multipart.mp4");
      expect(body.asset.size).toBe(totalSize);
      expect(body.url).toContain("/files/");

      fileUrl = rewriteUrl(body.url);
    });

    test("Multipart file is downloadable and intact", async () => {
      const res = await fetch(fileUrl);
      expect(res.status).toBe(200);

      const downloaded = new Uint8Array(await res.arrayBuffer());
      expect(downloaded.byteLength).toBe(totalSize);

      // Verify integrity: check pattern at several points
      expect(downloaded[0]).toBe(0);
      expect(downloaded[255]).toBe(255);
      expect(downloaded[256]).toBe(0);
      expect(downloaded[PART_SIZE]).toBe(0); // start of part 2
      expect(downloaded[totalSize - 1]).toBe((totalSize - 1) % 256);
    });

    test("Range request works on multipart-uploaded file", async () => {
      const res = await fetch(fileUrl, {
        headers: { Range: "bytes=0-9" },
      });
      expect(res.status).toBe(206);

      const data = new Uint8Array(await res.arrayBuffer());
      expect(data.byteLength).toBe(10);
      for (let i = 0; i < 10; i++) {
        expect(data[i]).toBe(i);
      }
    });

    test("Cleanup: delete multipart-uploaded asset", async () => {
      const res = await del(`/api/v1/assets/${uploadId}`, sessionId);
      expect(res.status).toBe(204);
    });
  });

  // ---- Error cases for multipart ----

  describe("Multipart error handling", { skip: !presignedAvailable }, () => {
    test("Complete without uploading parts returns 404", async () => {
      const initRes = await postJson("/api/v1/assets/uploads", {
        filename: "ghost.bin",
        contentType: "application/octet-stream",
        size: 10_000_000,
        partCount: 2,
      }, sessionId);
      expect(initRes.status).toBe(201);

      const { uploadId } = await initRes.json() as any;

      // Try to complete without uploading any parts — should fail
      const res = await postJson(`/api/v1/assets/uploads/${uploadId}/complete`, { parts: [] }, sessionId);
      expect(res.status).toBe(404);
    });

    test("Complete multipart without parts body returns 404", async () => {
      const initRes = await postJson("/api/v1/assets/uploads", {
        filename: "noparts.bin",
        contentType: "application/octet-stream",
        size: 10_000_000,
        partCount: 2,
      }, sessionId);
      expect(initRes.status).toBe(201);

      const { uploadId } = await initRes.json() as any;

      // Complete without providing parts at all
      const res = await post(`/api/v1/assets/uploads/${uploadId}/complete`, sessionId);
      expect(res.status).toBe(404);
    });
  });
});
