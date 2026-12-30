import { describe, test, expect, beforeAll } from "vitest";
import { filenameHeader } from "../shared/filename-header";
import { BASE, uploadFile } from "./helpers";
import { tinyImage } from "./tiny-image";

// WebP signature: bytes 0-3 "RIFF", bytes 8-11 "WEBP".
function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  );
}

/** On Node a scheduler, not a queue service, starts the work. */
async function startQueuedWork(): Promise<void> {
  if (process.env.E2E_NODE_RUNTIME !== "true") return;
  const res = await fetch(`${BASE}/internal/cron`, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.E2E_INTERNAL_API_SECRET}` },
  });
  if (!res.ok) throw new Error(`the cron answered ${res.status}`);
}

async function pollThumbnail(url: string, timeoutMs = 30000): Promise<Response> {
  const start = Date.now();
  let lastStatus = 0;
  while (Date.now() - start < timeoutMs) {
    await startQueuedWork();
    const res = await fetch(url);
    if (res.status === 200) return res;
    lastStatus = res.status;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Thumbnail did not become available within ${timeoutMs}ms (last status: ${lastStatus}): ${url}`);
}

// A runtime that makes no thumbnails sets E2E_THUMBNAILS=false.
const thumbnailsAvailable = process.env.E2E_THUMBNAILS !== "false";

describe.skipIf(!thumbnailsAvailable)("Thumbnail generation and delivery", () => {
  let assetId: string;

  let sourceFilename: string;
  let sessionId: string;

  beforeAll(async () => {
    const res = await fetch(`${BASE}/api/v1/health`);
    if (!res.ok) throw new Error(`Server not reachable at ${BASE}`);

    const src = tinyImage();
    const upload = await uploadFile(src.bytes, src.filename, src.contentType);
    expect(upload.status).toBe(201);
    assetId = upload.body.asset.id;
    sourceFilename = src.filename;
    sessionId = upload.sessionId!;
  });

  test("path form: /files/:id/_thumbs/xs.webp returns generated WebP", async () => {
    const res = await pollThumbnail(`${BASE}/files/${assetId}/_thumbs/xs.webp`);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(isWebp(bytes)).toBe(true);
  });

  test("query form: ?thumb=xs returns the same thumbnail", async () => {
    const res = await fetch(`${BASE}/files/${assetId}/${sourceFilename}?thumb=xs`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(isWebp(bytes)).toBe(true);
  });

  test("invalid query value returns 400", async () => {
    const res = await fetch(`${BASE}/files/${assetId}/${sourceFilename}?thumb=xxl`);
    expect(res.status).toBe(400);
  });

  test("invalid path size returns 400 too", async () => {
    const res = await fetch(`${BASE}/files/${assetId}/_thumbs/xxl.webp`);
    expect(res.status).toBe(400);
  });

  test("non-image asset has no thumbnail (404)", async () => {
    const txt = await uploadFile(new TextEncoder().encode("hi"), "note.txt", "text/plain");
    expect(txt.status).toBe(201);
    const otherId = txt.body.asset.id;

    // Give the queue a moment to skip it; the consumer's isThumbnailableContentType
    // gate means no R2 write ever happens.
    await new Promise((r) => setTimeout(r, 1500));
    const res = await fetch(`${BASE}/files/${otherId}/_thumbs/xs.webp`);
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toContain("max-age=30");
  });

  test("an asset URL revalidates and a version URL is immutable", async () => {
    const byAsset = await fetch(`${BASE}/files/${assetId}/_thumbs/xs.webp`);
    expect(byAsset.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
    const etag = byAsset.headers.get("ETag")!;
    expect(etag).toBeTruthy();
    const same = await fetch(`${BASE}/files/${assetId}/_thumbs/xs.webp`, { headers: { "If-None-Match": etag } });
    expect(same.status).toBe(304);

    const src = tinyImage();
    const res = await fetch(`${BASE}/api/v1/assets/${assetId}`, {
      method: "POST",
      headers: { "Content-Type": src.contentType, ...filenameHeader(src.filename), "X-Session-Id": sessionId },
      body: src.bytes as BodyInit,
    });
    const { version } = await res.json() as { version: { id: string } };
    const pinned = await pollThumbnail(`${BASE}/files/${version.id}/_thumbs/xs.webp`);
    expect(pinned.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
  });
});

test("thumbnails can be requested again by the uploader only", async () => {
  const src = tinyImage();
  const upload = await uploadFile(src.bytes, src.filename, src.contentType);
  const url = `${BASE}/api/v1/assets/${upload.body.asset.id}`;
  const session = { "X-Session-Id": upload.sessionId! };
  expect((await fetch(`${url}/thumbnails`, { method: "POST" })).status).toBe(404);

  const res = await fetch(`${url}/thumbnails`, { method: "POST", headers: session });
  if (!thumbnailsAvailable) {
    expect(res.status).toBe(501);
    return;
  }
  expect(res.status).toBe(202);
  const { requestedAt } = await res.json() as { requestedAt: number };
  const again = await fetch(`${url}/thumbnails`, { method: "POST", headers: session });
  expect(again.status).toBe(429);
  expect(Number(again.headers.get("Retry-After"))).toBeGreaterThan(0);

  await expect.poll(async () => {
    await startQueuedWork();
    const body = await (await fetch(url, { headers: session })).json() as { asset: { thumbnails?: { generatedAt: number; sizes: string[] } } };
    const { generatedAt = 0, sizes } = body.asset.thumbnails ?? {};
    return generatedAt >= requestedAt && sizes;
  }, { timeout: 30_000, interval: 500 }).toEqual(["xs"]);
});
